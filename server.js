import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadState, saveState, getSentLast24h, createLeadRecord } from './lib/store.js';
import {
  verifyHostingerConnection,
  sendPlainTextEmail,
  findImapReplies,
  renderEmailTemplate,
  parseLeadsText
} from './lib/mailer.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const PORT = Number(process.env.PORT) || 3456;
const app = express();

app.use(express.json({ limit: '2mb' }));
app.use(express.static(path.join(__dirname, 'public')));

let state = loadState();
let sessionPassword = process.env.HOSTINGER_PASSWORD || '';

const campaignRuntime = {
  status: 'idle', // idle | running | paused
  nextSendAt: null,
  currentLeadEmail: null,
  cancelWait: null,
  runToken: 0
};

const sseClients = new Set();

function buildPublicSnapshot() {
  const sentLast24h = getSentLast24h(state);
  const counts = {
    total: state.leads.length,
    pending: 0,
    sent: 0,
    replied: 0,
    skipped: 0,
    failed: 0
  };
  for (const lead of state.leads) {
    if (counts[lead.status] !== undefined) counts[lead.status] += 1;
  }

  return {
    settings: state.settings,
    hasPassword: Boolean(sessionPassword),
    template: state.template,
    leads: state.leads,
    logs: state.logs,
    counts,
    sentLast24h,
    runtime: {
      status: campaignRuntime.status,
      nextSendAt: campaignRuntime.nextSendAt,
      currentLeadEmail: campaignRuntime.currentLeadEmail
    }
  };
}

function broadcastState() {
  const payload = `data: ${JSON.stringify(buildPublicSnapshot())}\n\n`;
  for (const res of sseClients) {
    res.write(payload);
  }
}

function addLog(level, message) {
  state.logs.unshift({
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    time: new Date().toISOString(),
    level, // info | success | warn | error
    message
  });
  if (state.logs.length > 150) {
    state.logs.length = 150;
  }
  saveState(state);
  broadcastState();
}

function getEffectiveConfig(bodyOverrides = {}) {
  if (typeof bodyOverrides.password === 'string' && bodyOverrides.password.length > 0) {
    sessionPassword = bodyOverrides.password;
  }
  return {
    ...state.settings,
    ...bodyOverrides,
    password: sessionPassword
  };
}

function sleepCancellable(ms) {
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      campaignRuntime.cancelWait = null;
      resolve(false); // completed normally
    }, ms);

    campaignRuntime.cancelWait = () => {
      clearTimeout(timer);
      campaignRuntime.cancelWait = null;
      resolve(true); // cancelled
    };
  });
}

function randomInt(min, max) {
  const lo = Math.max(1, Math.floor(Math.min(min, max)));
  const hi = Math.max(lo, Math.floor(Math.max(min, max)));
  return Math.floor(Math.random() * (hi - lo + 1)) + lo;
}

async function markRepliesFromImap(config) {
  const trackedLeads = state.leads.filter((l) => l.status === 'pending' || l.status === 'sent');
  if (trackedLeads.length === 0) return 0;

  const repliedSet = await findImapReplies(
    config,
    trackedLeads.map((l) => l.email)
  );

  let updatedCount = 0;
  for (const lead of state.leads) {
    if (repliedSet.has(lead.email.toLowerCase()) && lead.status !== 'replied') {
      lead.status = 'replied';
      lead.repliedAt = new Date().toISOString();
      lead.error = '';
      updatedCount += 1;
    }
  }

  if (updatedCount > 0) {
    saveState(state);
    broadcastState();
  }
  return updatedCount;
}

