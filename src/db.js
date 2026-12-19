const ONE_DAY_MS = 24 * 60 * 60 * 1000;

function mapLead(row) {
  return {
    id: row.id,
    email: row.email,
    firstName: row.first_name || '',
    company: row.company || '',
    customLine: row.custom_line || '',
    status: row.status,
    error: row.error || '',
    sentAt: row.sent_at || null,
    repliedAt: row.replied_at || null
  };
}

export async function getSettingsRow(db) {
  await db.prepare('INSERT OR IGNORE INTO settings (id) VALUES (1)').run();
  return db.prepare('SELECT * FROM settings WHERE id = 1').first();
}

export async function getSentLast24h(db) {
  const cutoff = Date.now() - ONE_DAY_MS;
  await db.prepare('DELETE FROM sent_timestamps WHERE sent_at < ?').bind(cutoff).run();
  const row = await db
    .prepare('SELECT COUNT(*) AS cnt FROM sent_timestamps WHERE sent_at >= ?')
    .bind(cutoff)
    .first();
  return Number(row?.cnt || 0);
}

export async function recordSentTimestamp(db, ts = Date.now()) {
  await db.prepare('INSERT INTO sent_timestamps (sent_at) VALUES (?)').bind(ts).run();
}

export async function addLog(db, level, message) {
  const id = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const now = Date.now();
  await db
    .prepare('INSERT INTO logs (id, time, level, message, created_at) VALUES (?, ?, ?, ?, ?)')
    .bind(id, new Date(now).toISOString(), level, String(message || ''), now)
    .run();

  // Keep latest 150 log rows
  await db
    .prepare(
      'DELETE FROM logs WHERE id NOT IN (SELECT id FROM logs ORDER BY created_at DESC LIMIT 150)'
    )
    .run();
}

export async function getAttachmentMeta(db) {
  const row = await db
    .prepare('SELECT filename, content_type, size_bytes, updated_at FROM attachments WHERE id = 1')
    .first()
    .catch(() => null);
  if (!row) return null;
  return {
    filename: row.filename,
    contentType: row.content_type || 'application/pdf',
    sizeBytes: Number(row.size_bytes) || 0,
    updatedAt: Number(row.updated_at) || null
  };
}

export async function getPublicSnapshot(db, env = {}) {
  const [settingsRow, sentLast24h, leadsResult, logsResult, attachment] = await Promise.all([
    getSettingsRow(db),
    getSentLast24h(db),
    db.prepare('SELECT * FROM leads ORDER BY created_at ASC').all(),
    db.prepare('SELECT id, time, level, message FROM logs ORDER BY created_at DESC LIMIT 150').all(),
    getAttachmentMeta(db)
  ]);

  const leads = (leadsResult.results || []).map(mapLead);
  const counts = {
    total: leads.length,
    pending: 0,
    sent: 0,
    replied: 0,
    skipped: 0,
    failed: 0
  };
  for (const lead of leads) {
    if (counts[lead.status] !== undefined) counts[lead.status] += 1;
  }

  return {
    settings: {
      email: settingsRow.email || '',
      mailboxResourceId: settingsRow.mailbox_resource_id || '',
      senderName: settingsRow.sender_name || '',
      dailyCap: Number(settingsRow.daily_cap) || 40,
      minDelaySec: Number(settingsRow.min_delay_sec) || 180,
      maxDelaySec: Number(settingsRow.max_delay_sec) || 480,
      sendWindowEnabled: Boolean(settingsRow.send_window_enabled),
      sendWindowStartUtc: Number(settingsRow.send_window_start_utc ?? 8),
      sendWindowEndUtc: Number(settingsRow.send_window_end_utc ?? 19),
      weekdaysOnly: Boolean(settingsRow.weekdays_only),
      requireCustomLine: Boolean(settingsRow.require_custom_line),
      checkRepliesEnabled: Boolean(settingsRow.check_replies_enabled),
      consecutiveBounces: Number(settingsRow.consecutive_bounces) || 0
    },
    hasMailToken: Boolean(env.HOSTINGER_MAIL_TOKEN),
    hasDashboardPassword: Boolean(env.DASHBOARD_PASSWORD),
    hasWebhookSecret: Boolean(env.WEBHOOK_SECRET),
    template: {
      subject: settingsRow.subject || '',
      body: settingsRow.body || ''
    },
    attachment,
    leads,
    logs: logsResult.results || [],
    counts,
    sentLast24h,
    runtime: {
      status: settingsRow.campaign_status || 'idle',
      nextSendAt: settingsRow.next_send_at || null,
      currentLeadEmail: settingsRow.current_lead_email || null
    }
  };
}

