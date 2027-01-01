// SPDX-License-Identifier: AGPL-3.0-only
// 스킬 탭 활동 필터용 평문 일별 집계 (v3 거친 집계: 리드 설계 결정, 2026-11-20 16:34 KST 판단 반영).
// 저장 행 = (account_id, generation, device_id, source_domain, KST 일자, skill_id, agent)
// + reads/exposures 횟수뿐. 세션 ID·초 단위 시각·이벤트 원장은 저장하지 않는다.
// 집계는 이벤트 단위: load 이벤트=reads+1, search 노출=exposures+1, 일자=이벤트 ts의 KST 일자,
// 에이전트=이벤트의 runtime('unknown'이면 빈 값). 세션 행에 의존하지 않으므로 배치를 넘나드는
// 세션의 이벤트도 누락 없이 센다. 멱등: 일반 수신 배치는 배치 영수증 1회 증분이고, 같은 저널
// 범위의 재전송(다른 batch_id)은 적용된 영수증 범위 검사로, 백필 커버 범위(snapshot_cut 이하)
// 재도착은 표식 검사로 건너뛴다. 재기준선·백필은 증분 가산 없이 출처 집계를 현재 데이터로
// 재계산해 교체한다. 툼스톤(개별 삭제)은 거친 행 감산이 불가해 출처 범위 집계를 회수한다.
import { groupComplete, snapshotMembers } from "./snapshot-group.ts";
import { z } from "zod";
import { consentSchema } from "../../../shared/activity-consent.ts";
import { contentKinds } from "../../../shared/activity-schema.ts";
import type { ContentRow } from "../../../shared/activity-content.ts";
import { reportScopeSchema } from "../../../shared/activity-query.ts";
import { migrationBeginSchema } from "../../../shared/activity-sync.ts";
import { parseJson } from "../../../shared/facts/base.ts";
import { parsePrivateSkillUri } from "../../../shared/private-skills.ts";
import { activeFence } from "./content-db.ts";
import { contentScope, requireContentConsent, requireContentReadConsent } from "./content-consent.ts";
import { commitGuard } from "./projections.ts";
import { expiredRevision } from "./session-retention.ts";
import { exportMigration } from "./migrations.ts";
import { ContentStorageError } from "./content-keys.ts";
import { readBatchContent } from "./content-service.ts";
import { ReportError } from "./report-types.ts";
import { ActivityLedgerError } from "./types.ts";
import type { IngestPrincipal, StreamIdentity } from "./types.ts";
import type { ContentEnv } from "./content-env.ts";

const sessionValuesSchema = z.looseObject({
  id: z.string(), client_name: z.string().nullable(),
});
const loadValuesSchema = z.looseObject({
  load_id: z.string(), manifest_digest: z.string().nullable().optional(),
});
const eventValuesSchema = z.looseObject({
  id: z.string(), kind: z.string(), ts: z.number(), runtime: z.string(),
  session_id: z.string(), load_id: z.string().nullable().optional(),
  skill_uri: z.string().nullable(), data_json: z.string(),
});

export const SKILL_USAGE_WINDOW_DAYS = 30;
/** D1 바인딩 하나에 JSON으로 싣는 사용 이벤트 수. */
export const USE_CHUNK = 500;
/** KST(UTC+9) 일자 문자열. */
export const kstDay = (ms: number): string =>
  new Date(ms + 9 * 3_600_000).toISOString().slice(0, 10);
/** 조회 창의 첫 KST 일자: 오늘(KST)을 포함한 최근 30개 일자. */
export const skillUsageWindowStart = (now: number, days: number = SKILL_USAGE_WINDOW_DAYS): string =>
  kstDay(now - (days - 1) * 86_400_000);

export type SkillUsageCount = {
  day: string; skillUri: string; agent: string; reads: number; exposures: number;
};
type PendingUse = { sessionId: string; ts: number; runtime: string;
  skillUri: string; kind: "read" | "exposure"; loadId?: string;
  /** 읽음 이벤트의 skill_uri에 든 버전(digest). 비공개 스킬 URI만 가진다. */
  uriDigest?: string;
  /** 이벤트 행의 키와 journal revision. 과거 집계와 수집 경로의 중복을 거를 때만 쓴다. */
  eventKey: string; revision: number };
/** 비공개 스킬 URI(skillar://private/<id>/<digest>/<path>)에 든 버전 digest. 다른 URI는 undefined. */
function uriDigest(uri: string): string | undefined {
  try { return parsePrivateSkillUri(uri).digest; } catch { return undefined; }
}
export type SkillUsageDeltas = {
  uses: PendingUse[];
  /** 같은 배치/스냅샷 안 세션 행의 client_name(메모리에서만 사용, 저장하지 않음). */
  sessionClients: Map<string, string>;
  /** 같은 배치/스냅샷 안 loads 행의 load_id → manifest_digest(메모리에서만 사용). */
  loadDigests: Map<string, string>;
  /** 집계에 필요한 필드가 없어 제외된 이벤트 수(관측용). */
  skipped: number;
};

/** 배치 행에서 사용 이벤트와 세션 client_name 참조를 뽑는다(아직 저장 형태 아님). 리드 결정
 *  (2026-11-20): 세션 상태가 아니라 이벤트 단위로 센다 — load=reads+1, search 후보=exposures+1,
 *  일자=이벤트 ts의 KST 일자, 에이전트=이벤트 runtime(아래 skillUsageCounts에서 보완). */
export function skillUsageDeltas(rows: readonly ContentRow[]): SkillUsageDeltas {
  const uses: PendingUse[] = [];
  const sessionClients = new Map<string, string>();
  const loadDigests = new Map<string, string>();
  let skipped = 0;
  for (const row of rows) {
    if (row.operation !== "upsert" || row.values === null) continue;
    if (row.table === "sessions") {
      const parsed = sessionValuesSchema.safeParse(row.values);
      if (parsed.success && parsed.data.client_name !== null) {
        sessionClients.set(parsed.data.id, parsed.data.client_name);
      }
      continue;
    }
    if (row.table === "loads") {
      const parsed = loadValuesSchema.safeParse(row.values);
      if (parsed.success && typeof parsed.data.manifest_digest === "string") {
        loadDigests.set(parsed.data.load_id, parsed.data.manifest_digest);
      }
      continue;
    }
    if (row.table !== "events") continue;
    // 계약 검증을 통과한 행이라도 집계에 필요한 필드가 없으면 건너뛴다(집계 실패가 수집을 막으면 안 된다).
    const parsed = eventValuesSchema.safeParse(row.values);
    if (!parsed.success) { skipped++; continue; }
    const value = parsed.data;
    const data = parseJson<Record<string, unknown>>(value.data_json, {});
    const source = { eventKey: row.key, revision: row.revision };
    if (value.kind === "load") {
      const uri = value.skill_uri ?? (typeof data.uri === "string" ? data.uri : undefined);
      if (uri !== undefined) uses.push({ ...source, sessionId: value.session_id, ts: value.ts,
        runtime: value.runtime, skillUri: uri, kind: "read",
        ...(typeof value.load_id === "string" ? { loadId: value.load_id } : {}),
        ...(uriDigest(uri) !== undefined ? { uriDigest: uriDigest(uri) } : {}) });
      else skipped++;
    } else if (value.kind === "search") {
      const candidates = Array.isArray(data.candidates) ? data.candidates : [];
      const seen = new Set<string>();
      for (const candidate of candidates) {
        const uri = typeof candidate === "object" && candidate !== null &&
          "uri" in candidate && typeof candidate.uri === "string" ? candidate.uri : undefined;
        if (uri !== undefined && !seen.has(uri)) {
          seen.add(uri);
          uses.push({ ...source, sessionId: value.session_id, ts: value.ts, runtime: value.runtime,
            skillUri: uri, kind: "exposure" });
        }
      }
    }
  }
  return { uses, sessionClients, loadDigests, skipped };
}

/** 델타를 (KST 일자, 스킬, 에이전트)별 횟수로 접는다. 리드 결정(v3.1): 에이전트는 이벤트
 *  runtime이 우선이고, 'unknown'이면 같은 배치/스냅샷에 기록된 세션 client_name을 쓴다.
 *  그마저 없는 경로(세션 행이 다른 배치에 있거나 client_name 미기록)는 알 수 없다 — 서버에
 *  조회 가능한 client_name 기록이 없으므로(session_facts는 runtime·시각만 보관) 빈 값을
 *  저장하고 표시는 '알 수 없음'. 제품명 추정 매핑은 하지 않는다. */