async function runCampaignLoop(token) {
  addLog('info', 'Campaign started. Using Hostinger SMTP with randomized human-like delays.');

  while (campaignRuntime.status === 'running' && campaignRuntime.runToken === token) {
    // 1. Check daily rolling 24h limit
    const sent24h = getSentLast24h(state);
    const cap = Math.max(1, Number(state.settings.dailyCap) || 40);
    if (sent24h >= cap) {
      addLog('warn', `Daily safety cap reached (${sent24h}/${cap} in rolling 24h). Campaign paused.`);
      campaignRuntime.status = 'paused';
      campaignRuntime.nextSendAt = null;
      campaignRuntime.currentLeadEmail = null;
      broadcastState();
      return;
    }

    // 2. Optionally check IMAP replies before processing next pending lead
    if (state.settings.checkImapBeforeSend) {
      try {
        const newlyReplied = await markRepliesFromImap({
          ...state.settings,
          password: sessionPassword
        });
        if (newlyReplied > 0) {
          addLog('info', `IMAP sync flagged ${newlyReplied} lead(s) as Replied so they won't be emailed.`);
        }
      } catch (err) {
        addLog('warn', `IMAP pre-check skipped: ${err.message}`);
      }
    }

    if (campaignRuntime.status !== 'running' || campaignRuntime.runToken !== token) break;

    // 3. Pick next pending lead
    const nextLead = state.leads.find((l) => l.status === 'pending');
    if (!nextLead) {
      addLog('success', 'All pending leads processed. Campaign complete.');
      campaignRuntime.status = 'idle';
      campaignRuntime.nextSendAt = null;
      campaignRuntime.currentLeadEmail = null;
      broadcastState();
      return;
    }

    campaignRuntime.currentLeadEmail = nextLead.email;
    broadcastState();

    // 4. Render plain-text email and send
    const rendered = renderEmailTemplate(state.template, nextLead, state.settings);
    if (!rendered.subject || !rendered.body) {
      nextLead.status = 'failed';
      nextLead.error = 'Subject or body cannot be empty.';
      saveState(state);
      addLog('error', `Skipped ${nextLead.email}: Subject or body is empty.`);
      continue;
    }

    try {
      await sendPlainTextEmail(
        { ...state.settings, password: sessionPassword },
        {
          to: nextLead.email,
          subject: rendered.subject,
          text: rendered.body
        }
      );
      nextLead.status = 'sent';
      nextLead.sentAt = new Date().toISOString();
      nextLead.error = '';
      state.sentTimestamps.push(Date.now());
      saveState(state);
      addLog('success', `Sent plain-text email to ${nextLead.email} (${nextLead.company || 'No company'})`);
    } catch (err) {
      nextLead.status = 'failed';
      nextLead.error = err?.message || 'SMTP send failed';
      saveState(state);
      addLog('error', `Failed sending to ${nextLead.email}: ${nextLead.error}`);
    }

    campaignRuntime.currentLeadEmail = null;

    // Check if there are still more pending leads before waiting
    const hasMore = state.leads.some((l) => l.status === 'pending');
    if (!hasMore) {
      addLog('success', 'All pending leads processed. Campaign complete.');
      campaignRuntime.status = 'idle';
      campaignRuntime.nextSendAt = null;
      broadcastState();
      return;
    }

    // 5. Randomized delay between sends
    const delaySec = randomInt(state.settings.minDelaySec, state.settings.maxDelaySec);
    campaignRuntime.nextSendAt = Date.now() + delaySec * 1000;
    addLog('info', `Waiting ${delaySec}s before next send to keep Hostinger reputation safe.`);
    broadcastState();

    const cancelled = await sleepCancellable(delaySec * 1000);
    campaignRuntime.nextSendAt = null;
    if (cancelled || campaignRuntime.status !== 'running' || campaignRuntime.runToken !== token) {
      break;
    }
  }

  campaignRuntime.nextSendAt = null;
  campaignRuntime.currentLeadEmail = null;
  broadcastState();
}

// --- API Routes ---

app.get('/api/events', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();

  sseClients.add(res);
  res.write(`data: ${JSON.stringify(buildPublicSnapshot())}\n\n`);

  req.on('close', () => {
    sseClients.delete(res);
  });
});

app.get('/api/state', (_req, res) => {
  res.json(buildPublicSnapshot());
});

