-- AGPL-3.0-only. IYEN-429: 읽기 이벤트마다 journal revision을 담는 새 색인. 기존 색인 표는 그대로 둔다.
-- 평문 범위는 기존 session_skill_reads(세션·스킬·digest·시각)에 이벤트 ID와 에이전트(runtime)를 더한 것이다.
CREATE TABLE skill_read_events (
  account_id TEXT NOT NULL, generation INTEGER NOT NULL, device_id TEXT NOT NULL,
  source_domain TEXT NOT NULL, event_id TEXT NOT NULL, session_id TEXT NOT NULL, skill_id TEXT NOT NULL,
  digest TEXT NOT NULL DEFAULT '', digest_source TEXT, agent TEXT NOT NULL DEFAULT '',
  revision INTEGER NOT NULL, timestamp_ms INTEGER NOT NULL,
  PRIMARY KEY (account_id, generation, device_id, source_domain, event_id)
);
CREATE INDEX skill_read_events_session ON skill_read_events(
  account_id, generation, device_id, source_domain, session_id);
CREATE INDEX skill_read_events_skill ON skill_read_events(
  account_id, generation, device_id, source_domain, skill_id);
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
