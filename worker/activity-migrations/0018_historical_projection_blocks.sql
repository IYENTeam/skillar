-- A device disconnect fences historical writes in the same D1 as the projection.
CREATE TABLE historical_projection_blocks (
  account_id TEXT NOT NULL,
  generation INTEGER NOT NULL,
  device_id TEXT NOT NULL,
  disconnect_requested_at INTEGER NOT NULL,
  disconnect_completed_at INTEGER,
  disconnect_attempts INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (account_id,generation,device_id)
);

CREATE INDEX historical_disconnect_pending ON historical_projection_blocks(disconnect_attempts, disconnect_requested_at)
  WHERE disconnect_completed_at IS NULL;

ALTER TABLE migration_runs ADD COLUMN overview_completion_seq INTEGER;
CREATE INDEX migration_overview_completion ON migration_runs(account_id,generation,overview_completion_seq);

-- Publish once, on the receipt that finishes the snapshot, in the same write transaction.
CREATE TRIGGER publish_historical_overview_completion AFTER INSERT ON session_index_batches
WHEN NEW.batch_id GLOB 'snapshot:*:*'
BEGIN
  UPDATE migration_runs SET overview_completion_seq = 1 + COALESCE((
    SELECT MAX(s.overview_completion_seq) FROM migration_runs s
    WHERE (s.account_id,s.generation)=(NEW.account_id,NEW.generation)
  ),0)
  WHERE (migration_runs.account_id,migration_runs.generation,migration_runs.device_id,migration_runs.source_domain) =
        (NEW.account_id,NEW.generation,NEW.device_id,NEW.source_domain)
    AND migration_runs.snapshot_id=substr(rtrim(NEW.batch_id,'0123456789'),10,length(rtrim(NEW.batch_id,'0123456789'))-10)
    AND migration_runs.state='complete' AND json_type(migration_runs.begin_json,'$.backfill')='object' AND migration_runs.overview_completion_seq IS NULL
    AND NOT EXISTS (SELECT 1 FROM migration_pages p
      WHERE (p.account_id,p.generation,p.device_id,p.source_domain,p.snapshot_id)=
            (migration_runs.account_id,migration_runs.generation,migration_runs.device_id,migration_runs.source_domain,migration_runs.snapshot_id)
        AND NOT EXISTS (SELECT 1 FROM session_index_batches i
          WHERE (i.account_id,i.generation,i.device_id,i.source_domain)=
                (p.account_id,p.generation,p.device_id,p.source_domain)
            AND i.batch_id='snapshot:'||p.snapshot_id||':'||p.page_index));
END;