app.post('/api/settings', (req, res) => {
  const { password, ...rest } = req.body || {};
  if (typeof password === 'string' && password.length > 0) {
    sessionPassword = password;
  }
  state.settings = {
    ...state.settings,
    ...rest,
    smtpPort: Number(rest.smtpPort ?? state.settings.smtpPort) || 465,
    imapPort: Number(rest.imapPort ?? state.settings.imapPort) || 993,
    dailyCap: Math.max(1, Number(rest.dailyCap ?? state.settings.dailyCap) || 40),
    minDelaySec: Math.max(1, Number(rest.minDelaySec ?? state.settings.minDelaySec) || 180),
    maxDelaySec: Math.max(1, Number(rest.maxDelaySec ?? state.settings.maxDelaySec) || 480)
  };
  saveState(state);
  broadcastState();
  res.json({ ok: true, snapshot: buildPublicSnapshot() });
});

app.post('/api/template', (req, res) => {
  const { subject, body } = req.body || {};
  state.template = {
    subject: String(subject ?? state.template.subject),
    body: String(body ?? state.template.body)
  };
  saveState(state);
  broadcastState();
  res.json({ ok: true });
});

app.post('/api/smtp/verify', async (req, res) => {
  try {
    const config = getEffectiveConfig(req.body || {});
    state.settings = {
      ...state.settings,
      smtpHost: config.smtpHost || 'smtp.hostinger.com',
      smtpPort: Number(config.smtpPort) || 465,
      imapHost: config.imapHost || 'imap.hostinger.com',
      imapPort: Number(config.imapPort) || 993,
      email: config.email || '',
      senderName: config.senderName || ''
    };
    saveState(state);

    const result = await verifyHostingerConnection(config, true);
    addLog(
      result.imapVerified ? 'success' : 'warn',
      result.imapVerified
        ? `Verified Hostinger SMTP (${config.smtpHost}:${config.smtpPort}) & IMAP (${config.imapHost}:${config.imapPort}) for ${config.email}`
        : `SMTP verified for ${config.email}, but IMAP warning: ${result.imapWarning}`
    );
    res.json({ ok: true, ...result });
  } catch (err) {
    addLog('error', `Hostinger verification failed: ${err.message}`);
    res.status(400).json({ ok: false, error: err.message });
  }
});

app.post('/api/smtp/test', async (req, res) => {
  try {
    const { to, subject, body, ...connOverrides } = req.body || {};
    const config = getEffectiveConfig(connOverrides);
    if (!config.email || !config.password) {
      return res.status(400).json({ ok: false, error: 'Enter your Hostinger email and password first.' });
    }
    const target = String(to || config.email).trim();
    const previewLead = state.leads[0] || {
      firstName: 'Alex',
      company: 'Acme Ventures',
      customLine: 'Loved your recent thesis post on vertical AI.',
      email: target
    };
    const rendered = renderEmailTemplate(
      {
        subject: subject ?? state.template.subject,
        body: body ?? state.template.body
      },
      previewLead,
      config
    );

    const info = await sendPlainTextEmail(config, {
      to: target,
      subject: `[Test] ${rendered.subject}`,
      text: rendered.body
    });

    addLog('success', `Test email delivered to ${target} (Message-ID: ${info.messageId})`);
    res.json({ ok: true, messageId: info.messageId });
  } catch (err) {
    addLog('error', `Test email failed: ${err.message}`);
    res.status(400).json({ ok: false, error: err.message });
  }
});

app.post('/api/imap/check-replies', async (req, res) => {
  try {
    const config = getEffectiveConfig(req.body || {});
    if (!config.email || !config.password) {
      return res.status(400).json({ ok: false, error: 'Enter your Hostinger email and password first.' });
    }
    const updated = await markRepliesFromImap(config);
    addLog('info', `Manual IMAP reply scan complete: ${updated} new reply/replies detected.`);
    res.json({ ok: true, updated });
  } catch (err) {
    addLog('error', `IMAP reply scan failed: ${err.message}`);
    res.status(400).json({ ok: false, error: err.message });
  }
});

app.post('/api/leads', (req, res) => {
  const { email, firstName, company, customLine } = req.body || {};
  const cleanEmail = String(email || '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
    return res.status(400).json({ ok: false, error: 'Valid email address is required.' });
  }
  const existing = state.leads.find((l) => l.email === cleanEmail);
  if (existing) {
    return res.status(409).json({ ok: false, error: 'Lead with this email already exists.' });
  }
  const lead = createLeadRecord({ email: cleanEmail, firstName, company, customLine });
  state.leads.push(lead);
  saveState(state);
  broadcastState();
  res.json({ ok: true, lead });
});

