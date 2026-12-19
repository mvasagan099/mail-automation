const AGENTIC_MAIL_BASE = 'https://api.mail.hostinger.com';

async function hostingerFetch(token, path, options = {}) {
  if (!token) {
    throw new Error('HOSTINGER_MAIL_TOKEN is not configured.');
  }
  const res = await fetch(`${AGENTIC_MAIL_BASE}${path}`, {
    ...options,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/json',
      ...(options.body ? { 'Content-Type': 'application/json' } : {}),
      ...(options.headers || {})
    }
  });

  const text = await res.text();
  let data = {};
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { raw: text };
  }

  if (!res.ok) {
    const errMsg = data?.message || data?.error || `Hostinger Mail API error (${res.status})`;
    throw new Error(errMsg);
  }
  return data;
}

/**
 * Verify Agentic Mail Bearer token and extract the mailboxResourceId & email.
 */
export async function fetchMailboxProfile(token) {
  const data = await hostingerFetch(token, '/api/v1/me', { method: 'GET' });
  const mailboxes = Array.isArray(data?.mailboxes)
    ? data.mailboxes
    : Array.isArray(data?.data?.mailboxes)
      ? data.data.mailboxes
      : Array.isArray(data?.data)
        ? data.data
        : data?.mailbox
          ? [data.mailbox]
          : [];

  const first = mailboxes[0] || data?.data || data || {};
  const mailboxResourceId =
    first.resourceId || first.mailboxResourceId || first.id || data?.mailboxResourceId || '';
  const email = first.email || first.address || data?.email || '';

  return {
    mailboxResourceId: String(mailboxResourceId || ''),
    email: String(email || '').trim().toLowerCase(),
    raw: data
  };
}

/**
 * Send a 1-to-1 plain-text email via Hostinger Agentic Mail REST API.
 * Intentionally omits `html` so messages remain genuine plain text.
 */
export async function sendPlainTextViaAgenticMail(
  token,
  mailboxResourceId,
  { to, displayName, subject, text, attachments = [] }
) {
  if (!mailboxResourceId) {
    throw new Error('Missing mailboxResourceId. Run Verify Agentic Mail first.');
  }

  const payload = {
    to: [to],
    subject,
    text
  };
  if (displayName) {
    payload.displayName = displayName;
  }
  if (Array.isArray(attachments) && attachments.length > 0) {
    payload.attachments = attachments.map((att) => ({
      filename: att.filename,
      contentType: att.contentType || 'application/pdf',
      content: att.content,
      encoding: att.encoding || 'base64'
    }));
  }

  const data = await hostingerFetch(
    token,
    `/api/v1/mailboxes/${encodeURIComponent(mailboxResourceId)}/send`,
    {
      method: 'POST',
      body: JSON.stringify(payload)
    }
  );

  return {
    messageId: data?.messageId || data?.id || data?.data?.id || 'accepted',
    raw: data
  };
}

/**
 * Register a message.received webhook in Hostinger Agentic Mail.
 */
export async function registerReplyWebhook(token, mailboxResourceId, webhookUrl) {
  if (!mailboxResourceId) {
    throw new Error('Missing mailboxResourceId. Run Verify Agentic Mail first.');
  }
  return hostingerFetch(
    token,
    `/api/v1/mailboxes/${encodeURIComponent(mailboxResourceId)}/webhooks`,
    {
      method: 'POST',
      body: JSON.stringify({
        name: 'Outreach Reply & Bounce Guard',
        description: 'Marks replied leads and auto-pauses on consecutive bounces',
        events: ['message.received'],
        status: 'active',
        url: webhookUrl
      })
    }
  );
}

async function queryTxtRecords(name) {
  const url = `https://cloudflare-dns.com/dns-query?name=${encodeURIComponent(name)}&type=TXT`;
  const res = await fetch(url, { headers: { Accept: 'application/dns-json' } });
  if (!res.ok) throw new Error(`DNS query failed (${res.status})`);
  const json = await res.json();
  const answers = Array.isArray(json.Answer) ? json.Answer : [];
  return answers
    .filter((a) => a.type === 16 && typeof a.data === 'string')
    .map((a) => a.data.replace(/^"|"$/g, '').replace(/"\s*"/g, ''));
}