export function skillUsageAgent(use: PendingUse, sessionClients: ReadonlyMap<string, string>): string {
  const agent = use.runtime === "unknown" ? "" : use.runtime;
  return agent !== "" ? agent : sessionClients.get(use.sessionId) ?? "";
}

export function skillUsageCounts(deltas: SkillUsageDeltas): Map<string, SkillUsageCount> {
  const counts = new Map<string, SkillUsageCount>();
  for (const use of deltas.uses) {
    const agent = skillUsageAgent(use, deltas.sessionClients);
    const day = kstDay(use.ts);
    const key = `${day}\n${use.skillUri}\n${agent}`;
    const acc = counts.get(key) ?? { day, skillUri: use.skillUri, agent, reads: 0, exposures: 0 };
    if (use.kind === "read") acc.reads++; else acc.exposures++;
    counts.set(key, acc);
  }
  return counts;
}

export type SessionSkillRead = {
  sessionId: string; skillId: string; digest: string; digestSource: "event" | "session_load" | null;
  firstReadMs: number; reads: number;
};
/** 읽음 이벤트를 (세션, 스킬, digest)별 행으로 접는다. 새 평문은 "세션 ID ↔ 스킬 ID ↔ digest ↔ 처음
 *  읽은 시각"과 읽음 횟수뿐이다(검색 노출은 넣지 않는다: skill_daily_usage 담당). digest는 같은 문서
 *  (수집 배치 하나 또는 스냅샷 페이지 하나) 안의 실제 증거만 쓴다:
 *  (1) 읽음 이벤트의 skill_uri에 든 버전, (2) 이벤트 load_id가 가리키는 loads.manifest_digest
 *  (둘 다 digest_source='event'), (3) 같은 세션·같은 스킬에서 이 읽음보다 시각이 엄격히 앞선, 증거를
 *  가진 load 이벤트의 digest('session_load'). 증거가 없으면 알 수 없음(digest='', digest_source NULL).
 *  과거 읽음의 digest를 증거 없이 전파하지 않고, 미래 load나 다른 문서·DB 행에서 찾지 않는다(수집 순서,
 *  배치 경계, 재생 순서와 무관하게 같은 문서는 같은 결과). */
function resolveReads(deltas: SkillUsageDeltas) {
  const evidence = new Map<string, { digest: string; ts: number }[]>();
  const reads = deltas.uses.filter(use => use.kind === "read");
  const own = (use: PendingUse): string | undefined => {
    const digest = use.uriDigest ?? (use.loadId !== undefined ? deltas.loadDigests.get(use.loadId) : undefined);
    return digest !== undefined && digest !== "" ? digest : undefined;
  };
  for (const use of reads) {
    const digest = own(use);
    if (digest === undefined) continue;
    const pair = `${use.sessionId}\n${use.skillUri}`;
    const list = evidence.get(pair) ?? [];
    list.push({ digest, ts: use.ts });
    evidence.set(pair, list);
  }
  return reads.map(use => {
    const pair = `${use.sessionId}\n${use.skillUri}`;
    let digest = own(use);
    let source: SessionSkillRead["digestSource"] = digest !== undefined ? "event" : null;
    if (digest === undefined) {
      const prior = (evidence.get(pair) ?? []).filter(item => item.ts < use.ts)
        .sort((x, y) => y.ts - x.ts)[0];
      if (prior !== undefined) { digest = prior.digest; source = "session_load"; }
    }
    return { use, digest: digest ?? "", source };
  });
}
export function sessionSkillReadCounts(deltas: SkillUsageDeltas): Map<string, SessionSkillRead> {
  const rows = new Map<string, SessionSkillRead>();
  for (const { use, digest: resolved, source } of resolveReads(deltas)) {
    const key = `${use.sessionId}\n${use.skillUri}\n${resolved}`;
    const acc = rows.get(key) ?? { sessionId: use.sessionId, skillId: use.skillUri, digest: resolved,
      digestSource: source, firstReadMs: use.ts, reads: 0 };
    acc.firstReadMs = Math.min(acc.firstReadMs, use.ts);
    if (source === "event") acc.digestSource = "event";
    acc.reads++;
    rows.set(key, acc);
  }
  return rows;
}
/** 문서별 결과를 합친다(백필: 페이지·배치마다 따로 계산한 행을 같은 키로 더한다). */
export function mergeSessionSkillReads(
  into: Map<string, SessionSkillRead>, from: Map<string, SessionSkillRead>,
): void {
  for (const [key, row] of from) {
    const acc = into.get(key);
    if (acc === undefined) { into.set(key, { ...row }); continue; }
    acc.reads += row.reads;
    acc.firstReadMs = Math.min(acc.firstReadMs, row.firstReadMs);
    if (row.digestSource === "event") acc.digestSource = "event";
    else if (acc.digestSource === null) acc.digestSource = row.digestSource;
  }
}

/** 새 읽기 색인(읽기 이벤트마다 한 행). 이벤트 ID로 멱등이고 더 높은 revision만 덮는다. 삭제된 이벤트·세션은 넣지 않는다. */
export function skillReadIndexStatements(
  db: D1Database, stream: StreamIdentity, rows: readonly ContentRow[],
  guard: { sql: string; args: readonly (string | number)[] } = replayGuard(stream, "retained"),
): D1PreparedStatement[] {
  const identity = [stream.accountId, stream.generation, stream.deviceId, stream.sourceDomain];
  const deltas = skillUsageDeltas(rows);
  const bucket = rows.reduce((max, row) => Math.max(max, row.revision), 0);
  const values = resolveReads(deltas).flatMap(({ use, digest, source }) => {
    let id: unknown;
    try { id = (JSON.parse(use.eventKey) as unknown[])[0]; } catch { return []; }
    return typeof id !== "string" ? [] : [[id, use.sessionId, use.skillUri, digest, source,
      skillUsageAgent(use, deltas.sessionClients), use.revision, use.ts]];
  });
  const statements: D1PreparedStatement[] = [];
  const field = (index: number) => `json_extract(u.value,'$[${index}]')`;
  for (let offset = 0; offset < values.length; offset += USE_CHUNK) {
    statements.push(db.prepare(`INSERT INTO skill_read_events
      (account_id,generation,device_id,source_domain,event_id,session_id,skill_id,digest,digest_source,agent,revision,timestamp_ms,bucket)
      SELECT ?,?,?,?,${[0, 1, 2, 3, 4, 5, 6, 7].map(field).join(",")},? FROM json_each(?) u WHERE ${guard.sql}
        AND NOT EXISTS (SELECT 1 FROM entity_tombstones t WHERE t.account_id=? AND t.generation=? AND t.device_id=?
          AND t.source_domain=? AND t.revision>=${field(6)}
          AND (t.entity_type='event' AND t.entity_key=${field(0)} OR t.entity_type='session' AND t.entity_key=${field(1)}))
      ON CONFLICT(account_id,generation,device_id,source_domain,event_id)
      DO UPDATE SET session_id=excluded.session_id,skill_id=excluded.skill_id,digest=excluded.digest,
        digest_source=excluded.digest_source,agent=excluded.agent,revision=excluded.revision,timestamp_ms=excluded.timestamp_ms,bucket=excluded.bucket
      WHERE excluded.revision>skill_read_events.revision`)
      .bind(...identity, bucket, JSON.stringify(values.slice(offset, offset + USE_CHUNK)), ...guard.args, ...identity));
  }
  return statements;
}

const sessionIndexSessionSchema = z.looseObject({
  id: z.string(), runtime: z.string(), started_at: z.number(),
});
const sessionIndexEventSchema = z.looseObject({
  id: z.string(), session_id: z.string(), kind: z.string(), ts: z.number(), runtime: z.string().optional(),
});

/** 수집/백필에서 복호화한 콘텐츠 행으로 session_facts·event_facts를 채운다(현재 클라이언트는 메타데이터
 *  변이를 보내지 않아 이 표들이 비어 있다). 쓰는 값은 세션 id·runtime·시작 시각, 이벤트 id·session_id·
 *  kind·시각뿐이고 ended_ms·automated·status·토큰·source_key는 쓰지 않는다(승인 범위 밖이거나 미확정).
 *  리비전이 더 높을 때만 갱신하므로 재전송·재생에 멱등이다. commitId=null은 백필(커밋 없음). */