app.post('/api/leads/import', (req, res) => {
  const { rawText } = req.body || {};
  const parsed = parseLeadsText(rawText);
  if (parsed.length === 0) {
    return res.status(400).json({ ok: false, error: 'No valid email rows found. Expected CSV/TSV with an email column.' });
  }

  const existingSet = new Set(state.leads.map((l) => l.email.toLowerCase()));
  let added = 0;
  let duplicates = 0;

  for (const row of parsed) {
    const cleanEmail = row.email.trim().toLowerCase();
    if (existingSet.has(cleanEmail)) {
      duplicates += 1;
      continue;
    }
    existingSet.add(cleanEmail);
    state.leads.push(createLeadRecord(row));
    added += 1;
  }

  saveState(state);
  addLog('info', `Imported ${added} lead(s)${duplicates ? ` (${duplicates} duplicate(s) skipped)` : ''}.`);
  res.json({ ok: true, added, duplicates });
});

app.patch('/api/leads/:id', (req, res) => {
  const lead = state.leads.find((l) => l.id === req.params.id);
  if (!lead) return res.status(404).json({ ok: false, error: 'Lead not found' });

  const allowed = ['firstName', 'company', 'customLine', 'status'];
  for (const key of allowed) {
    if (req.body?.[key] !== undefined) {
      lead[key] = String(req.body[key]).trim();
    }
  }
  if (req.body?.status === 'pending') {
    lead.error = '';
  }
  saveState(state);
  broadcastState();
  res.json({ ok: true, lead });
});

app.delete('/api/leads/:id', (req, res) => {
  state.leads = state.leads.filter((l) => l.id !== req.params.id);
  saveState(state);
  broadcastState();
  res.json({ ok: true });
});

app.post('/api/leads/clear', (_req, res) => {
  if (campaignRuntime.status === 'running') {
    return res.status(400).json({ ok: false, error: 'Stop the running campaign before clearing leads.' });
  }
  state.leads = [];
  saveState(state);
  addLog('info', 'Cleared all leads.');
  res.json({ ok: true });
});

app.post('/api/campaign/start', (req, res) => {
  getEffectiveConfig(req.body || {});
  if (!state.settings.email || !sessionPassword) {
    return res.status(400).json({ ok: false, error: 'Enter your Hostinger email and password before starting.' });
  }
  const hasPending = state.leads.some((l) => l.status === 'pending');
  if (!hasPending) {
    return res.status(400).json({ ok: false, error: 'No pending leads in the queue.' });
  }
  if (campaignRuntime.status === 'running') {
    return res.json({ ok: true, status: 'running' });
  }

  campaignRuntime.status = 'running';
  campaignRuntime.runToken += 1;
  broadcastState();
  runCampaignLoop(campaignRuntime.runToken);
  res.json({ ok: true, status: 'running' });
});

app.post('/api/campaign/pause', (_req, res) => {
  if (campaignRuntime.status !== 'running') {
    return res.json({ ok: true, status: campaignRuntime.status });
  }
  campaignRuntime.status = 'paused';
  campaignRuntime.runToken += 1;
  if (campaignRuntime.cancelWait) campaignRuntime.cancelWait();
  addLog('warn', 'Campaign paused by user.');
  res.json({ ok: true, status: 'paused' });
});

app.post('/api/campaign/stop', (_req, res) => {
  campaignRuntime.status = 'idle';
  campaignRuntime.runToken += 1;
  if (campaignRuntime.cancelWait) campaignRuntime.cancelWait();
  campaignRuntime.nextSendAt = null;
  campaignRuntime.currentLeadEmail = null;
  addLog('warn', 'Campaign stopped.');
  res.json({ ok: true, status: 'idle' });
});

app.listen(PORT, '127.0.0.1', () => {
  console.log(`Hostinger Outreach Single-Page App running at http://localhost:${PORT}`);
});