export async function updateSettings(db, input) {
  const current = await getSettingsRow(db);
  const dailyCap = Math.max(1, Number(input.dailyCap ?? current.daily_cap) || 40);
  const minDelaySec = Math.max(60, Number(input.minDelaySec ?? current.min_delay_sec) || 180);
  const maxDelaySec = Math.max(minDelaySec, Number(input.maxDelaySec ?? current.max_delay_sec) || 480);
  const rawStart = input.sendWindowStartUtc ?? current.send_window_start_utc;
  const parsedStart = Number(rawStart);
  const sendWindowStartUtc =
    rawStart !== '' && Number.isFinite(parsedStart)
      ? Math.min(23, Math.max(0, Math.floor(parsedStart)))
      : 8;
  const rawEnd = input.sendWindowEndUtc ?? current.send_window_end_utc;
  const parsedEnd = Number(rawEnd);
  const sendWindowEndUtc =
    rawEnd !== '' && Number.isFinite(parsedEnd)
      ? Math.min(23, Math.max(0, Math.floor(parsedEnd)))
      : 19;

  await db
    .prepare(
      `UPDATE settings SET
        email = ?,
        mailbox_resource_id = ?,
        sender_name = ?,
        daily_cap = ?,
        min_delay_sec = ?,
        max_delay_sec = ?,
        send_window_enabled = ?,
        send_window_start_utc = ?,
        send_window_end_utc = ?,
        weekdays_only = ?,
        require_custom_line = ?,
        check_replies_enabled = ?
      WHERE id = 1`
    )
    .bind(
      String(input.email ?? current.email).trim().toLowerCase(),
      String(input.mailboxResourceId ?? current.mailbox_resource_id).trim(),
      String(input.senderName ?? current.sender_name).trim(),
      dailyCap,
      minDelaySec,
      maxDelaySec,
      input.sendWindowEnabled !== undefined ? (input.sendWindowEnabled ? 1 : 0) : current.send_window_enabled,
      sendWindowStartUtc,
      sendWindowEndUtc,
      input.weekdaysOnly !== undefined ? (input.weekdaysOnly ? 1 : 0) : current.weekdays_only,
      input.requireCustomLine !== undefined ? (input.requireCustomLine ? 1 : 0) : current.require_custom_line,
      input.checkRepliesEnabled !== undefined ? (input.checkRepliesEnabled ? 1 : 0) : current.check_replies_enabled
    )
    .run();
}

export async function updateTemplate(db, { subject, body }) {
  const current = await getSettingsRow(db);
  await db
    .prepare('UPDATE settings SET subject = ?, body = ? WHERE id = 1')
    .bind(
      String(subject ?? current.subject),
      String(body ?? current.body)
    )
    .run();
}

export async function setCampaignState(db, { status, nextSendAt, currentLeadEmail, consecutiveBounces }) {
  const current = await getSettingsRow(db);
  await db
    .prepare(
      `UPDATE settings SET
        campaign_status = ?,
        next_send_at = ?,
        current_lead_email = ?,
        consecutive_bounces = ?
      WHERE id = 1`
    )
    .bind(
      status !== undefined ? status : current.campaign_status,
      nextSendAt !== undefined ? nextSendAt : current.next_send_at,
      currentLeadEmail !== undefined ? currentLeadEmail : current.current_lead_email,
      consecutiveBounces !== undefined ? consecutiveBounces : current.consecutive_bounces
    )
    .run();
}

export async function addSingleLead(db, { email, firstName, company, customLine }) {
  const cleanEmail = String(email || '').trim().toLowerCase();
  const existing = await db.prepare('SELECT id FROM leads WHERE email = ?').bind(cleanEmail).first();
  if (existing) {
    return { conflict: true };
  }
  const id = crypto.randomUUID();
  const now = Date.now();
  await db
    .prepare(
      `INSERT INTO leads (id, email, first_name, company, custom_line, status, error, created_at)
       VALUES (?, ?, ?, ?, ?, 'pending', '', ?)`
    )
    .bind(id, cleanEmail, String(firstName || '').trim(), String(company || '').trim(), String(customLine || '').trim(), now)
    .run();

  const row = await db.prepare('SELECT * FROM leads WHERE id = ?').bind(id).first();
  return { lead: mapLead(row) };
}

export async function importLeadRows(db, rows) {
  let added = 0;
  let duplicates = 0;
  const baseTime = Date.now();

  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    const cleanEmail = String(row.email || '').trim().toLowerCase();
    const res = await db
      .prepare(
        `INSERT OR IGNORE INTO leads (id, email, first_name, company, custom_line, status, error, created_at)
         VALUES (?, ?, ?, ?, ?, 'pending', '', ?)`
      )
      .bind(
        crypto.randomUUID(),
        cleanEmail,
        String(row.firstName || '').trim(),
        String(row.company || '').trim(),
        String(row.customLine || '').trim(),
        baseTime + i
      )
      .run();

    if ((res.meta?.changes || 0) > 0) added += 1;
    else duplicates += 1;
  }

  return { added, duplicates };
}

export async function getNextPendingLead(db) {
  const row = await db
    .prepare("SELECT * FROM leads WHERE status = 'pending' ORDER BY created_at ASC LIMIT 1")
    .first();
  return row ? mapLead(row) : null;
}