export function sessionIndexStatements(
  db: D1Database,
  stream: StreamIdentity & { readonly commitId: string | null; readonly batchId: string },
  rows: readonly ContentRow[],
  replay: "historical" | "retained" = "retained",
): D1PreparedStatement[] {
  const identity = [stream.accountId, stream.generation, stream.deviceId, stream.sourceDomain];
  const { sql: guard, args: guardArgs } = stream.commitId === null ? replayGuard(stream, replay) :
    { sql: commitGuard, args: [stream.commitId] };
  type Pending = { revision: number; sql: "upsert" | "delete"; values: (string | number)[] };
  const sessions = new Map<string, Pending>();
  const events = new Map<string, Pending>();
  const put = (map: Map<string, Pending>, key: string, next: Pending) => {
    const current = map.get(key);
    if (current === undefined || next.revision > current.revision) map.set(key, next);
  };
  for (const row of rows) {
    if (row.table !== "sessions" && row.table !== "events") continue;
    const map = row.table === "sessions" ? sessions : events;
    if (row.operation !== "upsert" || row.values === null) {
      let key: unknown;
      try { key = (JSON.parse(row.key) as unknown[])[0]; } catch { continue; }
      if (typeof key === "string") put(map, key, { revision: row.revision, sql: "delete", values: [] });
      continue;
    }
    if (row.table === "sessions") {
      const parsed = sessionIndexSessionSchema.safeParse(row.values);
      if (parsed.success) put(sessions, parsed.data.id, { revision: row.revision, sql: "upsert",
        values: [parsed.data.runtime, parsed.data.started_at] });
    } else {
      const parsed = sessionIndexEventSchema.safeParse(row.values);
      if (parsed.success) put(events, parsed.data.id, { revision: row.revision, sql: "upsert",
        values: [parsed.data.session_id, parsed.data.kind, parsed.data.ts, parsed.data.runtime ?? "unknown"] });
    }
  }
  const statements: D1PreparedStatement[] = [
    // 이 원본이 처음인 출처는 다시 채울 과거가 없으므로 완료로 시작한다. 이미 있는 행은 그대로 둔다.
    db.prepare(`INSERT OR IGNORE INTO skill_read_sources (account_id,generation,device_id,source_domain,completed_at)
      SELECT ?1,?2,?3,?4,CASE WHEN EXISTS (SELECT 1 FROM ingest_receipts
          WHERE account_id=?1 AND generation=?2 AND device_id=?3 AND source_domain=?4 AND batch_id<>?5)
        OR EXISTS (SELECT 1 FROM migration_runs
          WHERE account_id=?1 AND generation=?2 AND device_id=?3 AND source_domain=?4
            AND json_extract(begin_json,'$.counts.events')>0) THEN NULL ELSE ?6 END
      WHERE ${guard}`).bind(...identity, stream.batchId, Date.now(), ...guardArgs),
    ...skillReadIndexStatements(db, stream, rows, { sql: guard, args: guardArgs }),
  ];
  for (const [key, item] of sessions) {
    statements.push(item.sql === "delete" ?
      db.prepare(`DELETE FROM session_facts WHERE account_id=? AND generation=? AND device_id=?
        AND source_domain=? AND entity_key=? AND revision<=? AND ${guard}`)
        .bind(...identity, key, item.revision, ...guardArgs) :
      db.prepare(`INSERT INTO session_facts
        (account_id,generation,device_id,source_domain,entity_key,revision,facts_json,runtime,started_ms)
        SELECT ?,?,?,?,?,?,'{}',?,? WHERE ${guard}
        AND NOT EXISTS (SELECT 1 FROM entity_tombstones t WHERE t.account_id=? AND t.generation=? AND t.device_id=?
          AND t.source_domain=? AND t.entity_type='session' AND t.entity_key=? AND t.revision>=?)
        ON CONFLICT(account_id,generation,device_id,source_domain,entity_key)
        DO UPDATE SET revision=excluded.revision,runtime=excluded.runtime,started_ms=excluded.started_ms
        WHERE excluded.revision>session_facts.revision`)
        .bind(...identity, key, item.revision, ...item.values, ...guardArgs,
          ...identity, key, item.revision));
  }
  for (const [key, item] of events) {
    statements.push(item.sql === "delete" ?
      db.prepare(`DELETE FROM event_facts WHERE account_id=? AND generation=? AND device_id=?
        AND source_domain=? AND entity_key=? AND revision<=? AND ${guard}`)
        .bind(...identity, key, item.revision, ...guardArgs) :
      db.prepare(`INSERT INTO event_facts
        (account_id,generation,device_id,source_domain,entity_key,revision,facts_json,timestamp_ms,
          recording_orders_json,session_id,kind)
        SELECT ?,?,?,?,?,?,'{}',?,'{}',?,? WHERE ${guard}
        AND NOT EXISTS (SELECT 1 FROM entity_tombstones t WHERE t.account_id=? AND t.generation=? AND t.device_id=?
          AND t.source_domain=? AND t.entity_type='event' AND t.entity_key=? AND t.revision>=?)
        ON CONFLICT(account_id,generation,device_id,source_domain,entity_key)
        DO UPDATE SET revision=excluded.revision,timestamp_ms=excluded.timestamp_ms,
          session_id=excluded.session_id,kind=excluded.kind
        WHERE excluded.revision>event_facts.revision`)
        .bind(...identity, key, item.revision, item.values[2], item.values[0], item.values[1],
          ...guardArgs, ...identity, key, item.revision));
    const [sessionId, kind, , runtime] = item.values;
    if (item.sql === "upsert" && (kind === "search" || kind === "load") && runtime && runtime !== "unknown") {
      statements.push(db.prepare(`UPDATE session_activity SET runtime=?
        WHERE account_id=? AND generation=? AND device_id=? AND source_domain=? AND session_id=?
          AND runtime IS NULL AND ${guard}
          AND EXISTS (SELECT 1 FROM event_facts WHERE account_id=? AND generation=? AND device_id=?
            AND source_domain=? AND entity_key=? AND session_id=? AND revision=?)`)
        .bind(runtime, ...identity, sessionId, ...guardArgs, ...identity, key, sessionId, item.revision));
    }
  }
  return statements;
}

export function replayGuard(stream: StreamIdentity, replay: "historical" | "retained") {
  const fence = `EXISTS (SELECT 1 FROM tenant_fences
    WHERE account_id=? AND generation=? AND state='active')`;
  const args = [stream.accountId, stream.generation];
  return replay === "retained" ? { sql: fence, args } : {
    sql: `${fence} AND NOT EXISTS (SELECT 1 FROM historical_projection_blocks
      WHERE account_id=? AND generation=? AND device_id=?)`,
    args: [...args, ...args, stream.deviceId],
  };
}

/** 이미 수신된 보관 배치 하나를 세션 인덱스에 재생하는 원자적 커밋(백필 전용).
 *  사실 upsert(키 기반 revision-gated, 멱등) + 세션 읽음 증분 + session_index_batches 영수증.
 *  읽음 증분은 영수증이 없을 때만 더해지므로 같은 배치를 두 번 재생해도, 수집 경로가 이미 센 배치도
 *  이중 계산되지 않는다. 영수증은 마지막 문장이라 앞 문장이 실패하면 함께 롤백된다. */
export function sessionReplayStatements(
  db: D1Database,
  stream: StreamIdentity & { readonly batchId: string },
  rows: readonly ContentRow[],
  readsTable: "session_skill_reads" | "session_skill_reads_backfill",
  replay: "historical" | "retained" = "retained",
): D1PreparedStatement[] {
  const { sql: replayFence, args: guardArgs } = replayGuard(stream, replay);
  const identity = [stream.accountId, stream.generation, stream.deviceId, stream.sourceDomain];
  const statements: D1PreparedStatement[] = [];
  for (const acc of sessionSkillReadCounts(skillUsageDeltas(rows)).values()) {
    statements.push(db.prepare(`INSERT INTO ${readsTable}
      (account_id,generation,device_id,source_domain,session_id,skill_id,digest,first_read_ms,reads,digest_source)
      SELECT ?,?,?,?,?,?,?,?,?,? WHERE ${replayFence} AND NOT EXISTS (SELECT 1 FROM session_index_batches i
        WHERE i.account_id=? AND i.batch_id=?)
      ON CONFLICT(account_id,generation,device_id,source_domain,session_id,skill_id,digest)
      DO UPDATE SET reads=reads+excluded.reads,
        first_read_ms=MIN(first_read_ms,excluded.first_read_ms),
        digest_source=CASE WHEN digest_source='event' OR excluded.digest_source='event' THEN 'event'
          ELSE COALESCE(digest_source,excluded.digest_source) END`)
      .bind(...identity, acc.sessionId, acc.skillId, acc.digest, acc.firstReadMs, acc.reads,
        acc.digestSource, ...guardArgs, stream.accountId, stream.batchId));
  }
  statements.push(...sessionIndexStatements(db, { ...stream, commitId: null }, rows, replay));
  statements.push(db.prepare(`INSERT OR IGNORE INTO session_index_batches
    (account_id,generation,device_id,source_domain,batch_id,applied_at) SELECT ?,?,?,?,?,? WHERE ${replayFence}`)
    .bind(...identity, stream.batchId, Date.now(), ...guardArgs));
  return statements;
}

