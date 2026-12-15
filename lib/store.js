import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const DATA_DIR = path.resolve('data');
const STATE_FILE = path.join(DATA_DIR, 'state.json');

const DEFAULT_STATE = {
  settings: {
    smtpHost: 'smtp.hostinger.com',
    smtpPort: 465,
    imapHost: 'imap.hostinger.com',
    imapPort: 993,
    email: process.env.HOSTINGER_EMAIL || '',
    senderName: process.env.HOSTINGER_NAME || '',
    dailyCap: 40,
    minDelaySec: 180,
    maxDelaySec: 480,
    checkImapBeforeSend: true
  },
  template: {
    subject: 'Quick note on {{company}}',
    body: `Hi {{firstName}},

{{customLine}}

We are building a focused solution in this space and raising our current round. Would you be open to a quick 15-minute intro next week?

Best,
{{senderName}}`
  },
  leads: [],
  sentTimestamps: [],
  logs: []
};

function ensureDataDir() {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
}

export function loadState() {
  ensureDataDir();
  if (!fs.existsSync(STATE_FILE)) {
    return structuredClone(DEFAULT_STATE);
  }
  try {
    const raw = fs.readFileSync(STATE_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    return {
      settings: { ...DEFAULT_STATE.settings, ...(parsed.settings || {}) },
      template: { ...DEFAULT_STATE.template, ...(parsed.template || {}) },
      leads: Array.isArray(parsed.leads) ? parsed.leads : [],
      sentTimestamps: Array.isArray(parsed.sentTimestamps) ? parsed.sentTimestamps : [],
      logs: Array.isArray(parsed.logs) ? parsed.logs.slice(0, 150) : []
    };
  } catch {
    return structuredClone(DEFAULT_STATE);
  }
}

export function saveState(state) {
  ensureDataDir();
  // Prune timestamps older than 24h to keep the state file small
  const cutoff = Date.now() - 24 * 60 * 60 * 1000;
  const pruned = {
    ...state,
    sentTimestamps: (state.sentTimestamps || []).filter((ts) => ts >= cutoff),
    logs: (state.logs || []).slice(0, 150)
  };
  fs.writeFileSync(STATE_FILE, JSON.stringify(pruned, null, 2), 'utf8');
}

export function getSentLast24h(state) {
  const cutoff = Date.now() - 24 * 60 * 60 * 1000;
  return (state.sentTimestamps || []).filter((ts) => ts >= cutoff).length;
}

export function createLeadRecord(input) {
  const email = String(input.email || '').trim().toLowerCase();
  return {
    id: input.id || crypto.randomUUID(),
    email,
    firstName: String(input.firstName || '').trim(),
    company: String(input.company || '').trim(),
    customLine: String(input.customLine || '').trim(),
    status: input.status || 'pending', // pending | sent | replied | skipped | failed
    error: input.error || '',
    sentAt: input.sentAt || null,
    repliedAt: input.repliedAt || null
  };
}
