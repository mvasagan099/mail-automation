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

const SESSION_COOKIE = 'outreach_session';

function json(data, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json', ...extraHeaders }
  });
}

function getCookie(request, name) {
  const header = request.headers.get('Cookie') || '';
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    const key = part.slice(0, idx).trim();
    if (key === name) return decodeURIComponent(part.slice(idx + 1).trim());
  }
  return '';
}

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
  const day = now.getUTCDay();
  if (settingsRow.weekdays_only && (day === 0 || day === 6)) return false;

  const hour = now.getUTCHours();
  const start = Number(settingsRow.send_window_start_utc ?? 8);
  const end = Number(settingsRow.send_window_end_utc ?? 19);

  if (start === end) return true;
  if (start < end) return hour >= start && hour < end;
  return hour >= start || hour < end;
}

async function isAuthorized(request, env) {
  const expected = env.DASHBOARD_PASSWORD || '';
  if (!expected) return true;

  const authHeader = request.headers.get('Authorization') || '';
  if (authHeader.startsWith('Bearer ') && timingSafeEqual(authHeader.slice(7).trim(), expected)) {
    return true;
  }

  const cookieVal = getCookie(request, SESSION_COOKIE);
  if (!cookieVal) return false;
  const expectedCookie = await computeSessionToken(expected);
  return timingSafeEqual(cookieVal, expectedCookie);
}

