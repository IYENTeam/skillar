// AGPL-3.0-only. 세션 읽기 API의 SQL 빌더(의존성 없음: 테스트가 노드에서 직접 불러 EXPLAIN을 확인한다).
export type SessionFilter = { skillIndexed?: boolean; activityWindow?: { fromMs: number; toMs: number }; activeFromMs?: number; activeToMs?: number; runtimes?: string[]; searchWithoutRead?: boolean; skillId?: string };
const WHERE_SCOPE = "account_id=? AND generation=? AND device_id=? AND source_domain=?";
const FULL_SESSION_TOMBSTONE = "partial_count=0 AND deleted=1 AND full_event_id IS NOT NULL AND timestamp_ms IS NOT NULL";
/** 보존 기간이 지난 기록(revision이 after 이하)을 뺀 session_activity. 뺄 것이 없으면(after=0) 요약 표를 그대로 읽는다.
 *  있을 때만 같은 이름의 CTE가 표를 가리며, 바인딩은 스코프 4개가 맨 앞에 온다. after는 서버가 계산한 정수다. */
const retainedActivity = (after: number) => `session_activity AS (SELECT account_id,generation,device_id,source_domain,session_id,
    MIN(timestamp_ms) AS first_event_ms, MAX(timestamp_ms) AS last_event_ms, COUNT(*) AS events,
    SUM(kind IS 'load') AS reads, SUM(kind IS 'search') AS searches,
    (SELECT s.started_ms FROM session_facts s WHERE s.account_id=e.account_id AND s.generation=e.generation
      AND s.device_id=e.device_id AND s.source_domain=e.source_domain AND s.entity_key=e.session_id) AS started_ms,
    -- 세션 행이 없는 세션의 실행 환경은 수집 때 요약 표에만 적는다.
    (SELECT a.runtime FROM main.session_activity a WHERE a.account_id=e.account_id AND a.generation=e.generation
      AND a.device_id=e.device_id AND a.source_domain=e.source_domain AND a.session_id=e.session_id) AS runtime
  FROM event_facts e WHERE ${WHERE_SCOPE}${newer(after)} AND session_id IS NOT NULL GROUP BY session_id)`;
const newer = (after: number, column = "revision") => after > 0 ? ` AND ${column}>${Math.trunc(after)}` : "";
const withRetained = (after: number) => after > 0 ? `WITH ${retainedActivity(after)} ` : "";
const noReadIndex = (f: SessionFilter, after: number) =>
  f.searchWithoutRead && after === 0 ? "INDEXED BY session_activity_search_no_read" : "";