/** 수집 커밋과 같은 트랜잭션(commitGuard)에서 증분 갱신. 멱등:
 *  (1) 같은 batch_id 재POST는 영수증 NOT EXISTS가, (2) 이미 적용된 저널 범위의 재전송(다른
 *  batch_id)은 다른 영수증의 journal_through 검사가, (3) 백필이 커버한 범위(snapshot_cut 이하)
 *  의 늦은 재도착은 표식 검사가 건너뛴다. 영수증 INSERT는 증분 뒤에 실행되어 같은 커밋의
 *  증분을 막지 않는다. */
export function skillUsageStatements(
  db: D1Database,
  stream: StreamIdentity & { readonly commitId: string; readonly batchId: string;
    readonly journalFrom: number; readonly journalThrough: number },
  rows: readonly ContentRow[],
): D1PreparedStatement[] {
  const identity = [stream.accountId, stream.generation, stream.deviceId, stream.sourceDomain];
  const deltas = skillUsageDeltas(rows);
  const statements: D1PreparedStatement[] = [];
  // skill_daily_usage와 같은 멱등 조건(배치 영수증, 저널 범위 재전송, 백필 커버)을 그대로 쓴다.
  const idempotent = `AND NOT EXISTS (SELECT 1 FROM skill_usage_batches b
          WHERE b.account_id=? AND b.batch_id=?)
        AND NOT EXISTS (SELECT 1 FROM ingest_receipts r
          WHERE r.account_id=? AND r.generation=? AND r.device_id=? AND r.source_domain=?
            AND r.batch_id!=? AND r.journal_from<? AND r.journal_through>?)
        AND NOT EXISTS (SELECT 1 FROM skill_usage_backfills bf
          WHERE bf.account_id=? AND bf.generation=? AND bf.device_id=? AND bf.source_domain=?
            AND bf.snapshot_cut>=?)`;
  for (const acc of sessionSkillReadCounts(skillUsageDeltas(rows)).values()) {
    statements.push(db.prepare(`INSERT INTO session_skill_reads
      (account_id,generation,device_id,source_domain,session_id,skill_id,digest,first_read_ms,reads,digest_source)
      SELECT ?,?,?,?,?,?,?,?,?,? WHERE ${commitGuard} ${idempotent.replace('skill_usage_batches','session_index_batches')}
      ON CONFLICT(account_id,generation,device_id,source_domain,session_id,skill_id,digest)
      DO UPDATE SET reads=reads+excluded.reads,
        first_read_ms=MIN(first_read_ms,excluded.first_read_ms),
        digest_source=CASE WHEN digest_source='event' OR excluded.digest_source='event' THEN 'event'
          ELSE COALESCE(digest_source,excluded.digest_source) END`)
      .bind(...identity, acc.sessionId, acc.skillId, acc.digest, acc.firstReadMs, acc.reads,
        acc.digestSource, stream.commitId, stream.accountId, stream.batchId,
        ...identity, stream.batchId, stream.journalThrough, stream.journalFrom,
        ...identity, stream.journalThrough));
  }
  statements.push(...sessionIndexStatements(db, stream, rows));
  statements.push(db.prepare(`INSERT OR IGNORE INTO session_index_batches
    (account_id,generation,device_id,source_domain,batch_id,applied_at)
    SELECT ?,?,?,?,?,? WHERE ${commitGuard}`)
    .bind(...identity, stream.batchId, Date.now(), stream.commitId));
  // 과거 스냅샷 집계가 이미 센 이벤트(그 cut 이하, 승인 범위 안)는 늦게 수집돼도 다시 세지 않는다.
  const uses = deltas.uses.map(use => [kstDay(use.ts), use.skillUri, skillUsageAgent(use, deltas.sessionClients),
    use.kind === "read" ? 1 : 0, use.kind === "read" ? 0 : 1, use.revision, use.ts]);
  for (let offset = 0; offset < uses.length; offset += USE_CHUNK) {
    statements.push(db.prepare(`INSERT INTO skill_daily_usage
      (account_id,generation,device_id,source_domain,day,skill_id,agent,reads,exposures)
      SELECT ?,?,?,?,json_extract(u.value,'$[0]'),json_extract(u.value,'$[1]'),json_extract(u.value,'$[2]'),
        SUM(json_extract(u.value,'$[3]')),SUM(json_extract(u.value,'$[4]'))
      FROM json_each(?) u WHERE ${commitGuard} ${idempotent}
        AND NOT EXISTS (SELECT 1 FROM migration_runs r
          JOIN migration_pages p USING(account_id,generation,device_id,source_domain,snapshot_id)
          JOIN skill_usage_batches h ON h.account_id=p.account_id AND h.batch_id=p.batch_id
          WHERE r.account_id=? AND r.generation=? AND r.device_id=? AND r.source_domain=?
            AND ${snapshotCovers("r", "json_extract(u.value,'$[5]')", "json_extract(u.value,'$[6]')")})
      GROUP BY 5,6,7
      ON CONFLICT(account_id,generation,device_id,source_domain,day,skill_id,agent)
      DO UPDATE SET reads=reads+excluded.reads, exposures=exposures+excluded.exposures`)
      .bind(...identity, JSON.stringify(uses.slice(offset, offset + USE_CHUNK)),
        stream.commitId, stream.accountId, stream.batchId,
        ...identity, stream.batchId, stream.journalThrough, stream.journalFrom,
        ...identity, stream.journalThrough, ...identity));
  }
  statements.push(db.prepare(`INSERT OR IGNORE INTO skill_usage_batches
    (account_id,generation,device_id,source_domain,batch_id,applied_at)
    SELECT ?,?,?,?,?,? WHERE ${commitGuard}`)
    .bind(...identity, stream.batchId, Date.now(), stream.commitId));
  return statements;
}

/** 툼스톤(개별 세션/이벤트 삭제) 커밋과 같은 트랜잭션에서 집계를 회수한다. 거친 행은 개별
 *  삭제분을 감산할 수 없으므로 출처 범위 행을 전부 지우고 완료 표식도 지워 coverage를
 *  honest(pending_backfill/empty)로 되돌린다(재백필로 복구 가능). */
export function skillUsageTombstoneStatements(
  db: D1Database,
  stream: StreamIdentity & { readonly commitId: string },
): D1PreparedStatement[] {
  const identity = [stream.accountId, stream.generation, stream.deviceId, stream.sourceDomain];
  return [
    db.prepare(`DELETE FROM skill_daily_usage
      WHERE account_id=? AND generation=? AND device_id=? AND source_domain=? AND ${commitGuard}`)
      .bind(...identity, stream.commitId),
    db.prepare(`DELETE FROM skill_daily_usage_backfill
      WHERE account_id=? AND generation=? AND device_id=? AND source_domain=? AND ${commitGuard}`)
      .bind(...identity, stream.commitId),
    db.prepare(`DELETE FROM skill_usage_backfills
      WHERE account_id=? AND generation=? AND device_id=? AND source_domain=? AND ${commitGuard}`)
      .bind(...identity, stream.commitId),
    db.prepare(`DELETE FROM session_skill_reads
      WHERE account_id=? AND generation=? AND device_id=? AND source_domain=? AND ${commitGuard}`)
      .bind(...identity, stream.commitId),
    db.prepare(`DELETE FROM session_skill_reads_backfill
      WHERE account_id=? AND generation=? AND device_id=? AND source_domain=? AND ${commitGuard}`)
      .bind(...identity, stream.commitId),
    db.prepare(`DELETE FROM session_index_batches
      WHERE account_id=? AND generation=? AND device_id=? AND source_domain=? AND ${commitGuard}`)
      .bind(...identity, stream.commitId),
    db.prepare(`DELETE FROM skill_read_events
      WHERE account_id=? AND generation=? AND device_id=? AND source_domain=? AND ${commitGuard}
        AND EXISTS (SELECT 1 FROM entity_tombstones t WHERE t.account_id=skill_read_events.account_id
          AND t.generation=skill_read_events.generation AND t.device_id=skill_read_events.device_id
          AND t.source_domain=skill_read_events.source_domain AND t.revision>=skill_read_events.revision
          AND (t.entity_type='event' AND t.entity_key=skill_read_events.event_id
            OR t.entity_type='session' AND t.entity_key=skill_read_events.session_id))`)
      .bind(...identity, stream.commitId),
  ];
}

