-- Initial Cloudflare D1 schema for Hostinger Mail Automation

CREATE TABLE IF NOT EXISTS settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  email TEXT NOT NULL DEFAULT '',
  mailbox_resource_id TEXT NOT NULL DEFAULT '',
  sender_name TEXT NOT NULL DEFAULT '',
  daily_cap INTEGER NOT NULL DEFAULT 40,
  min_delay_sec INTEGER NOT NULL DEFAULT 180,
  max_delay_sec INTEGER NOT NULL DEFAULT 480,
  send_window_enabled INTEGER NOT NULL DEFAULT 1,
  send_window_start_utc INTEGER NOT NULL DEFAULT 8,
  send_window_end_utc INTEGER NOT NULL DEFAULT 19,
  weekdays_only INTEGER NOT NULL DEFAULT 1,
  require_custom_line INTEGER NOT NULL DEFAULT 0,
  check_replies_enabled INTEGER NOT NULL DEFAULT 1,
  consecutive_bounces INTEGER NOT NULL DEFAULT 0,
  subject TEXT NOT NULL DEFAULT 'Quick note on {{company}}',
  body TEXT NOT NULL DEFAULT 'Hi {{firstName}},

{{customLine}}

We are building a focused solution in this space and raising our current round. Would you be open to a quick 15-minute intro next week?

Best,
{{senderName}}',
  campaign_status TEXT NOT NULL DEFAULT 'idle',
  next_send_at INTEGER,
  current_lead_email TEXT
);

INSERT OR IGNORE INTO settings (id) VALUES (1);

CREATE TABLE IF NOT EXISTS leads (
  id TEXT PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  first_name TEXT NOT NULL DEFAULT '',
  company TEXT NOT NULL DEFAULT '',
  custom_line TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending',
  error TEXT NOT NULL DEFAULT '',
  sent_at TEXT,
  replied_at TEXT,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_leads_status_created ON leads (status, created_at);

CREATE TABLE IF NOT EXISTS sent_timestamps (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  sent_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sent_timestamps_at ON sent_timestamps (sent_at);

CREATE TABLE IF NOT EXISTS logs (
  id TEXT PRIMARY KEY,
  time TEXT NOT NULL,
  level TEXT NOT NULL,
  message TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_logs_created ON logs (created_at DESC);