export async function countPendingLeads(db, requireCustomLine = false) {
  const totalRow = await db
    .prepare("SELECT COUNT(*) AS cnt FROM leads WHERE status = 'pending'")
    .first();
  const missingCustomRow = requireCustomLine
    ? await db
        .prepare("SELECT COUNT(*) AS cnt FROM leads WHERE status = 'pending' AND TRIM(custom_line) = ''")
        .first()
    : { cnt: 0 };
  return {
    pendingCount: Number(totalRow?.cnt || 0),
    missingCustomCount: Number(missingCustomRow?.cnt || 0)
  };
}

export async function markLeadStatus(db, id, { status, error = '', sentAt = null, repliedAt = null }) {
  await db
    .prepare(
      `UPDATE leads SET
        status = ?,
        error = ?,
        sent_at = COALESCE(?, sent_at),
        replied_at = COALESCE(?, replied_at)
      WHERE id = ?`
    )
    .bind(status, error, sentAt, repliedAt, id)
    .run();
}

export async function updateLeadFields(db, id, body) {
  const existing = await db.prepare('SELECT * FROM leads WHERE id = ?').bind(id).first();
  if (!existing) return null;

  const nextStatus = body.status !== undefined ? String(body.status).trim() : existing.status;
  const nextError = nextStatus === 'pending' ? '' : existing.error;

  await db
    .prepare(
      `UPDATE leads SET
        first_name = ?,
        company = ?,
        custom_line = ?,
        status = ?,
        error = ?
      WHERE id = ?`
    )
    .bind(
      body.firstName !== undefined ? String(body.firstName).trim() : existing.first_name,
      body.company !== undefined ? String(body.company).trim() : existing.company,
      body.customLine !== undefined ? String(body.customLine).trim() : existing.custom_line,
      nextStatus,
      nextError,
      id
    )
    .run();

  const updated = await db.prepare('SELECT * FROM leads WHERE id = ?').bind(id).first();
  return mapLead(updated);
}

export async function markLeadRepliedByEmail(db, email) {
  const cleanEmail = String(email || '').trim().toLowerCase();
  if (!cleanEmail) return false;
  const res = await db
    .prepare(
      `UPDATE leads SET status = 'replied', replied_at = ?, error = ''
       WHERE email = ? AND status IN ('pending', 'sent')`
    )
    .bind(new Date().toISOString(), cleanEmail)
    .run();
  return (res.meta?.changes || 0) > 0;
}

export async function markLeadBouncedByEmail(db, email, reason) {
  const cleanEmail = String(email || '').trim().toLowerCase();
  if (!cleanEmail) return false;
  const res = await db
    .prepare(
      `UPDATE leads SET status = 'failed', error = ?
       WHERE email = ? AND status IN ('pending', 'sent')`
    )
    .bind(reason || 'Bounced (DSN received)', cleanEmail)
    .run();
  return (res.meta?.changes || 0) > 0;
}

const ATTACHMENT_CHUNK_SIZE = 250000;

export async function saveAttachment(db, { filename, contentType = 'application/pdf', sizeBytes, base64 }) {
  const cleanName = String(filename || 'attachment.pdf').replace(/[^\w.\- ()]/g, '_').slice(0, 140) || 'attachment.pdf';
  const now = Date.now();
  const stmts = [
    db.prepare('DELETE FROM attachment_chunks'),
    db.prepare('DELETE FROM attachments')
  ];
  for (let offset = 0, idx = 0; offset < base64.length; offset += ATTACHMENT_CHUNK_SIZE, idx += 1) {
    stmts.push(
      db
        .prepare('INSERT INTO attachment_chunks (chunk_index, data) VALUES (?, ?)')
        .bind(idx, base64.slice(offset, offset + ATTACHMENT_CHUNK_SIZE))
    );
  }
  stmts.push(
    db
      .prepare(
        `INSERT INTO attachments (id, filename, content_type, size_bytes, updated_at)
         VALUES (1, ?, ?, ?, ?)`
      )
      .bind(cleanName, contentType, Number(sizeBytes) || 0, now)
  );
  await db.batch(stmts);
  return { filename: cleanName, contentType, sizeBytes: Number(sizeBytes) || 0, updatedAt: now };
}

export async function getAttachmentWithContent(db) {
  const meta = await getAttachmentMeta(db);
  if (!meta) return null;
  const chunks = await db
    .prepare('SELECT data FROM attachment_chunks ORDER BY chunk_index ASC')
    .all();
  const content = (chunks.results || []).map((r) => r.data).join('');
  if (!content) return null;
  return {
    filename: meta.filename,
    contentType: meta.contentType,
    sizeBytes: meta.sizeBytes,
    content,
    encoding: 'base64'
  };
}

export async function deleteAttachment(db) {
  await db.batch([
    db.prepare('DELETE FROM attachment_chunks'),
    db.prepare('DELETE FROM attachments')
  ]);
}
