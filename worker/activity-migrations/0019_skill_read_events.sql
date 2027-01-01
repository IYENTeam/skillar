-- AGPL-3.0-only. IYEN-429: 읽기 이벤트마다 journal revision을 담는 새 색인. 기존 색인 표는 그대로 둔다.
-- 평문 범위는 기존 session_skill_reads(세션·스킬·digest·시각)에 이벤트 ID와 에이전트(runtime)를 더한 것이다.
-- bucket: 이 행을 쓴 원본 단위(배치·스냅샷 페이지)의 가장 높은 revision. 보존 경계는 단위 중간에 오지 않는다.
CREATE TABLE skill_read_events (
  account_id TEXT NOT NULL, generation INTEGER NOT NULL, device_id TEXT NOT NULL,
  source_domain TEXT NOT NULL, event_id TEXT NOT NULL, session_id TEXT NOT NULL, skill_id TEXT NOT NULL,
  digest TEXT NOT NULL DEFAULT '', digest_source TEXT, agent TEXT NOT NULL DEFAULT '',
  revision INTEGER NOT NULL, timestamp_ms INTEGER NOT NULL,
  bucket INTEGER NOT NULL,
  PRIMARY KEY (account_id, generation, device_id, source_domain, event_id)
);
CREATE INDEX skill_read_events_key ON skill_read_events(
  account_id,generation,device_id,source_domain,session_id,skill_id,digest,agent,bucket,timestamp_ms);
-- 화면이 읽는 표. 같은 원본 단위·날짜의 읽기를 한 행으로 모은다. 중복 제거와 개별 삭제는 위 이벤트 표가 맡고,
-- 아래 트리거가 같은 트랜잭션에서 이 표를 맞춘다. D1이 트리거 안의 CASE … END를 잘못 끊어 iif를 쓴다.
CREATE TABLE skill_read_rollup (
  account_id TEXT NOT NULL, generation INTEGER NOT NULL, device_id TEXT NOT NULL,
  source_domain TEXT NOT NULL, session_id TEXT NOT NULL, skill_id TEXT NOT NULL,
  digest TEXT NOT NULL, agent TEXT NOT NULL, day TEXT NOT NULL, bucket INTEGER NOT NULL,
  reads INTEGER NOT NULL, first_read_ms INTEGER NOT NULL,
  PRIMARY KEY (account_id,generation,device_id,source_domain,session_id,skill_id,digest,agent,day,bucket)
);
CREATE INDEX skill_read_rollup_skill ON skill_read_rollup(
  account_id, generation, device_id, source_domain, skill_id);
CREATE TRIGGER skill_read_rollup_insert AFTER INSERT ON skill_read_events BEGIN
  INSERT INTO skill_read_rollup (account_id,generation,device_id,source_domain,session_id,skill_id,digest,agent,day,bucket,reads,first_read_ms)
    VALUES (NEW.account_id,NEW.generation,NEW.device_id,NEW.source_domain,NEW.session_id,NEW.skill_id,NEW.digest,NEW.agent,date(NEW.timestamp_ms/1000+32400,'unixepoch'),NEW.bucket,1,NEW.timestamp_ms)
    ON CONFLICT(account_id,generation,device_id,source_domain,session_id,skill_id,digest,agent,day,bucket)
    DO UPDATE SET reads=reads+1, first_read_ms=MIN(first_read_ms,excluded.first_read_ms);
END;
CREATE TRIGGER skill_read_rollup_delete AFTER DELETE ON skill_read_events BEGIN
  UPDATE skill_read_rollup SET reads=reads-1,
    first_read_ms=iif(first_read_ms<>OLD.timestamp_ms, first_read_ms, COALESCE((
      SELECT MIN(e.timestamp_ms) FROM skill_read_events e WHERE e.account_id=OLD.account_id AND e.generation=OLD.generation AND e.device_id=OLD.device_id AND e.source_domain=OLD.source_domain AND e.session_id=OLD.session_id AND e.skill_id=OLD.skill_id AND e.digest=OLD.digest AND e.agent=OLD.agent AND e.bucket=OLD.bucket
        AND e.timestamp_ms>=((OLD.timestamp_ms+32400000)/86400000*86400000-32400000) AND e.timestamp_ms<((OLD.timestamp_ms+32400000)/86400000*86400000-32400000)+86400000), first_read_ms))
    WHERE account_id=OLD.account_id AND generation=OLD.generation AND device_id=OLD.device_id AND source_domain=OLD.source_domain AND session_id=OLD.session_id AND skill_id=OLD.skill_id AND digest=OLD.digest AND agent=OLD.agent AND day=date(OLD.timestamp_ms/1000+32400,'unixepoch') AND bucket=OLD.bucket;
  DELETE FROM skill_read_rollup WHERE account_id=OLD.account_id AND generation=OLD.generation AND device_id=OLD.device_id AND source_domain=OLD.source_domain AND session_id=OLD.session_id AND skill_id=OLD.skill_id AND digest=OLD.digest AND agent=OLD.agent AND day=date(OLD.timestamp_ms/1000+32400,'unixepoch') AND bucket=OLD.bucket AND reads<=0;