export function filterSql(f: SessionFilter, after = 0) {
  const clauses: string[] = [];
  const args: (number | string)[] = [];
  if (f.activeFromMs !== undefined) { clauses.push("last_event_ms>=?"); args.push(f.activeFromMs); }
  if (f.activeToMs !== undefined) { clauses.push("last_event_ms<=?"); args.push(f.activeToMs); }
  if (f.runtimes !== undefined && f.runtimes.length > 0) {
    clauses.push(`runtime IN (${f.runtimes.map(() => "?").join(",")})`); args.push(...f.runtimes);
  }
  // 부분 인덱스(session_activity_search_no_read)와 같은 술어여야 플래너가 쓴다.
  if (f.searchWithoutRead === true) clauses.push("searches > 0 AND reads = 0");
  if (f.activityWindow !== undefined) {
    clauses.push(`EXISTS (SELECT 1 FROM event_facts e
      WHERE e.account_id=session_activity.account_id AND e.generation=session_activity.generation
      AND e.device_id=session_activity.device_id AND e.source_domain=session_activity.source_domain
      AND e.session_id=session_activity.session_id AND e.timestamp_ms BETWEEN ? AND ?${newer(after, "e.revision")}
      ${f.searchWithoutRead === true ? "AND e.kind='search'" : ""})`);
    args.push(f.activityWindow.fromMs, f.activityWindow.toMs);
  }
  // 스킬 필터: 세션이 이 스킬(skill:// 와 skillar:// 두 저장 URI 형태)을 읽은 적이 있는가. 수집 표와 백필 표 어느 쪽이든 된다.
  // 두 표의 기본키 앞부분(스코프+session_id)으로 찾고 skill_id 접두 범위로 거른다.
  if (f.skillId !== undefined) {
    const reads = (table: string) => `EXISTS (SELECT 1 FROM ${table} r WHERE r.account_id=session_activity.account_id
      AND r.generation=session_activity.generation AND r.device_id=session_activity.device_id
      AND r.source_domain=session_activity.source_domain AND r.session_id=session_activity.session_id
      AND ((r.skill_id>=? AND r.skill_id<?) OR (r.skill_id>=? AND r.skill_id<?)))`;
    clauses.push(f.skillIndexed === true ? reads(`(SELECT * FROM skill_read_rollup WHERE bucket>${Math.trunc(after)})`) :
      `(${reads("session_skill_reads")} OR ${reads("session_skill_reads_backfill")})`);
    for (let i = 0; i < (f.skillIndexed === true ? 1 : 2); i++) {
      args.push(`skill://private/${f.skillId}/`, `skill://private/${f.skillId}0`, `skillar://private/${f.skillId}/`, `skillar://private/${f.skillId}0`);
    }
  }
  return { sql: clauses.length === 0 ? "" : ` AND ${clauses.join(" AND ")}`, args };
}
// A retained full-mode deletion can keep an empty session visible. Suppress
// it if a live summary exists, even when that live summary fails a filter.
function deletedSessions(f: SessionFilter = {}, after = 0) {
  if (f.searchWithoutRead || f.skillId !== undefined) return undefined;
  const clauses: string[] = [];
  const args: (number | string)[] = [];
  const window = f.activityWindow;
  if (window !== undefined) { clauses.push("d.in_window=1"); args.push(window.fromMs, window.toMs); }
  const windowArgCount = args.length;
  if (f.activeFromMs !== undefined) { clauses.push("d.last_event_ms>=?"); args.push(f.activeFromMs); }
  if (f.activeToMs !== undefined) { clauses.push("d.last_event_ms<=?"); args.push(f.activeToMs); }
  if (f.runtimes?.length) {
    clauses.push(`s.runtime IN (${f.runtimes.map(() => "?").join(",")}) AND s.runtime<>'unknown'`);
    args.push(...f.runtimes);
  }
  return {
    sql: `FROM (SELECT d.account_id, d.generation, d.device_id, d.source_domain, d.session_ref,
        MIN(d.timestamp_ms) AS first_event_ms, MAX(d.timestamp_ms) AS last_event_ms
        ${window === undefined ? "" : ", MAX(d.timestamp_ms BETWEEN ? AND ?) AS in_window"}
      FROM activity_count_events d WHERE ${WHERE_SCOPE} AND ${FULL_SESSION_TOMBSTONE}${newer(after, "d.revision")}
        AND d.session_ref IS NOT NULL AND d.session_ref <> 'unattributed'
        AND NOT EXISTS (SELECT 1 FROM session_activity a WHERE a.account_id=d.account_id AND a.generation=d.generation
          AND a.device_id=d.device_id AND a.source_domain=d.source_domain AND a.session_id=d.session_ref)
      GROUP BY d.session_ref) d
    LEFT JOIN session_facts s ON s.account_id=d.account_id AND s.generation=d.generation
      AND s.device_id=d.device_id AND s.source_domain=d.source_domain AND s.entity_key=d.session_ref
    ${clauses.length ? `WHERE ${clauses.join(" AND ")}` : ""}`,
    args, windowArgCount, hasFilters: clauses.length > 0,
  };
}