/** 페이지의 원본 조각이 모두 남아 있는지(만료·삭제된 페이지는 다시 셀 수 없다). */
export const pageReadable = (p: string) => `NOT EXISTS (SELECT 1 FROM json_each(${p}.page_json,'$.chunks') part
  WHERE NOT EXISTS (SELECT 1 FROM content_uploads u
    WHERE (u.account_id,u.generation,u.device_id,u.source_domain,u.batch_id)=
          (${p}.account_id,${p}.generation,${p}.device_id,${p}.source_domain,${p}.batch_id)
      AND u.chunk_index=json_extract(part.value,'$.index') AND u.state IN ('stored','committed')))`;

/** 이벤트가 있는 과거 스냅샷 페이지 가운데 일별 집계에 아직 반영되지 않은 것. 페이지 영수증은
 *  skill_usage_batches에 페이지 배치 ID로 남긴다. 관리용 백필이 이미 대신한 cut은 뺀다. */
export const uncountedPage = (r: string, p: string) => `${r}.state='complete' AND ${groupComplete(r)}
  AND json_type(${r}.begin_json,'$.backfill')='object' AND json_extract(${r}.begin_json,'$.counts.events')>0
  AND NOT EXISTS (SELECT 1 FROM skill_usage_batches h
    WHERE h.account_id=${p}.account_id AND h.batch_id=${p}.batch_id)
  AND NOT EXISTS (SELECT 1 FROM skill_usage_backfills bf
    WHERE (bf.account_id,bf.generation,bf.device_id,bf.source_domain)=
          (${r}.account_id,${r}.generation,${r}.device_id,${r}.source_domain) AND bf.snapshot_cut>=${r}.cut)`;

/** 과거 스냅샷 r이 이 revision·시각의 이벤트를 담았는지. */
export const snapshotCovers = (r: string, revision: string, ts: string) => `${r}.state='complete' AND ${groupComplete(r)}
  AND json_type(${r}.begin_json,'$.backfill')='object' AND ${r}.cut>=${revision}
  AND ${ts}>=json_extract(${r}.begin_json,'$.range.fromMs') AND ${ts}<json_extract(${r}.begin_json,'$.range.toMs')`;

/** 과거 집계가 출처의 삭제를 반영해 다시 쓴 표식(session_index_batches의 batch_id). */
export const historyMarker = (identity: readonly (string | number)[]) =>
  `skill-usage-history:${identity.slice(1).join(":")}`;

/** ready: 보존 원본을 다 읽어 새 색인을 채운 출처. pending: 채우기를 기다리거나 실패해 스킬 수가 다를 수 있는 출처. */
export async function skillReadIndexState(db: D1Database, identity: readonly (string | number)[]) {
  const row = await db.prepare(`SELECT completed_at FROM skill_read_sources WHERE account_id=? AND generation=?
    AND device_id=? AND source_domain=?`).bind(...identity).first<{ completed_at: number | null }>();
  return { ready: row !== null && row.completed_at !== null, pending: row !== null && row.completed_at === null };
}

export const skillUsageReadSchema = reportScopeSchema.extend({
  days: z.union([z.literal(7), z.literal(30), z.literal(90)]).optional(),
}).readonly();

const aggregateRowSchema = z.object({
  skillUri: z.string(), agent: z.string().nullable(),
  reads: z.number().int(), exposures: z.number().int(),
});

/** 최근 30개 KST 일자 창을 SQL 한 번에. 창 경계는 서버가 KST 일자로 계산한다(기존 롤링
 *  [now−30일, now)에서 KST 일별 경계로 바뀐 조회 의미는 문서에 명시). */
export async function readSkillUsage(env: ContentEnv, principal: IngestPrincipal, input: unknown) {
  if (!principal.scopes.includes("activity:read")) throw new ActivityLedgerError("forbidden");
  const request = skillUsageReadSchema.parse(input);
  await activeFence(env.ACTIVITY, principal);
  await requireContentReadConsent(env.ACCOUNTS, principal, contentScope(request, contentKinds));
  const identity = [principal.accountId, request.generation, request.deviceId, request.sourceDomain];
  const startDay = skillUsageWindowStart(Date.now(), request.days);
  const expiredAfter = await expiredRevision(env, principal, request);
  const { ready: indexed, pending } = await skillReadIndexState(env.ACTIVITY, identity);
  let rows = z.array(aggregateRowSchema).parse((await env.ACTIVITY.prepare(
    `SELECT skill_id AS skillUri, NULLIF(agent,'') AS agent,
      SUM(reads) AS reads, SUM(exposures) AS exposures
    FROM (
      SELECT skill_id, agent, reads, exposures FROM skill_daily_usage
      WHERE account_id=? AND generation=? AND device_id=? AND source_domain=? AND day>=?
      UNION ALL
      SELECT skill_id, agent, reads, exposures FROM skill_daily_usage_backfill
      WHERE account_id=? AND generation=? AND device_id=? AND source_domain=? AND day>=?
    ) GROUP BY skill_id, agent ORDER BY skillUri, agent`,
  ).bind(...identity, startDay, ...identity, startDay).all()).results);
  if (indexed) {
    // 채운 출처의 읽음 수는 남은 이벤트로 센다(업로드 만료 기준). 검색 노출 수는 기존 집계 그대로다.
    const kept = z.array(aggregateRowSchema).parse((await env.ACTIVITY.prepare(
      `SELECT skill_id AS skillUri, NULLIF(agent,'') AS agent, SUM(reads) AS reads, 0 AS exposures FROM skill_read_rollup
      WHERE account_id=? AND generation=? AND device_id=? AND source_domain=? AND bucket>? AND day>=?
      GROUP BY skill_id, agent`)
      .bind(...identity, expiredAfter, startDay).all()).results);
    const merged = new Map(rows.map(row => [`${row.skillUri}\n${row.agent ?? ""}`, { ...row, reads: 0 }]));
    for (const row of kept) {
      const key = `${row.skillUri}\n${row.agent ?? ""}`;
      merged.set(key, { ...row, exposures: merged.get(key)?.exposures ?? 0 });
    }
    rows = [...merged.values()].filter(row => row.reads > 0 || row.exposures > 0);
  }
  const notice = pending ? { skillsPending: true as const } : {};
  // An empty baseline or a fully counted historical snapshot cannot hide unprojected history.
  // Require an incremental receipt for every content manifest before trusting its totals.
  const coverage = await env.ACTIVITY.prepare(`
    WITH source(account_id,generation,device_id,source_domain) AS (VALUES (?,?,?,?)),
    uncounted AS (SELECT ${pageReadable("p")} AS readable FROM migration_runs r
      JOIN source USING(account_id,generation,device_id,source_domain)
      JOIN migration_pages p USING(account_id,generation,device_id,source_domain,snapshot_id)
      WHERE ${uncountedPage("r", "p")})
    SELECT
      EXISTS (SELECT 1 FROM skill_usage_backfills JOIN source USING(account_id,generation,device_id,source_domain)) AS backfilled,
      EXISTS (SELECT 1 FROM uncounted WHERE readable) AS pending,
      EXISTS (SELECT 1 FROM uncounted WHERE NOT readable) AS lost,
      EXISTS (SELECT 1 FROM entity_tombstones JOIN source USING(account_id,generation,device_id,source_domain)
        WHERE entity_type IN ('session','event')) AS deleted,
      EXISTS (SELECT 1 FROM migration_runs r JOIN source USING(account_id,generation,device_id,source_domain)
        WHERE state='complete' AND ${groupComplete("r")} AND (json_type(begin_json,'$.backfill')='object'
          OR purpose='initial' AND json_type(begin_json,'$.counts')='object'
            AND NOT EXISTS (SELECT 1 FROM json_each(begin_json,'$.counts') WHERE value <> 0)))
      AND (NOT EXISTS (SELECT 1 FROM entity_tombstones JOIN source USING(account_id,generation,device_id,source_domain)
          WHERE entity_type IN ('session','event'))
        OR EXISTS (SELECT 1 FROM session_index_batches i JOIN source
          ON i.account_id=source.account_id WHERE i.batch_id=?))
      AND NOT EXISTS (
        SELECT 1 FROM content_manifests m JOIN source USING(account_id,generation,device_id,source_domain)
        WHERE NOT EXISTS (SELECT 1 FROM skill_usage_batches b
          WHERE b.account_id=m.account_id AND b.generation=m.generation AND b.device_id=m.device_id
            AND b.source_domain=m.source_domain AND b.batch_id=m.batch_id)
      ) AS incremental`).bind(...identity, historyMarker(identity))
    .first<{ backfilled: number; pending: number; lost: number; deleted: number; incremental: number }>();
  const current = coverage?.backfilled === 1 ||
    coverage?.incremental === 1 && coverage.pending === 0 && coverage.lost === 0;
  const hasContent = current ||
    (await env.ACTIVITY.prepare(`SELECT 1 AS x FROM migration_runs
      WHERE account_id=? AND generation=? AND device_id=? AND source_domain=? AND state='complete' LIMIT 1`)
      .bind(...identity).first()) !== null ||
    (await env.ACTIVITY.prepare(`SELECT 1 AS x FROM ingest_receipts
      WHERE account_id=? AND generation=? AND device_id=? AND source_domain=? LIMIT 1`)
      .bind(...identity).first()) !== null;
  if (!current && hasContent && (coverage?.lost === 1 && coverage.pending === 0 ||
      await backfillOriginalsPurged(env.ACTIVITY, identity, request))) {
    // 집계 영수증이 없는 업로드만 빠졌을 수 있다. 업로드 시각 뒤의 이벤트는 그 원본에 없다.
    // 이벤트는 기기 시계, 업로드는 서버 시계라 기기가 빠른 경우를 하루까지 허용한다.
    const lost = await env.ACTIVITY.prepare(`SELECT MAX(u.created_at) AS at FROM content_uploads u
      WHERE u.account_id=? AND u.generation=? AND u.device_id=? AND u.source_domain=?
        AND NOT EXISTS (SELECT 1 FROM skill_usage_batches b
          WHERE b.account_id=u.account_id AND b.generation=u.generation AND b.device_id=u.device_id
            AND b.source_domain=u.source_domain AND b.batch_id=u.batch_id)`)
      .bind(...identity).first<{ at: number | null }>();
    const omitted = typeof lost?.at === "number" && kstDay(lost.at + 86_400_000) >= startDay ||
      await retentionRemoved(env, identity, startDay);
    return { schemaVersion: 1 as const, coverage: "expired" as const, omitted, rows, ...notice };
  }
  return {
    schemaVersion: 1 as const,
    coverage: current ? "current" as const : hasContent ? "pending_backfill" as const : "empty" as const,
    ...(current && (coverage?.deleted === 1 || await retentionRemoved(env, identity, startDay))
      ? { omitted: true } : {}),
    rows,
    ...(hasContent ? notice : {}),
  };
}

