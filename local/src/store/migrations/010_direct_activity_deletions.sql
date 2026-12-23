CREATE TABLE direct_activity_deletions (
  original_seq INTEGER PRIMARY KEY,
  grant_key TEXT NOT NULL
);
CREATE INDEX direct_activity_deletions_grant ON direct_activity_deletions(grant_key);

-- Preserve the grant binding before the event's foreign-key cascade removes it.
CREATE TRIGGER capture_direct_activity_delete BEFORE DELETE ON events BEGIN
  INSERT OR IGNORE INTO direct_activity_deletions(original_seq,grant_key)
    SELECT journal_seq,grant_key FROM direct_activity WHERE event_id=OLD.id;
END;
