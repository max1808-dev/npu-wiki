CREATE TABLE IF NOT EXISTS discussion_documents (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  rename_hash TEXT NOT NULL,
  edit_key TEXT NOT NULL DEFAULT '',
  view_key TEXT NOT NULL DEFAULT '',
  content BLOB,
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
);
