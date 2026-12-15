import { Hono } from 'hono';
import { getCookie, setCookie, deleteCookie } from 'hono/cookie';
import {
  getSettingsRow,
  getSentLast24h,
  recordSentTimestamp,
  addLog,
  getPublicSnapshot,
  updateSettings,
  updateTemplate,
  setCampaignState,
  addSingleLead,
  importLeadRows,
  getNextPendingLead,
  countPendingLeads,
  markLeadStatus,
  updateLeadFields,
  markLeadRepliedByEmail,
  markLeadBouncedByEmail
} from './db.js';
import {
  fetchMailboxProfile,
  sendPlainTextViaAgenticMail,
  registerReplyWebhook,
  checkDomainDns,
  parseWebhookIncomingEvent,
  renderEmailTemplate,
  parseLeadsText
} from './hostinger.js';

const app = new Hono();
const SESSION_COOKIE = 'outreach_session';

async function computeSessionToken(password) {
  const enc = new TextEncoder();
  const key = await crypto.subtle.importKey(
    'raw',
    enc.encode(password),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', key, enc.encode('hostinger-mail-automation-v2'));
  return Array.from(new Uint8Array(sig))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function timingSafeEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

function randomInt(min, max) {
  const lo = Math.max(60, Math.floor(Math.min(min, max)));
  const hi = Math.max(lo, Math.floor(Math.max(min, max)));
  return Math.floor(Math.random() * (hi - lo + 1)) + lo;
}

function isWithinSendingWindow(settingsRow, now = new Date()) {
  if (!settingsRow.send_window_enabled) return true;

  const day = now.getUTCDay(); // 0=Sun .. 6=Sat
  if (settingsRow.weekdays_only && (day === 0 || day === 6)) {
    return false;
  }

  const hour = now.getUTCHours();
  const start = Number(settingsRow.send_window_start_utc ?? 8);
  const end = Number(settingsRow.send_window_end_utc ?? 19);

  if (start === end) return true;
  if (start < end) return hour >= start && hour < end;
  return hour >= start || hour < end;
}

// Auth middleware for all /api/* routes except login, logout, and incoming Hostinger webhooks
app.use('/api/*', async (c, next) => {
  const path = c.req.path;
  if (
    path === '/api/auth/login' ||
    path === '/api/auth/logout' ||
    path === '/api/webhooks/hostinger'
  ) {
    return next();
  }

  const expectedPassword = c.env.DASHBOARD_PASSWORD || '';
  if (!expectedPassword) {
    return next();
  }

  const authHeader = c.req.header('Authorization') || '';
  if (authHeader.startsWith('Bearer ')) {
    const token = authHeader.slice(7).trim();
    if (timingSafeEqual(token, expectedPassword)) {
      return next();
    }
  }

  const cookieVal = getCookie(c, SESSION_COOKIE) || '';
  const expectedCookie = await computeSessionToken(expectedPassword);
  if (timingSafeEqual(cookieVal, expectedCookie)) {
    return next();
  }

  return c.json({ ok: false, error: 'Authentication required.' }, 401);
});

app.post('/api/auth/login', async (c) => {
  const expected = c.env.DASHBOARD_PASSWORD || '';
  if (!expected) {
    return c.json({ ok: true, authRequired: false });
  }
  const body = await c.req.json().catch(() => ({}));
  if (!timingSafeEqual(String(body.password || ''), expected)) {
    return c.json({ ok: false, error: 'Invalid dashboard password.' }, 401);
  }
  const token = await computeSessionToken(expected);
  const isHttps = new URL(c.req.url).protocol === 'https:';
  setCookie(c, SESSION_COOKIE, token, {
    httpOnly: true,
    sameSite: 'Lax',
    secure: isHttps,
    path: '/',
    maxAge: 60 * 60 * 24 * 7
  });
  return c.json({ ok: true });
});

app.post('/api/auth/logout', (c) => {
  deleteCookie(c, SESSION_COOKIE, { path: '/' });
  return c.json({ ok: true });
});

app.get('/api/state', async (c) => {
  const snapshot = await getPublicSnapshot(c.env.DB, c.env);
  return c.json(snapshot);
});

app.post('/api/settings', async (c) => {
  const body = await c.req.json().catch(() => ({}));
  await updateSettings(c.env.DB, body);
  const snapshot = await getPublicSnapshot(c.env.DB, c.env);
  return c.json({ ok: true, snapshot });
});

app.post('/api/template', async (c) => {
  const body = await c.req.json().catch(() => ({}));
  await updateTemplate(c.env.DB, body);
  return c.json({ ok: true });
});

app.post('/api/mail/verify', async (c) => {
  try {
    const body = await c.req.json().catch(() => ({}));
    const token = c.env.HOSTINGER_MAIL_TOKEN || '';
    const profile = await fetchMailboxProfile(token);

    const current = await getSettingsRow(c.env.DB);
    await updateSettings(c.env.DB, {
      email: body.email || profile.email || current.email,
      mailboxResourceId: body.mailboxResourceId || profile.mailboxResourceId || current.mailbox_resource_id,
      senderName: body.senderName ?? current.sender_name
    });

    await addLog(
      c.env.DB,
      'success',
      `Verified Hostinger Agentic Mail (${profile.email || 'mailbox'} • ID: ${profile.mailboxResourceId || 'set manually'})`
    );
    return c.json({
      ok: true,
      email: profile.email,
      mailboxResourceId: profile.mailboxResourceId
    });
  } catch (err) {
    await addLog(c.env.DB, 'error', `Agentic Mail verification failed: ${err.message}`);
    return c.json({ ok: false, error: err.message }, 400);
  }
});

app.get('/api/mail/dns-check', async (c) => {
  try {
    const settings = await getSettingsRow(c.env.DB);
    const target = c.req.query('domain') || settings.email;
    const report = await checkDomainDns(target);
    if (report.warnings.length > 0) {
      await addLog(c.env.DB, 'warn', `DNS check for ${report.domain}: ${report.warnings.join(' | ')}`);
    } else {
      await addLog(c.env.DB, 'success', `DNS check passed for ${report.domain} (SPF & DMARC found).`);
    }
    return c.json({ ok: true, ...report });
  } catch (err) {
    return c.json({ ok: false, error: err.message }, 400);
  }
});

app.post('/api/mail/test', async (c) => {
  try {
    const body = await c.req.json().catch(() => ({}));
    const token = c.env.HOSTINGER_MAIL_TOKEN || '';
    const settings = await getSettingsRow(c.env.DB);
    const mailboxId = body.mailboxResourceId || settings.mailbox_resource_id;
    const target = String(body.to || settings.email || '').trim();

    if (!target) {
      return c.json({ ok: false, error: 'Enter a target email or verify your mailbox first.' }, 400);
    }

    const firstLeadRow = await c.env.DB
      .prepare('SELECT * FROM leads ORDER BY created_at ASC LIMIT 1')
      .first();

    const previewLead = firstLeadRow
      ? {
          email: firstLeadRow.email,
          firstName: firstLeadRow.first_name,
          company: firstLeadRow.company,
          customLine: firstLeadRow.custom_line
        }
      : {
          email: target,
          firstName: 'Alex',
          company: 'Acme Ventures',
          customLine: 'Loved your recent thesis post on vertical AI.'
        };

    const rendered = renderEmailTemplate(
      {
        subject: body.subject ?? settings.subject,
        body: body.body ?? settings.body
      },
      previewLead,
      {
        senderName: body.senderName ?? settings.sender_name,
        email: settings.email
      }
    );

    const result = await sendPlainTextViaAgenticMail(token, mailboxId, {
      to: target,
      displayName: body.senderName ?? settings.sender_name,
      subject: rendered.subject,
      text: rendered.body
    });

    await addLog(c.env.DB, 'success', `Plain-text test email queued to ${target} (ID: ${result.messageId})`);
    return c.json({ ok: true, messageId: result.messageId });
  } catch (err) {
    await addLog(c.env.DB, 'error', `Test email failed: ${err.message}`);
    return c.json({ ok: false, error: err.message }, 400);
  }
});

app.post('/api/mail/register-webhook', async (c) => {
  try {
    const token = c.env.HOSTINGER_MAIL_TOKEN || '';
    const settings = await getSettingsRow(c.env.DB);
    const origin = new URL(c.req.url).origin;
    const webhookUrl = `${origin}/api/webhooks/hostinger`;

    const res = await registerReplyWebhook(token, settings.mailbox_resource_id, webhookUrl);
    await addLog(
      c.env.DB,
      'success',
      `Registered Hostinger message.received webhook at ${webhookUrl}. Save the returned secret via: wrangler secret put WEBHOOK_SECRET`
    );
    return c.json({ ok: true, webhookUrl, data: res });
  } catch (err) {
    await addLog(c.env.DB, 'error', `Webhook registration failed: ${err.message}`);
    return c.json({ ok: false, error: err.message }, 400);
  }
});

app.post('/api/webhooks/hostinger', async (c) => {
  const expectedSecret = c.env.WEBHOOK_SECRET || '';
  if (expectedSecret) {
    const authHeader = c.req.header('Authorization') || '';
    const provided = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    if (!timingSafeEqual(provided, expectedSecret)) {
      return c.json({ ok: false, error: 'Unauthorized webhook' }, 401);
    }
  }

  const payload = await c.req.json().catch(() => ({}));
  const parsed = parseWebhookIncomingEvent(payload);

  if (parsed.isBounce) {
    const targetEmail = parsed.bouncedRecipient || parsed.fromEmail;
    if (targetEmail) {
      await markLeadBouncedByEmail(c.env.DB, targetEmail, `Bounced: ${parsed.subject || 'DSN received'}`);
    }
    const settings = await getSettingsRow(c.env.DB);
    const bounces = Number(settings.consecutive_bounces || 0) + 1;
    if (bounces >= 2 && settings.campaign_status === 'running') {
      await setCampaignState(c.env.DB, {
        status: 'paused',
        nextSendAt: null,
        currentLeadEmail: null,
        consecutiveBounces: bounces
      });
      await addLog(
        c.env.DB,
        'error',
        `Bounce detected (${targetEmail || 'unknown'}). Campaign auto-paused to protect domain reputation.`
      );
    } else {
      await setCampaignState(c.env.DB, { consecutiveBounces: bounces });
      await addLog(c.env.DB, 'warn', `Bounce notice received for ${targetEmail || 'unknown'}.`);
    }
    return c.json({ ok: true, handled: 'bounce' });
  }

  if (parsed.fromEmail) {
    const marked = await markLeadRepliedByEmail(c.env.DB, parsed.fromEmail);
    if (marked) {
      await addLog(
        c.env.DB,
        'success',
        `Reply webhook received from ${parsed.fromEmail}. Lead marked Replied and skipped from follow-ups.`
      );
    }
  }

  return c.json({ ok: true, handled: 'message.received' });
});

app.post('/api/leads', async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const cleanEmail = String(body.email || '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
    return c.json({ ok: false, error: 'Valid email address is required.' }, 400);
  }
  const result = await addSingleLead(c.env.DB, body);
  if (result.conflict) {
    return c.json({ ok: false, error: 'Lead with this email already exists.' }, 409);
  }
  return c.json({ ok: true, lead: result.lead });
});

app.post('/api/leads/import', async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const parsed = parseLeadsText(body.rawText);
  if (parsed.length === 0) {
    return c.json(
      { ok: false, error: 'No valid email rows found. Expected CSV/TSV with an email column.' },
      400
    );
  }
  const { added, duplicates } = await importLeadRows(c.env.DB, parsed);
  await addLog(
    c.env.DB,
    'info',
    `Imported ${added} lead(s)${duplicates ? ` (${duplicates} duplicate(s) skipped)` : ''}.`
  );
  return c.json({ ok: true, added, duplicates });
});

