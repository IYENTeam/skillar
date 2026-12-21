-- Local-only provenance. Portable history imports never copy this table.
CREATE TABLE direct_activity (
  event_id TEXT PRIMARY KEY REFERENCES events(id) ON DELETE CASCADE,
  journal_seq INTEGER NOT NULL UNIQUE,
  grant_key TEXT NOT NULL
);
