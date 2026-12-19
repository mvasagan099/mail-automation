CREATE TABLE IF NOT EXISTS attachments (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  filename TEXT NOT NULL,
  content_type TEXT NOT NULL DEFAULT 'application/pdf',
  size_bytes INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS attachment_chunks (
  chunk_index INTEGER PRIMARY KEY,
  data TEXT NOT NULL
);