app.patch('/api/leads/:id', async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const lead = await updateLeadFields(c.env.DB, c.req.param('id'), body);
  if (!lead) return c.json({ ok: false, error: 'Lead not found' }, 404);
  return c.json({ ok: true, lead });
});

app.delete('/api/leads/:id', async (c) => {
  await c.env.DB.prepare('DELETE FROM leads WHERE id = ?').bind(c.req.param('id')).run();
  return c.json({ ok: true });
});

app.post('/api/leads/clear', async (c) => {
  const settings = await getSettingsRow(c.env.DB);
  if (settings.campaign_status === 'running') {
    return c.json({ ok: false, error: 'Stop the running campaign before clearing leads.' }, 400);
  }
  await c.env.DB.prepare('DELETE FROM leads').run();
  await addLog(c.env.DB, 'info', 'Cleared all leads.');
  return c.json({ ok: true });
});

app.post('/api/campaign/start', async (c) => {
  const settings = await getSettingsRow(c.env.DB);
  if (!c.env.HOSTINGER_MAIL_TOKEN) {
    return c.json({ ok: false, error: 'HOSTINGER_MAIL_TOKEN secret is missing.' }, 400);
  }
  if (!settings.mailbox_resource_id) {
    return c.json({ ok: false, error: 'Click Verify Agentic Mail first to load your mailbox ID.' }, 400);
  }

  const { pendingCount, missingCustomCount } = await countPendingLeads(
    c.env.DB,
    Boolean(settings.require_custom_line)
  );
  if (pendingCount === 0) {
    return c.json({ ok: false, error: 'No pending leads in the queue.' }, 400);
  }
  if (settings.require_custom_line && missingCustomCount === pendingCount) {
    return c.json(
      { ok: false, error: 'Personalization Guard is on: add a unique intro line to pending leads first.' },
      400
    );
  }

  await setCampaignState(c.env.DB, {
    status: 'running',
    nextSendAt: Date.now(),
    consecutiveBounces: 0
  });
  await addLog(
    c.env.DB,
    'info',
    'Campaign started. Cloudflare Cron will dispatch 1 personalized email per randomized delay window.'
  );
  return c.json({ ok: true, status: 'running' });
});