export function sessionListFilterArgs(scope: readonly (string | number)[], f: SessionFilter, cursor: readonly (string | number)[] = [], after = 0) {
  const live = [...(after > 0 ? scope : []), ...scope, ...filterSql(f).args, ...cursor];
  const deleted = deletedSessions(f);
  if (!deleted) return live;
  const { args, windowArgCount } = deleted;
  return [...live, ...args.slice(0, windowArgCount), ...scope, ...args.slice(windowArgCount), ...cursor];
}

export const sessionListSql = (f: SessionFilter, withCursor: boolean, after = 0) => {
  const deleted = deletedSessions(f, after);
  const live = `SELECT session_id AS sessionId, started_ms AS startedMs, first_event_ms AS firstEventMs,
      last_event_ms AS lastEventMs, events, reads, searches, runtime
    FROM session_activity ${noReadIndex(f, after)}
    WHERE ${WHERE_SCOPE}${filterSql(f, after).sql}`;
  const cursor = (ms: string, id: string) => `(${ms}<? OR (${ms}=? AND ${id}>?))`;
  const liveCursor = withCursor ? ` AND ${cursor("last_event_ms", "session_id")}` : "";
  const tail = "ORDER BY lastEventMs DESC, sessionId LIMIT ?";
  if (!deleted) return `${withRetained(after)}${live}${liveCursor} ${tail}`;
  return `${withRetained(after)}${live}${liveCursor} UNION ALL SELECT d.session_ref, s.started_ms, d.first_event_ms, d.last_event_ms,
    0, 0, 0, NULLIF(s.runtime,'unknown') ${deleted.sql}
    ${withCursor ? `${deleted.hasFilters ? "AND" : "WHERE"} ${cursor("d.last_event_ms", "d.session_ref")}` : ""}
    ${tail}`;
};
export const sessionCountSql = (f: SessionFilter, after = 0) => {
  const deleted = deletedSessions(f, after);
  const live = `SELECT COUNT(*) AS total FROM session_activity ${noReadIndex(f, after)}
    WHERE ${WHERE_SCOPE}${filterSql(f, after).sql}`;
  return withRetained(after) +
    (deleted ? `SELECT SUM(total) AS total FROM (${live} UNION ALL SELECT COUNT(*) ${deleted.sql})` : live);
};
export const filterOptionsSql = (after = 0) =>
  `${withRetained(after)}SELECT runtime, SUM(sessions) AS sessions FROM (
    SELECT runtime, COUNT(*) AS sessions FROM session_activity WHERE ${WHERE_SCOPE} GROUP BY runtime
    UNION ALL SELECT NULLIF(s.runtime,'unknown'), COUNT(*) ${deletedSessions({}, after)!.sql} GROUP BY NULLIF(s.runtime,'unknown')
  ) GROUP BY runtime ORDER BY runtime`;


export const metricsSql = (count: number, after = 0) =>
  `SELECT session_id AS sessionId, COUNT(*) AS events,
     SUM(kind='load') AS reads, SUM(kind='search') AS searches,
     MIN(timestamp_ms) AS firstEventMs, MAX(timestamp_ms) AS lastEventMs
   FROM event_facts
   WHERE account_id=? AND generation=? AND device_id=? AND source_domain=?
     AND session_id IN (${Array.from({ length: count }, () => "?").join(",")})${newer(after)}
   GROUP BY session_id`;
// Only previously observed full-mode sessions qualify for a zero row.
export const deletedSessionMetricsSql = (count: number, after = 0) =>
  `SELECT session_ref AS sessionId, 0 AS events, 0 AS reads, 0 AS searches,
     MIN(timestamp_ms) AS firstEventMs, MAX(timestamp_ms) AS lastEventMs
   FROM activity_count_events
   WHERE account_id=? AND generation=? AND device_id=? AND source_domain=?
     AND ${FULL_SESSION_TOMBSTONE}${newer(after)}
     AND session_ref IN (${Array.from({ length: count }, () => "?").join(",")})
   GROUP BY session_ref`;
