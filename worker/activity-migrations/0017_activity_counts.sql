CREATE TABLE activity_count_events (
  account_id TEXT NOT NULL,
  generation INTEGER NOT NULL,
  device_id TEXT NOT NULL,
  source_domain TEXT NOT NULL,
  event_key TEXT NOT NULL,
  revision INTEGER NOT NULL,
  batch_id TEXT NOT NULL,
  kind TEXT CHECK (kind IN ('search', 'load')),
  session_ref TEXT,
  full_event_id TEXT,
  timestamp_ms INTEGER,
  partial_count INTEGER NOT NULL,
  deleted INTEGER NOT NULL CHECK (deleted IN (0, 1)),
  PRIMARY KEY (account_id, generation, device_id, source_domain, event_key)
);

CREATE INDEX activity_count_events_by_batch ON activity_count_events
  (account_id, generation, device_id, source_domain, batch_id);

CREATE INDEX activity_count_deleted_full_sessions ON activity_count_events
  (account_id, generation, device_id, source_domain, session_ref, timestamp_ms)
  WHERE partial_count=0 AND deleted=1 AND full_event_id IS NOT NULL AND timestamp_ms IS NOT NULL;

CREATE INDEX activity_count_events_by_window ON activity_count_events
  (account_id,generation,device_id,source_domain,partial_count,timestamp_ms);