app.post('/api/campaign/pause', async (c) => {
  await setCampaignState(c.env.DB, {
    status: 'paused',
    nextSendAt: null,
    currentLeadEmail: null
  });
  await addLog(c.env.DB, 'warn', 'Campaign paused by user.');
  return c.json({ ok: true, status: 'paused' });
});

app.post('/api/campaign/stop', async (c) => {
  await setCampaignState(c.env.DB, {
    status: 'idle',
    nextSendAt: null,
    currentLeadEmail: null
  });
  await addLog(c.env.DB, 'warn', 'Campaign stopped.');
  return c.json({ ok: true, status: 'idle' });
});

// Fallback to Cloudflare Workers Static Assets (public/index.html)
app.all('*', (c) => {
  if (c.env.ASSETS) {
    return c.env.ASSETS.fetch(c.req.raw);
  }
  return c.text('Not found', 404);
});

async function runScheduledTick(env) {
  const settings = await getSettingsRow(env.DB);
  if (settings.campaign_status !== 'running') return;

  if (!isWithinSendingWindow(settings)) {
    return;
  }

  if (settings.next_send_at && Date.now() < Number(settings.next_send_at)) {
    return;
  }

  const sent24h = await getSentLast24h(env.DB);
  const cap = Math.max(1, Number(settings.daily_cap) || 40);
  if (sent24h >= cap) {
    await setCampaignState(env.DB, {
      status: 'paused',
      nextSendAt: null,
      currentLeadEmail: null
    });
    await addLog(
      env.DB,
      'warn',
      `Daily safety cap reached (${sent24h}/${cap} in rolling 24h). Campaign paused.`
    );
    return;
  }

  // Pick next pending lead (skipping leads missing customLine if require_custom_line is enabled)
  let nextLead = await getNextPendingLead(env.DB);
  while (nextLead && settings.require_custom_line && !nextLead.customLine.trim()) {
    await markLeadStatus(env.DB, nextLead.id, {
      status: 'skipped',
      error: 'Missing unique customLine (Personalization Guard)'
    });
    await addLog(env.DB, 'warn', `Skipped ${nextLead.email}: missing unique intro line.`);
    nextLead = await getNextPendingLead(env.DB);
  }

  if (!nextLead) {
    await setCampaignState(env.DB, {
      status: 'idle',
      nextSendAt: null,
      currentLeadEmail: null
    });
    await addLog(env.DB, 'success', 'All pending leads processed. Campaign complete.');
    return;
  }

  await setCampaignState(env.DB, { currentLeadEmail: nextLead.email });

  const rendered = renderEmailTemplate(
    { subject: settings.subject, body: settings.body },
    nextLead,
    { senderName: settings.sender_name, email: settings.email }
  );

  if (!rendered.subject || !rendered.body) {
    await markLeadStatus(env.DB, nextLead.id, {
      status: 'failed',
      error: 'Subject or body cannot be empty.'
    });
    await setCampaignState(env.DB, { currentLeadEmail: null });
    await addLog(env.DB, 'error', `Skipped ${nextLead.email}: Subject or body is empty.`);
    return;
  }

  try {
    await sendPlainTextViaAgenticMail(env.HOSTINGER_MAIL_TOKEN, settings.mailbox_resource_id, {
      to: nextLead.email,
      displayName: settings.sender_name,
      subject: rendered.subject,
      text: rendered.body
    });

    await markLeadStatus(env.DB, nextLead.id, {
      status: 'sent',
      error: '',
      sentAt: new Date().toISOString()
    });
    await recordSentTimestamp(env.DB, Date.now());
    await addLog(
      env.DB,
      'success',
      `Sent plain-text email to ${nextLead.email} (${nextLead.company || 'No company'})`
    );

    const remaining = await getNextPendingLead(env.DB);
    if (!remaining) {
      await setCampaignState(env.DB, {
        status: 'idle',
        nextSendAt: null,
        currentLeadEmail: null,
        consecutiveBounces: 0
      });
      await addLog(env.DB, 'success', 'All pending leads processed. Campaign complete.');
      return;
    }

    const delaySec = randomInt(settings.min_delay_sec, settings.max_delay_sec);
    await setCampaignState(env.DB, {
      nextSendAt: Date.now() + delaySec * 1000,
      currentLeadEmail: null,
      consecutiveBounces: 0
    });
    await addLog(
      env.DB,
      'info',
      `Next email scheduled in ~${delaySec}s to protect Hostinger sender reputation.`
    );
  } catch (err) {
    const bounces = Number(settings.consecutive_bounces || 0) + 1;
    await markLeadStatus(env.DB, nextLead.id, {
      status: 'failed',
      error: err.message || 'Agentic Mail API error'
    });

    if (bounces >= 3) {
      await setCampaignState(env.DB, {
        status: 'paused',
        nextSendAt: null,
        currentLeadEmail: null,
        consecutiveBounces: bounces
      });
      await addLog(
        env.DB,
        'error',
        `Failed sending to ${nextLead.email}: ${err.message}. Auto-paused after 3 consecutive errors.`
      );
    } else {
      const delaySec = randomInt(settings.min_delay_sec, settings.max_delay_sec);
      await setCampaignState(env.DB, {
        nextSendAt: Date.now() + delaySec * 1000,
        currentLeadEmail: null,
        consecutiveBounces: bounces
      });
      await addLog(env.DB, 'error', `Failed sending to ${nextLead.email}: ${err.message}`);
    }
  }
}

export default {
  fetch: app.fetch,
  scheduled(_event, env, ctx) {
    ctx.waitUntil(runScheduledTick(env));
  }
};