export const eventsSql = (withCursor: boolean, after = 0) =>
  `SELECT entity_key AS entityKey, kind, timestamp_ms AS timestampMs FROM event_facts
   WHERE account_id=? AND generation=? AND device_id=? AND source_domain=? AND session_id=?${newer(after)}
     ${withCursor ? "AND (timestamp_ms>? OR (timestamp_ms=? AND entity_key>?))" : ""}
   ORDER BY timestamp_ms, entity_key LIMIT ?`;


/** D1은 질의당 바인딩 변수를 100개로 제한한다(https://developers.cloudflare.com/d1/platform/limits/).
 *  칩 질의는 스코프 4개 + 세션 id N개이므로 표마다 따로, N≤CHIP_ID_CHUNK씩 나눠 보낸다. */
export const D1_MAX_BOUND_PARAMETERS = 100;
export const CHIP_ID_CHUNK = 90;
/** 새 색인의 칩. 바인딩은 chipsSql과 같다. */
export const indexedChipsSql = (count: number, after: number) =>
  `SELECT session_id AS sessionId, skill_id AS skillId, digest, MIN(first_read_ms) AS firstReadMs, SUM(reads) AS reads
   FROM skill_read_rollup WHERE account_id=? AND generation=? AND device_id=? AND source_domain=?${after > 0 ? ` AND bucket>${Math.trunc(after)}` : ""}
     AND session_id IN (${Array.from({ length: count }, () => "?").join(",")}) GROUP BY session_id, skill_id, digest`;
export const chipTables = ["session_skill_reads", "session_skill_reads_backfill"] as const;
/** 목록 한 쪽의 스킬 칩(한 표, 세션 id ≤CHIP_ID_CHUNK). 수집 표와 백필 표는 호출 쪽에서 합친다
 *  (일별 집계 readSkillUsage와 같은 UNION ALL 의미: 두 표는 영수증으로 서로 다른 배치만 센다).
 *  digest ''는 모름이라 응답에서 null이다. */
export const chipsSql = (table: (typeof chipTables)[number], count: number) =>
  `SELECT session_id AS sessionId, skill_id AS skillId, digest, first_read_ms AS firstReadMs, reads
   FROM ${table} WHERE account_id=? AND generation=? AND device_id=? AND source_domain=?
     AND session_id IN (${Array.from({ length: count }, () => "?").join(",")})`;

/** Aggregate timestamped events, not lifetime counters; the lifetime read guard is shared with the list. */
export const overviewSql = (after = 0) => `WITH ${after > 0 ? `${retainedActivity(after)}, ` : ""}window_sessions AS (
  SELECT session_id, COUNT(CASE WHEN kind='search' THEN 1 END) AS searches,
    COUNT(CASE WHEN kind='load' THEN 1 END) AS reads
  FROM event_facts WHERE ${WHERE_SCOPE} AND timestamp_ms BETWEEN ? AND ?${newer(after)} AND session_id IS NOT NULL
  GROUP BY session_id
)
SELECT COUNT(*) AS sessions, COALESCE(SUM(w.searches),0) AS searches, COALESCE(SUM(w.reads),0) AS reads,
  COUNT(CASE WHEN w.searches>0 AND a.reads=0 THEN 1 END) AS searchWithoutRead
FROM window_sessions w JOIN session_activity a ON a.session_id=w.session_id
  AND a.account_id=? AND a.generation=? AND a.device_id=? AND a.source_domain=?`;

export const overviewTrendSql = (after = 0) => `SELECT CAST((timestamp_ms-?)/86400000 AS INTEGER) AS day,
  COUNT(CASE WHEN kind='search' THEN 1 END) AS searches,
  COUNT(CASE WHEN kind='load' THEN 1 END) AS reads
  FROM event_facts WHERE ${WHERE_SCOPE} AND timestamp_ms BETWEEN ? AND ?${newer(after)}
    AND session_id IS NOT NULL AND kind IN ('search', 'load')
  GROUP BY day ORDER BY day`;