/** 조회 창이 보존 기간보다 길 때, 보존 정리가 지운 일자(창의 첫 일자부터 보존 경계 전날까지)에 기록이
 *  있었을 수 있는지. 일별 행은 지워져도 event_facts의 시각은 남으므로 그것으로 확인한다. 세션 인덱스
 *  영수증이 없는 콘텐츠는 이벤트 시각을 알 수 없어 있었을 수 있다고 본다. 스냅샷은 예약 집계가 페이지마다
 *  영수증을 쓰므로 페이지별로 보고, 백필이 이미 대신한 cut의 스냅샷은 뺀다. 원본은 읽지 않는다. */
async function retentionRemoved(
  env: ContentEnv, identity: readonly (string | number)[], startDay: string,
): Promise<boolean> {
  const dayStart = (day: string) => Date.parse(`${day}T00:00:00+09:00`);
  const [accountId, generation, deviceId] = identity;
  const grants = z.array(z.object({ consent_json: z.string(), until: z.number().nullable() })).parse(
    (await env.ACCOUNTS.prepare(`SELECT consent_json,LEAD(granted_at_ms) OVER (ORDER BY version) AS until
      FROM device_consents WHERE account_id=? AND generation=? AND device_id=?`)
      .bind(accountId, generation, deviceId).all()).results);
  // 보존을 늘려도 짧았던 동안 지운 행은 돌아오지 않으므로, 동의마다 그 동의가 끝난 때의 경계까지 본다.
  const cutoff = Math.max(...grants.map(({ consent_json, until }) => {
    const grant = consentSchema.parse(JSON.parse(consent_json));
    return grant.mode !== "managed-content" ? -Infinity : (until ?? Date.now()) -
      Math.min(grant.retention.contentDays, grant.retention.projectionDays) * 86_400_000;
  }));
  const from = dayStart(startDay);
  if (cutoff < from || kstDay(cutoff) <= startDay) return false;
  // 업로드 시각 뒤의 이벤트는 그 업로드에 없다. 기기 시계가 빠른 경우를 하루까지 허용한다.
  const uploadedFrom = from - 86_400_000;
  const found = await env.ACTIVITY.prepare(`
    WITH source(account_id,generation,device_id,source_domain) AS (VALUES (?1,?2,?3,?4))
    SELECT EXISTS (SELECT 1 FROM event_facts
        WHERE account_id=?1 AND generation=?2 AND device_id=?3 AND source_domain=?4
          AND timestamp_ms>=?5 AND timestamp_ms<?6 AND (kind IN ('search','load') OR kind IS NULL))
      OR EXISTS (SELECT 1 FROM content_manifests m
        JOIN source USING(account_id,generation,device_id,source_domain)
        JOIN ingest_receipts r USING(account_id,generation,device_id,source_domain,batch_id)
        WHERE r.durable_at>=?7 AND NOT EXISTS (SELECT 1 FROM session_index_batches i
          WHERE i.account_id=m.account_id AND i.batch_id=m.batch_id))
      OR EXISTS (SELECT 1 FROM migration_runs r
        JOIN source USING(account_id,generation,device_id,source_domain)
        JOIN migration_pages p USING(account_id,generation,device_id,source_domain,snapshot_id)
        JOIN content_uploads u USING(account_id,generation,device_id,source_domain,batch_id)
        WHERE r.state='complete' AND u.created_at>=?7
          AND EXISTS (SELECT 1 FROM json_each(r.begin_json,'$.counts') WHERE value<>0)
          AND NOT EXISTS (SELECT 1 FROM session_index_batches i
            WHERE i.account_id=p.account_id AND i.batch_id='snapshot:'||p.snapshot_id||':'||p.page_index)
          AND NOT EXISTS (SELECT 1 FROM skill_usage_backfills b
            JOIN source USING(account_id,generation,device_id,source_domain)
            WHERE b.snapshot_cut>=r.cut)) AS removed`)
    .bind(...identity, from, dayStart(kstDay(cutoff)), uploadedFrom).first<{ removed: number }>();
  return found?.removed === 1;
}

/** 백필이 끝까지 갈 수 없는지: 백필이 고르는 스냅샷의 페이지 원본이 하나라도 지워졌거나,
 *  스냅샷이 없는 출처의 업로드가 전부 지워진 경우다. */
async function backfillOriginalsPurged(
  db: D1Database, identity: readonly (string | number)[],
  scope: { readonly projectId: string; readonly rootId: string | null },
): Promise<boolean> {
  const snapshot = await db.prepare(`SELECT begin_json FROM migration_runs r
    WHERE ${groupComplete("r")} AND account_id=? AND generation=? AND device_id=? AND source_domain=? AND state='complete'
      AND json_extract(begin_json,'$.projectId')=? AND json_extract(begin_json,'$.rootId') IS ?
    ORDER BY cut DESC,json_extract(begin_json,'$.counts.recording_clock') DESC,snapshot_id LIMIT 1`)
    .bind(...identity, scope.projectId, scope.rootId).first<{ begin_json: string }>();
  const where = "u.account_id=?1 AND u.generation=?2 AND u.device_id=?3 AND u.source_domain=?4";
  const purged = "u.state IN ('purging','purged')";
  const found = snapshot !== null
    ? await db.prepare(`SELECT 1 AS x FROM migration_pages p JOIN content_uploads u
        ON u.account_id=p.account_id AND u.generation=p.generation AND u.device_id=p.device_id
          AND u.source_domain=p.source_domain AND u.batch_id=p.batch_id
        WHERE ${where} AND p.snapshot_id IN (SELECT value FROM json_each(?5)) AND ${purged} LIMIT 1`)
      .bind(...identity, JSON.stringify((await snapshotMembers(db, identity,
        migrationBeginSchema.parse(JSON.parse(snapshot.begin_json)))).map(member => member.snapshotId))).first()
    : await db.prepare(`SELECT 1 AS x FROM content_uploads u WHERE ${where} AND ${purged}
        AND NOT EXISTS (SELECT 1 FROM content_uploads u WHERE ${where} AND NOT ${purged}) LIMIT 1`)
      .bind(...identity).first();
  return found !== null;
}

