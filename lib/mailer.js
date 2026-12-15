import nodemailer from 'nodemailer';
import { ImapFlow } from 'imapflow';

/**
 * Create a Nodemailer transporter for Hostinger SMTP.
 * Port 465 uses implicit SSL/TLS; Port 587 uses STARTTLS.
 */
export function createSmtpTransporter(config) {
  const port = Number(config.smtpPort) || 465;
  const secure = port === 465;

  return nodemailer.createTransport({
    host: config.smtpHost || 'smtp.hostinger.com',
    port,
    secure,
    requireTLS: !secure,
    auth: {
      user: config.email,
      pass: config.password
    },
    connectionTimeout: 15000,
    greetingTimeout: 15000,
    socketTimeout: 20000
  });
}

function createImapClient(config) {
  return new ImapFlow({
    host: config.imapHost || 'imap.hostinger.com',
    port: Number(config.imapPort) || 993,
    secure: true,
    auth: {
      user: config.email,
      pass: config.password
    },
    logger: false,
    connectionTimeout: 15000,
    greetingTimeout: 15000,
    socketTimeout: 20000
  });
}

/**
 * Verify both SMTP and (optionally) IMAP credentials against Hostinger.
 */
export async function verifyHostingerConnection(config, checkImap = true) {
  if (!config.email || !config.password) {
    throw new Error('Hostinger email address and mailbox password are required.');
  }

  const transporter = createSmtpTransporter(config);
  await transporter.verify();

  let imapVerified = false;
  let imapWarning = '';
  if (checkImap) {
    const client = createImapClient(config);
    try {
      await client.connect();
      imapVerified = true;
      await client.logout();
    } catch (err) {
      imapWarning = err?.message || 'IMAP connection failed';
    }
  }

  return {
    smtpVerified: true,
    imapVerified,
    imapWarning
  };
}

/**
 * Send a clean 1-to-1 plain-text email via Hostinger SMTP.
 */
export async function sendPlainTextEmail(config, { to, subject, text }) {
  const transporter = createSmtpTransporter(config);
  const fromHeader = config.senderName
    ? `"${config.senderName.replace(/"/g, '')}" <${config.email}>`
    : config.email;

  const info = await transporter.sendMail({
    from: fromHeader,
    to,
    subject,
    text
  });

  return {
    messageId: info.messageId,
    accepted: info.accepted,
    rejected: info.rejected
  };
}

/**
 * Scan Hostinger INBOX via IMAP for messages sent from any tracked lead address.
 * Returns a Set of lowercase email addresses that have replied.
 */
export async function findImapReplies(config, targetEmails, lookbackDays = 30) {
  const normalizedTargets = new Set(
    targetEmails.map((e) => String(e || '').trim().toLowerCase()).filter(Boolean)
  );
  if (normalizedTargets.size === 0) return new Set();

  const client = createImapClient(config);
  const replied = new Set();

  await client.connect();
  let lock;
  try {
    lock = await client.getMailboxLock('INBOX');
    const sinceDate = new Date(Date.now() - lookbackDays * 24 * 60 * 60 * 1000);
    const uids = await client.search({ since: sinceDate }, { uid: true });

    if (uids.length > 0) {
      // Check most recent messages first (cap at 500 recent messages for speed)
      const recentUids = uids.slice(-500);
      for await (const msg of client.fetch(recentUids, { envelope: true }, { uid: true })) {
        const fromList = msg.envelope?.from || [];
        for (const addr of fromList) {
          const email = String(addr.address || '').trim().toLowerCase();
          if (email && normalizedTargets.has(email)) {
            replied.add(email);
          }
        }
      }
    }
  } finally {
    if (lock) lock.release();
    await client.logout().catch(() => {});
  }

  return replied;
}

/**
 * Replace {{placeholder}} tokens in subject/body using lead and sender fields.
 */
export function renderEmailTemplate(template, lead, settings = {}) {
  const vars = {
    firstname: lead.firstName || 'there',
    first_name: lead.firstName || 'there',
    name: lead.firstName || 'there',
    company: lead.company || 'your team',
    fund: lead.company || 'your team',
    customline: lead.customLine || '',
    custom_line: lead.customLine || '',
    intro: lead.customLine || '',
    email: lead.email || '',
    sendername: settings.senderName || settings.email || ''
  };

  const replaceTokens = (str) =>
    String(str || '')
      .replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (match, key) => {
        const normalized = key.toLowerCase();
        return normalized in vars ? vars[normalized] : match;
      })
      // Clean up triple blank lines if customLine is empty
      .replace(/\n{3,}/g, '\n\n')
      .trim();

  return {
    subject: replaceTokens(template.subject),
    body: replaceTokens(template.body)
  };
}

/**
 * Parse CSV or TSV text pasted from spreadsheets into normalized lead objects.
 */
export function parseLeadsText(rawText) {
  const lines = String(rawText || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  if (lines.length === 0) return [];

  const firstLine = lines[0];
  const delimiter = firstLine.includes('\t') ? '\t' : ',';

  const splitRow = (row) => {
    if (delimiter === '\t') {
      return row.split('\t').map((c) => c.trim().replace(/^"|"$/g, ''));
    }
    const cols = [];
    let current = '';
    let inQuotes = false;
    for (let i = 0; i < row.length; i += 1) {
      const ch = row[i];
      if (ch === '"' && row[i + 1] === '"') {
        current += '"';
        i += 1;
      } else if (ch === '"') {
        inQuotes = !inQuotes;
      } else if (ch === ',' && !inQuotes) {
        cols.push(current.trim());
        current = '';
      } else {
        current += ch;
      }
    }
    cols.push(current.trim());
    return cols;
  };

  const firstCols = splitRow(firstLine).map((c) => c.toLowerCase());
  const looksLikeHeader = firstCols.some((c) =>
    ['email', 'e-mail', 'first', 'firstname', 'first_name', 'name', 'company', 'fund', 'custom', 'customline', 'intro'].includes(c)
  );

  let colMap = { email: 0, firstName: 1, company: 2, customLine: 3 };
  let startIdx = 0;

  if (looksLikeHeader) {
    startIdx = 1;
    colMap = { email: -1, firstName: -1, company: -1, customLine: -1 };
    firstCols.forEach((col, idx) => {
      if (col.includes('email')) colMap.email = idx;
      else if (['firstname', 'first_name', 'first', 'name'].includes(col)) colMap.firstName = idx;
      else if (['company', 'fund', 'firm', 'organization', 'org'].includes(col)) colMap.company = idx;
      else if (['customline', 'custom_line', 'custom', 'intro', 'note', 'personalization'].includes(col)) {
        colMap.customLine = idx;
      }
    });
  }

  const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  const leads = [];

  for (let i = startIdx; i < lines.length; i += 1) {
    const cols = splitRow(lines[i]);
    const emailIdx = colMap.email >= 0 ? colMap.email : cols.findIndex((c) => emailRegex.test(c));
    if (emailIdx < 0 || !cols[emailIdx] || !emailRegex.test(cols[emailIdx])) {
      continue;
    }
    leads.push({
      email: cols[emailIdx],
      firstName: colMap.firstName >= 0 ? cols[colMap.firstName] || '' : '',
      company: colMap.company >= 0 ? cols[colMap.company] || '' : '',
      customLine: colMap.customLine >= 0 ? cols[colMap.customLine] || '' : ''
    });
  }

  return leads;
}
