ALTER TABLE discussion_documents ADD COLUMN github_sync_started INTEGER NOT NULL DEFAULT 0;
ALTER TABLE discussion_documents ADD COLUMN github_lock TEXT;
ALTER TABLE discussion_documents ADD COLUMN github_lock_until INTEGER;
