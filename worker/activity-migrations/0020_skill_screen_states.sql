-- AGPL-3.0-only. 스킬 화면 계산에 필요한 최소 행을 접어 둔 자료의 위치와 상태. 행 내용은 암호화된 R2 객체에만 있다.
-- sequence: 이 배치까지 접었다. 보고서는 그 뒤 배치만 읽는다.
-- dropped_through: 보존 기간이 지나 뺀 마지막 배치. -1이면 첫 스냅샷까지 들어 있다.
CREATE TABLE skill_screen_states (
  account_id TEXT NOT NULL, generation INTEGER NOT NULL, device_id TEXT NOT NULL,
  source_domain TEXT NOT NULL, state_id TEXT, version TEXT, snapshot_id TEXT,
  ready INTEGER NOT NULL DEFAULT 0, parts INTEGER NOT NULL DEFAULT 0,
  sequence INTEGER NOT NULL DEFAULT 0, dropped_through INTEGER NOT NULL DEFAULT -1,
  snapshots INTEGER NOT NULL DEFAULT 0, expires_at INTEGER NOT NULL DEFAULT 0,
  purged_through INTEGER NOT NULL DEFAULT 0,
  snapshot_purges INTEGER NOT NULL DEFAULT 0, snapshot_purges_seen INTEGER NOT NULL DEFAULT 0,
  due INTEGER NOT NULL DEFAULT 1, checked_at INTEGER NOT NULL DEFAULT 0,
  retry_at INTEGER NOT NULL DEFAULT 0, failures INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (account_id,generation,device_id,source_domain)
);
CREATE TABLE skill_screen_objects (
  account_id TEXT NOT NULL, generation INTEGER NOT NULL, device_id TEXT NOT NULL,
  source_domain TEXT NOT NULL, state_id TEXT NOT NULL, part INTEGER NOT NULL,
  object_key TEXT NOT NULL UNIQUE, key_version INTEGER NOT NULL,
  created_at INTEGER NOT NULL, retired_at INTEGER,
  PRIMARY KEY (account_id,generation,device_id,source_domain,state_id,part)
);
CREATE INDEX skill_screen_objects_sweep ON skill_screen_objects(retired_at,created_at);
CREATE TRIGGER skill_screen_state_insert_fence BEFORE INSERT ON skill_screen_states BEGIN
  SELECT RAISE(ABORT,'tenant_fenced') WHERE NOT EXISTS (SELECT 1 FROM tenant_fences
    WHERE account_id=NEW.account_id AND generation=NEW.generation AND state='active');
END;
CREATE TRIGGER skill_screen_state_update_fence BEFORE UPDATE OF state_id ON skill_screen_states
WHEN NEW.state_id IS NOT NULL BEGIN
  SELECT RAISE(ABORT,'tenant_fenced') WHERE NOT EXISTS (SELECT 1 FROM tenant_fences
    WHERE account_id=NEW.account_id AND generation=NEW.generation AND state='active');
END;
CREATE TRIGGER skill_screen_object_insert_fence BEFORE INSERT ON skill_screen_objects BEGIN
  SELECT RAISE(ABORT,'tenant_fenced') WHERE NOT EXISTS (SELECT 1 FROM tenant_fences
    WHERE account_id=NEW.account_id AND generation=NEW.generation AND state='active');
END;
-- 접어 둔 원본이 지워지면 같은 트랜잭션에서 알린다. 보고서가 지워진 기록을 세지 않고, 예약 실행이 자료를 다시 쓴다.
CREATE TRIGGER skill_screen_source_purged AFTER UPDATE OF state ON content_uploads
WHEN NEW.state IN ('purging','purged') AND OLD.state NOT IN ('purging','purged') BEGIN
  UPDATE skill_screen_states SET due=1, purged_through=MAX(purged_through,(SELECT r.sequence FROM ingest_receipts r
      WHERE r.account_id=NEW.account_id AND r.generation=NEW.generation AND r.device_id=NEW.device_id
        AND r.source_domain=NEW.source_domain AND r.batch_id=NEW.batch_id))
    WHERE account_id=NEW.account_id AND generation=NEW.generation AND device_id=NEW.device_id AND source_domain=NEW.source_domain
      AND dropped_through<(SELECT r.sequence FROM ingest_receipts r
        WHERE r.account_id=NEW.account_id AND r.generation=NEW.generation AND r.device_id=NEW.device_id
          AND r.source_domain=NEW.source_domain AND r.batch_id=NEW.batch_id);
  UPDATE skill_screen_states SET due=1, snapshot_purges=snapshot_purges+1
    WHERE account_id=NEW.account_id AND generation=NEW.generation AND device_id=NEW.device_id AND source_domain=NEW.source_domain
      AND dropped_through=-1 AND EXISTS (SELECT 1 FROM migration_pages p
        WHERE p.account_id=NEW.account_id AND p.generation=NEW.generation AND p.device_id=NEW.device_id
          AND p.source_domain=NEW.source_domain AND p.batch_id=NEW.batch_id);
END;