async function handleApi(request, env) {
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method.toUpperCase();

  // Public auth & webhook endpoints
  if (path === '/api/auth/status' && method === 'GET') {
    const authRequired = Boolean(env.DASHBOARD_PASSWORD);
    const authenticated = await isAuthorized(request, env);
    return json({ ok: true, authenticated, authRequired });
  }

  if (path === '/api/auth/login' && method === 'POST') {
    const expected = env.DASHBOARD_PASSWORD || '';
    if (!expected) return json({ ok: true, authRequired: false });
    const body = await request.json().catch(() => ({}));
    if (!timingSafeEqual(String(body.password || ''), expected)) {
      return json({ ok: false, error: 'Invalid dashboard password.' }, 401);
    }
    const token = await computeSessionToken(expected);
    const secureFlag = url.protocol === 'https:' ? '; Secure' : '';
    return json(
      { ok: true },
      200,
      {
        'Set-Cookie': `${SESSION_COOKIE}=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax${secureFlag}; Path=/; Max-Age=${60 * 60 * 24 * 7}`
      }
    );
  }

  if (path === '/api/auth/logout' && method === 'POST') {
    return json(
      { ok: true },
      200,
      { 'Set-Cookie': `${SESSION_COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0` }
    );
  }

  if (path === '/api/webhooks/hostinger' && method === 'POST') {
    const expectedSecret = env.WEBHOOK_SECRET || '';
    if (expectedSecret) {
      const authHeader = request.headers.get('Authorization') || '';
      const provided = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
      if (!timingSafeEqual(provided, expectedSecret)) {
        return json({ ok: false, error: 'Unauthorized webhook' }, 401);
      }
    }

    const payload = await request.json().catch(() => ({}));
    const parsed = parseWebhookIncomingEvent(payload);

    if (parsed.isBounce) {
      const targetEmail = parsed.bouncedRecipient || parsed.fromEmail;
      if (targetEmail) {
        await markLeadBouncedByEmail(env.DB, targetEmail, `Bounced: ${parsed.subject || 'DSN received'}`);
      }
      const settings = await getSettingsRow(env.DB);
      const bounces = Number(settings.consecutive_bounces || 0) + 1;
      if (bounces >= 2 && settings.campaign_status === 'running') {
        await setCampaignState(env.DB, {
          status: 'paused',
          nextSendAt: null,
          currentLeadEmail: null,
          consecutiveBounces: bounces
        });
        await addLog(
          env.DB,
          'error',
          `Bounce detected (${targetEmail || 'unknown'}). Campaign auto-paused to protect domain reputation.`
        );
      } else {
        await setCampaignState(env.DB, { consecutiveBounces: bounces });
        await addLog(env.DB, 'warn', `Bounce notice received for ${targetEmail || 'unknown'}.`);
      }
      return json({ ok: true, handled: 'bounce' });
    }

    if (parsed.fromEmail) {
      const marked = await markLeadRepliedByEmail(env.DB, parsed.fromEmail);
      if (marked) {
        await addLog(
          env.DB,
          'success',
          `Reply webhook received from ${parsed.fromEmail}. Lead marked Replied and skipped from follow-ups.`
        );
      }
    }
    return json({ ok: true, handled: 'message.received' });
  }

  // Protected API routes
  if (!(await isAuthorized(request, env))) {
    return json({ ok: false, error: 'Authentication required.' }, 401);
  }

  if (path === '/api/state' && method === 'GET') {
    return json(await getPublicSnapshot(env.DB, env));
  }

  if (path === '/api/settings' && method === 'POST') {
    const body = await request.json().catch(() => ({}));
    await updateSettings(env.DB, body);
    return json({ ok: true, snapshot: await getPublicSnapshot(env.DB, env) });
  }

  if (path === '/api/template' && method === 'POST') {
    const body = await request.json().catch(() => ({}));
    await updateTemplate(env.DB, body);
    return json({ ok: true });
  }

  if (path === '/api/mail/verify' && method === 'POST') {
    try {
      const body = await request.json().catch(() => ({}));
      const profile = await fetchMailboxProfile(env.HOSTINGER_MAIL_TOKEN || '');
      const current = await getSettingsRow(env.DB);
      await updateSettings(env.DB, {
        email: body.email || profile.email || current.email,
        mailboxResourceId: body.mailboxResourceId || profile.mailboxResourceId || current.mailbox_resource_id,
        senderName: body.senderName ?? current.sender_name
      });
      await addLog(
        env.DB,
        'success',
        `Verified Hostinger Agentic Mail (${profile.email || 'mailbox'} • ID: ${profile.mailboxResourceId || 'set manually'})`
      );
      return json({ ok: true, email: profile.email, mailboxResourceId: profile.mailboxResourceId });
    } catch (err) {
      await addLog(env.DB, 'error', `Agentic Mail verification failed: ${err.message}`);
      return json({ ok: false, error: err.message }, 400);
    }
  }

  if (path === '/api/mail/dns-check' && method === 'GET') {
    try {
      const settings = await getSettingsRow(env.DB);
      const target = url.searchParams.get('domain') || settings.email;
      const report = await checkDomainDns(target);
      if (report.warnings.length > 0) {
        await addLog(env.DB, 'warn', `DNS check for ${report.domain}: ${report.warnings.join(' | ')}`);
      } else {
        await addLog(env.DB, 'success', `DNS check passed for ${report.domain} (SPF & DMARC found).`);
      }
      return json({ ok: true, ...report });
    } catch (err) {
      return json({ ok: false, error: err.message }, 400);
    }
  }

  if (path === '/api/mail/test' && method === 'POST') {
    try {
      const body = await request.json().catch(() => ({}));
      const settings = await getSettingsRow(env.DB);
      const mailboxId = body.mailboxResourceId || settings.mailbox_resource_id;
      const target = String(body.to || settings.email || '').trim();
      if (!target) {
        return json({ ok: false, error: 'Enter a target email or verify your mailbox first.' }, 400);
      }

      const firstLeadRow = await env.DB.prepare('SELECT * FROM leads ORDER BY created_at ASC LIMIT 1').first();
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
        { subject: body.subject ?? settings.subject, body: body.body ?? settings.body },
        previewLead,
        { senderName: body.senderName ?? settings.sender_name, email: settings.email }
      );

      const result = await sendPlainTextViaAgenticMail(env.HOSTINGER_MAIL_TOKEN || '', mailboxId, {
        to: target,
        displayName: body.senderName ?? settings.sender_name,
        subject: rendered.subject,
        text: rendered.body
      });
      await addLog(env.DB, 'success', `Plain-text test email queued to ${target} (ID: ${result.messageId})`);
      return json({ ok: true, messageId: result.messageId });
    } catch (err) {
      await addLog(env.DB, 'error', `Test email failed: ${err.message}`);
      return json({ ok: false, error: err.message }, 400);
    }
  }

  if (path === '/api/mail/register-webhook' && method === 'POST') {
    try {
      const settings = await getSettingsRow(env.DB);
      const webhookUrl = `${url.origin}/api/webhooks/hostinger`;
      const res = await registerReplyWebhook(
        env.HOSTINGER_MAIL_TOKEN || '',
        settings.mailbox_resource_id,
        webhookUrl
      );
      await addLog(
        env.DB,
        'success',
        `Registered Hostinger message.received webhook at ${webhookUrl}. Save the returned secret via: wrangler secret put WEBHOOK_SECRET`
      );
      return json({ ok: true, webhookUrl, data: res });
    } catch (err) {
      await addLog(env.DB, 'error', `Webhook registration failed: ${err.message}`);
      return json({ ok: false, error: err.message }, 400);
    }
  }

  if (path === '/api/leads' && method === 'POST') {
    const body = await request.json().catch(() => ({}));
    const cleanEmail = String(body.email || '').trim().toLowerCase();
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
      return json({ ok: false, error: 'Valid email address is required.' }, 400);
    }
    const result = await addSingleLead(env.DB, body);
    if (result.conflict) return json({ ok: false, error: 'Lead with this email already exists.' }, 409);
    return json({ ok: true, lead: result.lead });
  }

  if (path === '/api/leads/import' && method === 'POST') {
    const body = await request.json().catch(() => ({}));
    const parsed = parseLeadsText(body.rawText);
    if (parsed.length === 0) {
      return json({ ok: false, error: 'No valid email rows found. Expected CSV/TSV with an email column.' }, 400);
    }
    const { added, duplicates } = await importLeadRows(env.DB, parsed);
    await addLog(
      env.DB,
      'info',
      `Imported ${added} lead(s)${duplicates ? ` (${duplicates} duplicate(s) skipped)` : ''}.`
    );
    return json({ ok: true, added, duplicates });
  }

  if (path === '/api/leads/clear' && method === 'POST') {
    const settings = await getSettingsRow(env.DB);
    if (settings.campaign_status === 'running') {
      return json({ ok: false, error: 'Stop the running campaign before clearing leads.' }, 400);
    }
    await env.DB.prepare('DELETE FROM leads').run();
    await addLog(env.DB, 'info', 'Cleared all leads.');
    return json({ ok: true });
  }

  if (path.startsWith('/api/leads/')) {
    const id = decodeURIComponent(path.slice('/api/leads/'.length));
    if (method === 'PATCH') {
      const body = await request.json().catch(() => ({}));
      const lead = await updateLeadFields(env.DB, id, body);
      if (!lead) return json({ ok: false, error: 'Lead not found' }, 404);
      return json({ ok: true, lead });
    }
    if (method === 'DELETE') {
      await env.DB.prepare('DELETE FROM leads WHERE id = ?').bind(id).run();
      return json({ ok: true });
    }
  }

  if (path === '/api/campaign/start' && method === 'POST') {
    const settings = await getSettingsRow(env.DB);
    if (!env.HOSTINGER_MAIL_TOKEN) {
      return json({ ok: false, error: 'HOSTINGER_MAIL_TOKEN secret is missing.' }, 400);
    }
    if (!settings.mailbox_resource_id) {
      return json({ ok: false, error: 'Click Verify Agentic Mail first to load your mailbox ID.' }, 400);
    }
    const { pendingCount, missingCustomCount } = await countPendingLeads(
      env.DB,
      Boolean(settings.require_custom_line)
    );
    if (pendingCount === 0) return json({ ok: false, error: 'No pending leads in the queue.' }, 400);
    if (settings.require_custom_line && missingCustomCount === pendingCount) {
      return json(
        { ok: false, error: 'Personalization Guard is on: add a unique intro line to pending leads first.' },
        400
      );
    }
    await setCampaignState(env.DB, { status: 'running', nextSendAt: Date.now(), consecutiveBounces: 0 });
    await addLog(
      env.DB,
      'info',
      'Campaign started. Cloudflare Cron will dispatch 1 personalized email per randomized delay window.'
    );
    return json({ ok: true, status: 'running' });
  }

  if (path === '/api/campaign/pause' && method === 'POST') {
    await setCampaignState(env.DB, { status: 'paused', nextSendAt: null, currentLeadEmail: null });
    await addLog(env.DB, 'warn', 'Campaign paused by user.');
    return json({ ok: true, status: 'paused' });
  }

  if (path === '/api/campaign/stop' && method === 'POST') {
    await setCampaignState(env.DB, { status: 'idle', nextSendAt: null, currentLeadEmail: null });
    await addLog(env.DB, 'warn', 'Campaign stopped.');
    return json({ ok: true, status: 'idle' });
  }

  return json({ ok: false, error: 'API route not found' }, 404);
}

async function runScheduledTick(env) {
  const settings = await getSettingsRow(env.DB);
  if (settings.campaign_status !== 'running') return;
  if (!isWithinSendingWindow(settings)) return;
  if (settings.next_send_at && Date.now() < Number(settings.next_send_at)) return;

  const sent24h = await getSentLast24h(env.DB);
  const cap = Math.max(1, Number(settings.daily_cap) || 40);
  if (sent24h >= cap) {
    await setCampaignState(env.DB, { status: 'paused', nextSendAt: null, currentLeadEmail: null });
    await addLog(
      env.DB,
      'warn',
      `Daily safety cap reached (${sent24h}/${cap} in rolling 24h). Campaign paused.`
    );
    return;
  }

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
    await setCampaignState(env.DB, { status: 'idle', nextSendAt: null, currentLeadEmail: null });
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
    await markLeadStatus(env.DB, nextLead.id, { status: 'failed', error: 'Subject or body cannot be empty.' });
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
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/api/')) {
      return handleApi(request, env);
    }
    if (env.ASSETS) {
      return env.ASSETS.fetch(request);
    }
    return new Response('Not found', { status: 404 });
  },
  scheduled(_event, env, ctx) {
    ctx.waitUntil(runScheduledTick(env));
  }
};