/**
 * Check SPF and DMARC TXT records for the sender domain using Cloudflare DoH.
 */
export async function checkDomainDns(emailOrDomain) {
  const domain = String(emailOrDomain || '').includes('@')
    ? String(emailOrDomain).split('@')[1].trim().toLowerCase()
    : String(emailOrDomain || '').trim().toLowerCase();

  if (!domain || !domain.includes('.')) {
    throw new Error('Enter a valid sender email or domain first.');
  }

  const [rootTxt, dmarcTxt] = await Promise.all([
    queryTxtRecords(domain),
    queryTxtRecords(`_dmarc.${domain}`)
  ]);

  const spfRecords = rootTxt.filter((r) => r.toLowerCase().startsWith('v=spf1'));
  const dmarcRecords = dmarcTxt.filter((r) => r.toLowerCase().startsWith('v=dmarc1'));

  const warnings = [];
  if (spfRecords.length === 0) {
    warnings.push('Missing SPF record (expected v=spf1 include:_spf.mail.hostinger.com ~all).');
  } else if (spfRecords.length > 1) {
    warnings.push('Multiple SPF TXT records found — merge into a single v=spf1 record or SPF fails.');
  } else if (!spfRecords[0].toLowerCase().includes('hostinger')) {
    warnings.push(`SPF found (${spfRecords[0]}), verify it includes _spf.mail.hostinger.com.`);
  }

  if (dmarcRecords.length === 0) {
    warnings.push(`Missing DMARC record on _dmarc.${domain} (recommended: v=DMARC1; p=none;).`);
  }

  return {
    domain,
    spfOk: spfRecords.length === 1,
    spfRecords,
    dmarcOk: dmarcRecords.length >= 1,
    dmarcRecords,
    warnings,
    note: 'Also verify DKIM is enabled in Hostinger hPanel → Emails → DNS / Email Deliverability.'
  };
}

/**
 * Extract sender / bounce details from an incoming Agentic Mail webhook payload.
 */
export function parseWebhookIncomingEvent(payload) {
  const msg = payload?.data?.message || payload?.message || payload?.data || payload || {};
  const fromRaw = msg.from || msg.sender || payload?.from || '';
  const fromEmail = extractFirstEmail(
    typeof fromRaw === 'string'
      ? fromRaw
      : Array.isArray(fromRaw)
        ? fromRaw[0]?.address || fromRaw[0]?.email || fromRaw[0]
        : fromRaw?.address || fromRaw?.email || ''
  );

  const subject = String(msg.subject || payload?.subject || '');
  const snippet = String(msg.text || msg.snippet || msg.body || payload?.text || '');
  const combined = `${fromEmail} ${subject} ${snippet}`.toLowerCase();

  const isBounce =
    fromEmail.startsWith('mailer-daemon@') ||
    fromEmail.startsWith('postmaster@') ||
    /delivery status notification|undeliverable|mail delivery failed|550 5\.|address rejected|user unknown/.test(
      combined
    );

  // If bounce, try to find the bounced recipient email mentioned in the DSN body
  let bouncedRecipient = '';
  if (isBounce) {
    const matches = snippet.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g) || [];
    bouncedRecipient =
      matches.map((m) => m.toLowerCase()).find((m) => m !== fromEmail && !m.includes('hostinger')) ||
      '';
  }

  return {
    fromEmail,
    subject,
    isBounce,
    bouncedRecipient
  };
}

function extractFirstEmail(str) {
  const match = String(str || '').match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/);
  return match ? match[0].toLowerCase() : '';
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
    [
      'email',
      'e-mail',
      'first',
      'firstname',
      'first_name',
      'name',
      'company',
      'fund',
      'custom',
      'customline',
      'intro'
    ].includes(c)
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