END;
CREATE TRIGGER skill_read_rollup_update AFTER UPDATE ON skill_read_events BEGIN
  UPDATE skill_read_rollup SET reads=reads-1,
    first_read_ms=iif(first_read_ms<>OLD.timestamp_ms, first_read_ms, COALESCE((
      SELECT MIN(e.timestamp_ms) FROM skill_read_events e WHERE e.account_id=OLD.account_id AND e.generation=OLD.generation AND e.device_id=OLD.device_id AND e.source_domain=OLD.source_domain AND e.session_id=OLD.session_id AND e.skill_id=OLD.skill_id AND e.digest=OLD.digest AND e.agent=OLD.agent AND e.bucket=OLD.bucket
        AND e.timestamp_ms>=((OLD.timestamp_ms+32400000)/86400000*86400000-32400000) AND e.timestamp_ms<((OLD.timestamp_ms+32400000)/86400000*86400000-32400000)+86400000), first_read_ms))
    WHERE account_id=OLD.account_id AND generation=OLD.generation AND device_id=OLD.device_id AND source_domain=OLD.source_domain AND session_id=OLD.session_id AND skill_id=OLD.skill_id AND digest=OLD.digest AND agent=OLD.agent AND day=date(OLD.timestamp_ms/1000+32400,'unixepoch') AND bucket=OLD.bucket;
  DELETE FROM skill_read_rollup WHERE account_id=OLD.account_id AND generation=OLD.generation AND device_id=OLD.device_id AND source_domain=OLD.source_domain AND session_id=OLD.session_id AND skill_id=OLD.skill_id AND digest=OLD.digest AND agent=OLD.agent AND day=date(OLD.timestamp_ms/1000+32400,'unixepoch') AND bucket=OLD.bucket AND reads<=0;
  INSERT INTO skill_read_rollup (account_id,generation,device_id,source_domain,session_id,skill_id,digest,agent,day,bucket,reads,first_read_ms)
    VALUES (NEW.account_id,NEW.generation,NEW.device_id,NEW.source_domain,NEW.session_id,NEW.skill_id,NEW.digest,NEW.agent,date(NEW.timestamp_ms/1000+32400,'unixepoch'),NEW.bucket,1,NEW.timestamp_ms)
    ON CONFLICT(account_id,generation,device_id,source_domain,session_id,skill_id,digest,agent,day,bucket)
    DO UPDATE SET reads=reads+1, first_read_ms=MIN(first_read_ms,excluded.first_read_ms);
END;
-- 출처별 채우기 상태. completed_at이 있는 출처만 새 색인으로 읽는다.
CREATE TABLE skill_read_sources (
  account_id TEXT NOT NULL, generation INTEGER NOT NULL, device_id TEXT NOT NULL,
  source_domain TEXT NOT NULL, completed_at INTEGER, attempts INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (account_id, generation, device_id, source_domain)
);
CREATE INDEX skill_read_sources_pending ON skill_read_sources(attempts) WHERE completed_at IS NULL;
CREATE TABLE skill_read_units (
  account_id TEXT NOT NULL, generation INTEGER NOT NULL, device_id TEXT NOT NULL,
  source_domain TEXT NOT NULL, unit TEXT NOT NULL,
  PRIMARY KEY (account_id, generation, device_id, source_domain, unit)
);
INSERT INTO skill_read_sources (account_id,generation,device_id,source_domain)
  SELECT DISTINCT account_id,generation,device_id,source_domain FROM content_uploads;