/** 관리용 1회 백필: 최신 완료 스냅샷과 그 cut 이후에 이미 수신된 보관 배치를 재생해 일별
 *  집계를 다시 만들어 백필 테이블을 교체한다(수집 경로의 skill_daily_usage는 건드리지 않는다).
 *  스냅샷이 없는 출처(MCP 직접 수집 등)는 cut 0으로 보관 배치만 재생한다. 재생 대상은
 *  journal_through > cut이고 skill_usage_batches 영수증이 없는 배치 — 영수증이 있는 배치는
 *  수집 경로 증분에 이미 반영됐다(이중 계산 금지). 재생분에 영수증을 새로 쓰지 않는다:
 *  영수증은 증분 적용과 같은 커밋에서만 쓰며, 여기서 쓰면 재백필 때 재생 대상에서 빠져
 *  집계가 사라진다. 이후 증분과의 중복은 ingest_receipts의 배치/저널-범위 거부(409)가 막는다.
 *  보관 기간이 지나 삭제된 배치는 재생할 수 없으므로 건너뛰고 skipped로 보고한다(없는 값을
 *  0으로 채우지 않는다). 멱등: 재실행하면 같은 입력에서 같은 행으로 교체된다(운영 실행은
 *  리드가 수행). */
const BACKFILL_WRITE_CHUNK = 100;
const backfillOptionsSchema = z.object({ maxBatches: z.number().int().min(1).max(1000).optional() });

/** 운영 진단: 비밀 없는 단계 이름, 오류 이름(클래스), 배치 ID만 남기고 그대로 다시 던진다. */
export async function backfillSkillUsage(env: ContentEnv, principal: IngestPrincipal, input: unknown) {
  const progress: { stage: string; batchId?: string } = { stage: "start" };
  try {
    return await runBackfillSkillUsage(env, principal, input, progress);
  } catch (error) {
    console.error("skill-usage backfill failed", JSON.stringify({
      stage: progress.stage, batchId: progress.batchId ?? null,
      error: error instanceof Error ? error.name : "unknown",
      code: error instanceof ContentStorageError ? error.code : undefined,
    }));
    throw error;
  }
}

function mergeDaily(into: SkillUsageDeltas, deltas: SkillUsageDeltas) {
  into.uses.push(...deltas.uses);
  into.skipped += deltas.skipped;
  for (const [k, v] of deltas.loadDigests) into.loadDigests.set(k, v);
  for (const [k, v] of deltas.sessionClients) {
    if (!into.sessionClients.has(k)) into.sessionClients.set(k, v);
  }
}

async function runBackfillSkillUsage(
  env: ContentEnv, principal: IngestPrincipal, input: unknown,
  progress: { stage: string; batchId?: string },
) {
  if (!principal.scopes.includes("activity:read")) throw new ActivityLedgerError("forbidden");
  // maxBatches는 범위가 아니라 실행 옵션이다: 엄격한 범위 스키마에는 넣지 않고 따로 해석한다.
  const { maxBatches: rawMax, ...rawScope } = z.record(z.string(), z.unknown()).parse(input);
  const scope = reportScopeSchema.parse(rawScope);
  const maxBatches = backfillOptionsSchema.parse({ maxBatches: rawMax }).maxBatches;
  progress.stage = "scope";
  await activeFence(env.ACTIVITY, principal);
  await requireContentConsent(env.ACCOUNTS, principal, contentScope(scope, contentKinds));
  const identity = [principal.accountId, principal.generation, scope.deviceId, scope.sourceDomain];
  const raw = await env.ACTIVITY.prepare(`SELECT begin_json FROM migration_runs r
    WHERE ${groupComplete("r")} AND account_id=? AND generation=? AND device_id=? AND source_domain=? AND state='complete'
      AND json_extract(begin_json,'$.projectId')=? AND json_extract(begin_json,'$.rootId') IS ?
    ORDER BY cut DESC,json_extract(begin_json,'$.counts.recording_clock') DESC,snapshot_id LIMIT 1`)
    .bind(...identity, scope.projectId, scope.rootId).first();
  // 스냅샷이 없는 출처는 보관 배치 재생만으로 집계한다(cut 0). 스냅샷도 수신 배치도 없는
  // 출처만 source_missing.
  const begin = raw === null ? null : migrationBeginSchema.parse(
    JSON.parse(z.object({ begin_json: z.string() }).parse(raw).begin_json));
  if (begin === null) {
    const received = await env.ACTIVITY.prepare(`SELECT 1 AS x FROM ingest_receipts
      WHERE account_id=? AND generation=? AND device_id=? AND source_domain=? LIMIT 1`)
      .bind(...identity).first();
    if (received === null) throw new ReportError("source_missing", 404);
  } else {
  }
  const members = begin === null ? [] : await snapshotMembers(env.ACTIVITY, identity, begin);
  for (const member of members) {
    const status = await exportMigration(env, principal, {
      deviceId: scope.deviceId, sourceDomain: scope.sourceDomain,
      generation: scope.generation, snapshotId: member.snapshotId,
    });
    if (!status.accepted || status.migration.snapshotHash !== member.snapshotHash) {
      throw new ReportError("source_gap");
    }
  }
  const cut = begin?.cut ?? 0;
  progress.stage = "tombstones";
  // 삭제(tombstone)된 세션/이벤트는 재생으로 되살리지 않는다: 같은 revision 이하의 content 행은 걸러낸다.
  const tombstones = new Map(z.array(z.object({
    entity_type: z.string(), entity_key: z.string(), revision: z.number(),
  })).parse((await env.ACTIVITY.prepare(`SELECT entity_type,entity_key,revision FROM entity_tombstones
    WHERE account_id=? AND generation=? AND device_id=? AND source_domain=?
      AND entity_type IN ('session','event')`).bind(...identity).all()).results)
    .map(t => [`${t.entity_type}\u0000${t.entity_key}`, t.revision] as const));
  const liveRows = (rows: readonly ContentRow[]) => tombstones.size === 0 ? rows : rows.filter(row => {
    const type = row.table === "sessions" ? "session" : row.table === "events" ? "event" : null;
    if (type === null) return true;
    let key: unknown;
    try { key = (JSON.parse(row.key) as unknown[])[0]; } catch { return true; }
    const at = typeof key === "string" ? tombstones.get(`${type}\u0000${key}`) : undefined;
    return at === undefined || row.revision > at;
  });
  // 스냅샷 cut 이후에 이미 수신된 보관 배치 목록. 세션 인덱스는 스킬 영수증과 별개 기준이다.
  progress.stage = "list_retained";
  const retained = z.array(z.object({
    batch_id: z.string(), skill_receipted: z.number(), index_receipted: z.number(),
  })).parse((await env.ACTIVITY.prepare(
    `SELECT r.batch_id AS batch_id,
      EXISTS (SELECT 1 FROM skill_usage_batches b
        WHERE b.account_id=r.account_id AND b.batch_id=r.batch_id) AS skill_receipted,
      EXISTS (SELECT 1 FROM session_index_batches i
        WHERE i.account_id=r.account_id AND i.batch_id=r.batch_id) AS index_receipted
    FROM ingest_receipts r
    JOIN content_manifests m ON m.account_id=r.account_id AND m.generation=r.generation
      AND m.device_id=r.device_id AND m.source_domain=r.source_domain AND m.batch_id=r.batch_id
    WHERE r.account_id=? AND r.generation=? AND r.device_id=? AND r.source_domain=?
      AND r.journal_through>?
    ORDER BY r.journal_through`,
  ).bind(...identity, cut).all()).results);
  // 읽을 수 없는 배치는 원인을 구분한다. 보관 만료·삭제(content_missing/content_expired)만 skipped로
  // 세고 계속한다. 내용 불일치(content_conflict)는 unreadable로 따로 세고 계속하되 응답에 드러낸다.
  // 키·저장소 장애(key_unavailable, 그 밖의 오류)는 조용히 건너뛰지 않고 중단한다(완료 표식 없음).
  let skipped = 0;
  let unreadable = 0;
  const readRetained = async (batchId: string) => {
    progress.stage = "retained_read";
    progress.batchId = batchId;
    try {
      return liveRows((await readBatchContent(env, principal,
        { sourceDomain: scope.sourceDomain, batchId })).rows);
    } catch (error) {
      if (error instanceof ContentStorageError &&
          (error.code === "content_missing" || error.code === "content_expired")) {
        skipped++;
        return null;
      }
      if (error instanceof ContentStorageError && error.code === "content_conflict") {
        unreadable++;
        return null;
      }
      throw error;
    }
  };
  // 1) 세션 인덱스 재생. 재생 단위(스냅샷 페이지 하나, 보관 배치 하나)마다 자기 커밋 하나
  // (사실 upsert + 읽음 증분 + session_index_batches 영수증, 영수증은 마지막 문장)를 원자적으로 쓴다.
  // 영수증이 있는 단위는 재실행 때 건너뛰므로 중단 후 이어서 진행되고 이중 계산이 없다.
  // maxBatches를 주면 재생 단위를 그만큼만 처리하고 remaining을 돌려준다. 일별 집계와 완료 표식은
  // 모든 단위가 끝난 뒤에만 쓴다.
  const dailyDeltas: SkillUsageDeltas = { uses: [], sessionClients: new Map(),
    loadDigests: new Map(), skipped: 0 };
  const streamId = { accountId: principal.accountId, generation: principal.generation,
    deviceId: scope.deviceId, sourceDomain: scope.sourceDomain };
  let replayed = 0;
  let remaining = 0;
  /** Every page of every part, in order. */
  const pages = members.flatMap(member =>
    Array.from({ length: member.pageCount }, (_, page) => ({ member, page })));
  const pageUnit = (index: number) => `snapshot:${pages[index]!.member.snapshotId}:${pages[index]!.page}`;
  const doneUnits = new Set(z.array(z.object({ batch_id: z.string() })).parse(
    (await env.ACTIVITY.prepare(`SELECT batch_id FROM session_index_batches
      WHERE account_id=? AND generation=? AND device_id=? AND source_domain=?
        AND batch_id LIKE 'snapshot:%'`).bind(...identity).all()).results).map(r => r.batch_id));
  // 다른 스냅샷의 페이지 영수증과 그 읽음 표는 이번 스냅샷으로 교체한다(같은 스냅샷이면 이어서 진행).
  const prefixes = members.map(member => `snapshot:${member.snapshotId}:`);
  if ([...doneUnits].some(id => !prefixes.some(prefix => id.startsWith(prefix)))) {
    progress.stage = "snapshot_reset";
    await env.ACTIVITY.batch([
      env.ACTIVITY.prepare(`DELETE FROM session_skill_reads_backfill
        WHERE account_id=? AND generation=? AND device_id=? AND source_domain=?`).bind(...identity),
      env.ACTIVITY.prepare(`DELETE FROM session_index_batches
        WHERE account_id=? AND generation=? AND device_id=? AND source_domain=?
          AND batch_id LIKE 'snapshot:%'`).bind(...identity),
    ]);
    doneUnits.clear();
  } else if (begin === null && doneUnits.size > 0) {
    doneUnits.clear();
  }
  const readPage = async (index: number) => {
    const { member, page } = pages[index]!;
    progress.stage = "snapshot_page";
    progress.batchId = pageUnit(index);
    const exported = await exportMigration(env, principal, {
      deviceId: scope.deviceId, sourceDomain: scope.sourceDomain,
      generation: scope.generation, snapshotId: member.snapshotId, page,
    });
    if (exported.document === null || exported.migration.snapshotHash !== member.snapshotHash) {
      throw new ReportError("source_gap");
    }
    return liveRows(exported.document.rows);
  };
  const pageDeltas = new Map<number, SkillUsageDeltas>();
  const batchDeltas = new Map<string, SkillUsageDeltas>();
  const pagesNeedingDaily: number[] = [];
  for (let page = 0; page < pages.length; page++) {
    if (doneUnits.has(pageUnit(page))) { pagesNeedingDaily.push(page); continue; }
    if (maxBatches !== undefined && replayed >= maxBatches) { remaining++; continue; }
    const rows = await readPage(page);
    progress.stage = "index_write";
    await env.ACTIVITY.batch(sessionReplayStatements(env.ACTIVITY,
      { ...streamId, batchId: pageUnit(page) }, rows, "session_skill_reads_backfill"));
    replayed++;
    pageDeltas.set(page, skillUsageDeltas(rows));
  }
  const dailyOnly: string[] = [];
  for (const candidate of retained) {
    if (candidate.index_receipted === 0) {
      if (maxBatches !== undefined && replayed >= maxBatches) { remaining++; continue; }
      const rows = await readRetained(candidate.batch_id);
      if (rows === null) continue;
      progress.stage = "index_write";
      await env.ACTIVITY.batch(sessionReplayStatements(env.ACTIVITY,
        { ...streamId, batchId: candidate.batch_id }, rows, "session_skill_reads"));
      replayed++;
      if (candidate.skill_receipted === 0) batchDeltas.set(candidate.batch_id, skillUsageDeltas(rows));
    } else if (candidate.skill_receipted === 0) {
      dailyOnly.push(candidate.batch_id);
    }
  }
  if (remaining > 0) {
    return {
      schemaVersion: 1 as const, deviceId: scope.deviceId, sourceDomain: scope.sourceDomain,
      snapshotCut: cut, partial: true as const, replayed, remaining, skipped,
      ...(unreadable > 0 ? { unreadable } : {}),
    };
  }
  // 2) 일별 집계 재계산: 이전 호출에서 이미 재생한 페이지/배치는 집계만을 위해 다시 읽는다
  // (agent가 다른 페이지의 세션 행에 있을 수 있어 전체가 필요하다).
  for (const page of pagesNeedingDaily) pageDeltas.set(page, skillUsageDeltas(await readPage(page)));
  for (const batchId of dailyOnly) {
    const rows = await readRetained(batchId);
    if (rows !== null) batchDeltas.set(batchId, skillUsageDeltas(rows));
  }
  // 호출 사이에 읽은 순서와 무관하게 같은 결과가 되도록 페이지 순서, 보관 배치 목록 순서로 합친다.
  for (const page of [...pageDeltas.keys()].sort((x, y) => x - y)) mergeDaily(dailyDeltas, pageDeltas.get(page)!);
  for (const candidate of retained) {
    const deltas = batchDeltas.get(candidate.batch_id);
    if (deltas !== undefined) mergeDaily(dailyDeltas, deltas);
  }
  dailyDeltas.skipped += skipped;
  const merged = skillUsageCounts(dailyDeltas);
  // 3) 쓰기는 고정 크기 조각으로 나눈다. 완료 표식은 맨 앞에서 지우고 맨 뒤에서만 쓰므로 중간에
  // 실패하면 coverage가 pending_backfill로 남고 재실행이 같은 결과를 만든다(삭제 후 삽입).
  progress.stage = "final_write";
  progress.batchId = undefined;
  const statements: D1PreparedStatement[] = [
    env.ACTIVITY.prepare(`DELETE FROM skill_usage_backfills
      WHERE account_id=? AND generation=? AND device_id=? AND source_domain=?`).bind(...identity),
    env.ACTIVITY.prepare(`DELETE FROM skill_daily_usage_backfill
      WHERE account_id=? AND generation=? AND device_id=? AND source_domain=?`).bind(...identity),
  ];
  for (const acc of merged.values()) {
    statements.push(env.ACTIVITY.prepare(`INSERT INTO skill_daily_usage_backfill
      (account_id,generation,device_id,source_domain,day,skill_id,agent,reads,exposures)
      VALUES (?,?,?,?,?,?,?,?,?)`)
      .bind(...identity, acc.day, acc.skillUri, acc.agent, acc.reads, acc.exposures));
  }
  for (let i = 0; i < statements.length; i += BACKFILL_WRITE_CHUNK) {
    await env.ACTIVITY.batch(statements.slice(i, i + BACKFILL_WRITE_CHUNK));
  }
  await env.ACTIVITY.prepare(`INSERT INTO skill_usage_backfills
    (account_id,generation,device_id,source_domain,snapshot_cut,backfilled_at)
    VALUES (?,?,?,?,?,?)
    ON CONFLICT(account_id,generation,device_id,source_domain)
    DO UPDATE SET snapshot_cut=excluded.snapshot_cut,backfilled_at=excluded.backfilled_at`)
    .bind(...identity, cut, Date.now()).run();
  return {
    schemaVersion: 1 as const, deviceId: scope.deviceId, sourceDomain: scope.sourceDomain,
    snapshotCut: cut, rows: merged.size, skipped,
    ...(unreadable > 0 ? { unreadable } : {}),
  };
}
