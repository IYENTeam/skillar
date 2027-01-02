// 과거 스냅샷의 스킬 사용 일별 집계. 페이지를 따로 더하지 않고 출처의 완료된 과거 스냅샷 전체에서
// skill_daily_usage_backfill을 다시 만든다. 그래서 재승인, 재실행, 이미 건수 반영이 끝난 계정에서도
// 같은 이벤트를 한 번만 센다.
import { z } from "zod";
import { accountIdSchema, deviceIdSchema, sourceDomainSchema } from "../../../shared/activity-schema.ts";
import { migrationBeginSchema, migrationPageSchema, type MigrationPage } from "../../../shared/activity-sync.ts";
import { contentDocumentSchema, type ContentRow } from "../../../shared/activity-content.ts";
import { canonicalKey } from "./activity-counts.ts";
import { ContentStorageError, readContentKey } from "./content-keys.ts";
import { deviceGrants } from "./content-retention.ts";
import { openBatchContent } from "./content-service.ts";
import type { ManagedKey } from "./crypto.ts";
import { readMigrationRun } from "./migration-pages.ts";
import {
  historyMarker, kstDay, pageReadable, replayGuard, skillUsageAgent, skillUsageDeltas, snapshotCovers, uncountedPage,
  USE_CHUNK,
} from "./skill-usage.ts";
import { groupComplete } from "./snapshot-group.ts";
import type { ContentEnv } from "./content-env.ts";
import type { IngestPrincipal } from "./types.ts";

/** 한 번의 실행에서 읽는 원본 페이지의 목표 상한(Worker 호출당 하위 요청 한도). 출처 하나는 나누지 않는다. */
const PAGE_BUDGET = 100;

const sourceSchema = z.object({
  account_id: accountIdSchema, generation: z.number(), device_id: deviceIdSchema, source_domain: sourceDomainSchema,
});
const pageSchema = z.object({
  snapshot_id: z.string(), cut: z.number(), begin_json: z.string(), page_json: z.string(), readable: z.number(),
});

const liveBatchSchema = z.object({
  manifest_json: z.string(), consent_version: z.number(), created_at: z.number().nullable(), purged: z.number(),
});

const pendingSources = `FROM migration_runs r JOIN tenant_fences f USING (account_id,generation)
  JOIN migration_pages p USING (account_id,generation,device_id,source_domain,snapshot_id)
  LEFT JOIN dispatch_outbox o ON (o.account_id,o.generation,o.device_id,o.source_domain,o.batch_id)=
    (r.account_id,r.generation,r.device_id,r.source_domain,'migration:'||r.snapshot_id)
  WHERE f.state='active' AND ${uncountedPage("r", "p")} AND ${pageReadable("p")}
    AND NOT EXISTS (SELECT 1 FROM historical_projection_blocks x
      WHERE (x.account_id,x.generation,x.device_id)=(r.account_id,r.generation,r.device_id))`;

export const historicalSkillUsageDevicesSql = `SELECT r.account_id,r.generation,r.device_id ${pendingSources}`;

export async function projectPendingHistoricalSkillUsage(env: ContentEnv): Promise<void> {
  if (env.ACTIVITY_INGEST_ENABLED !== "true") return;
  const sources = await env.ACTIVITY.prepare(`SELECT r.account_id,r.generation,r.device_id,r.source_domain
    ${pendingSources}
    GROUP BY r.account_id,r.generation,r.device_id,r.source_domain
    ORDER BY MIN(o.attempts),MIN(r.change_seq),r.account_id LIMIT 4`).all();
  let pages = 0;
  for (const candidate of sources.results) {
    if (pages >= PAGE_BUDGET) break;
    const source = sourceSchema.parse(candidate);
    try {
      pages += await projectSource(env, source);
    } catch (error) {
      console.warn("historical skill usage deferred", error instanceof Error ? error.name : "unknown");
      // 실패한 출처는 뒤로 보낸다. 다른 출처가 계속 밀리지 않게 한다.
      await env.ACTIVITY.prepare(`UPDATE dispatch_outbox SET attempts=attempts+1
        WHERE account_id=? AND generation=? AND device_id=? AND source_domain=? AND batch_id LIKE 'migration:%'`)
        .bind(source.account_id, source.generation, source.device_id, source.source_domain).run();
    }
  }
}

/** 집계에 쓰는 값만 남긴다. 한 출처의 이벤트 본문을 모두 들고 있으면 Worker 메모리 한도를 넘는다(IYEN-465).
 *  다른 종류의 이벤트 행도 남긴다. 같은 키의 앞선 행을 대신하고, 세션 삭제가 session_id로 찾는다. */
export function usageRow(row: ContentRow): ContentRow | null {
  if (row.table === "sessions") return row;
  if (row.table !== "events") return null;
  if (row.values === null) return row;
  return { ...row, values: { ...row.values, text: null, data_json: usageData(row.values.kind, row.values.data_json) } };
}

/** skillUsageDeltas가 data_json에서 읽는 것은 load의 uri와 search 후보의 uri뿐이다. */
function usageData(kind: unknown, json: unknown): string {
  if ((kind !== "load" && kind !== "search") || typeof json !== "string") return "{}";
  try {
    const data = JSON.parse(json) as { uri?: unknown; candidates?: unknown } | null;
    if (kind === "load") return JSON.stringify({ uri: data?.uri });
    const candidates = Array.isArray(data?.candidates) ? data.candidates : [];
    return JSON.stringify({ candidates: candidates.map(item => ({ uri: (item as { uri?: unknown } | null)?.uri })) });
  } catch (error) {
    if (error instanceof SyntaxError) return "{}";
    throw error;
  }
}

async function projectSource(env: ContentEnv, source: z.infer<typeof sourceSchema>): Promise<number> {
  const { account_id: accountId, generation, device_id: deviceId, source_domain: sourceDomain } = source;
  const identity = [accountId, generation, deviceId, sourceDomain] as const;
  const principal: IngestPrincipal = { kind: "device", accountId, deviceId, generation,
    shardId: "activity-00", scopes: ["activity:read"] };
  const stored = z.array(pageSchema).parse((await env.ACTIVITY.prepare(
    `SELECT r.snapshot_id,r.cut,r.begin_json,p.page_json,${pageReadable("p")} AS readable FROM migration_runs r
      JOIN migration_pages p USING (account_id,generation,device_id,source_domain,snapshot_id)
      WHERE r.account_id=? AND r.generation=? AND r.device_id=? AND r.source_domain=?
        AND r.state='complete' AND ${groupComplete("r")} AND json_type(r.begin_json,'$.backfill')='object'
        AND (json_extract(r.begin_json,'$.counts.events')>0 OR json_type(r.begin_json,'$.part')='object')
      ORDER BY r.cut,r.change_seq,p.page_index`).bind(...identity).all()).results);
  // 뒤 스냅샷의 같은 행이 앞의 것을 대신한다.
  const events = new Map<string, ContentRow>();
  const sessions = new Map<string, ContentRow>();
  const counted: string[] = [];
  const batchIds: string[] = [];
  const snapshots = new Map<string, { beginJson: string; pages: MigrationPage[] }>();
  for (const item of stored) {
    const page = migrationPageSchema.parse(JSON.parse(item.page_json));
    batchIds.push(page.batchId);
    if (item.readable !== 1) continue;
    const snapshot = snapshots.get(item.snapshot_id) ?? { beginJson: item.begin_json, pages: [] };
    snapshot.pages.push(page);
    snapshots.set(item.snapshot_id, snapshot);
    counted.push(page.batchId);
  }
  // 스냅샷 단위로 읽어 D1 호출 수가 페이지 수에 따라 늘지 않게 한다(Worker 호출당 한도).
  for (const { beginJson, pages } of snapshots.values()) {
    const begin = migrationBeginSchema.parse(JSON.parse(beginJson));
    for (const row of await readMigrationRun(env, principal, begin, pages, true, undefined, usageRow)) {
      if (row.table === "events") events.set(row.key, row);
      else if (row.table === "sessions") sessions.set(row.key, row);
    }
  }
  const tombstones = z.array(z.object({ entity_type: z.string(), entity_key: z.string(), revision: z.number() }))
    .parse((await env.ACTIVITY.prepare(`SELECT entity_type,entity_key,revision FROM entity_tombstones
      WHERE account_id=? AND generation=? AND device_id=? AND source_domain=?
        AND entity_type IN ('session','event')`).bind(...identity).all()).results);
  for (const { entity_type: type, entity_key: entity, revision } of tombstones) {
    const map = type === "event" ? events : sessions;
    const key = JSON.stringify([entity]);
    if ((map.get(key)?.revision ?? Infinity) <= revision) map.delete(key);
    if (type !== "session") continue;
    for (const [eventKey, row] of events) {
      if (row.values?.session_id === entity && row.revision <= revision) events.delete(eventKey);
    }
  }
  const unindexed = await unindexedLiveEvents(env, principal, sourceDomain,
    Math.max(0, ...stored.map(item => item.cut)));
  const deltas = skillUsageDeltas([...sessions.values(), ...events.values()]);
  const uses = await Promise.all(deltas.uses.map(async use => [await canonicalKey(use.eventKey), kstDay(use.ts),
    use.skillUri, skillUsageAgent(use, deltas.sessionClients),
    use.kind === "read" ? 1 : 0, use.kind === "read" ? 0 : 1, use.ts] as const));
  const countable = uses.filter(use => !unindexed.has(use[0]));

  const { sql: fence, args: fenceArgs } = replayGuard(
    { accountId, generation, deviceId, sourceDomain }, "historical");
  // 더 새 스냅샷까지 읽은 실행이 먼저 썼으면 아무것도 덮어쓰지 않는다.
  const guard = `${fence} AND NOT EXISTS (SELECT 1 FROM migration_pages p
    JOIN skill_usage_batches h ON h.account_id=p.account_id AND h.batch_id=p.batch_id
    WHERE p.account_id=? AND p.generation=? AND p.device_id=? AND p.source_domain=?
      AND p.batch_id NOT IN (SELECT value FROM json_each(?)))`;
  const guardArgs = [...fenceArgs, ...identity, JSON.stringify(batchIds)];
  // 읽는 동안 삭제가 들어오면 쓰지 않고 다음 실행에서 다시 계산한다.
  const unchanged = `${guard} AND (SELECT COUNT(*) FROM entity_tombstones WHERE account_id=? AND generation=?
    AND device_id=? AND source_domain=? AND entity_type IN ('session','event'))=?`;
  const unchangedArgs = [...guardArgs, ...identity, tombstones.length];
  const statements = [env.ACTIVITY.prepare(`DELETE FROM skill_daily_usage_backfill
    WHERE account_id=? AND generation=? AND device_id=? AND source_domain=? AND ${unchanged}`)
    .bind(...identity, ...unchangedArgs)];
  for (let offset = 0; offset < countable.length; offset += USE_CHUNK) {
    // 평소 수집이 이미 센 이벤트는 뺀다. 쓰기와 같은 트랜잭션에서 확인해 동시에 들어온 배치와 겹치지 않는다.
    statements.push(env.ACTIVITY.prepare(`INSERT INTO skill_daily_usage_backfill
      (account_id,generation,device_id,source_domain,day,skill_id,agent,reads,exposures)
      SELECT ?,?,?,?,json_extract(u.value,'$[1]'),json_extract(u.value,'$[2]'),json_extract(u.value,'$[3]'),
        SUM(json_extract(u.value,'$[4]')),SUM(json_extract(u.value,'$[5]'))
      FROM json_each(?) u WHERE ${unchanged}
        AND NOT EXISTS (SELECT 1 FROM activity_count_events a
          JOIN skill_usage_batches b ON b.account_id=a.account_id AND b.batch_id=a.batch_id
          WHERE a.account_id=? AND a.generation=? AND a.device_id=? AND a.source_domain=?
            AND a.event_key=json_extract(u.value,'$[0]') AND a.partial_count=0
            -- 삭제는 출처의 수집분 집계를 모두 지운다. 그 전에 센 배치는 인덱스 영수증도 지워지므로 여기서 센다.
            AND (NOT EXISTS (SELECT 1 FROM entity_tombstones t WHERE t.account_id=a.account_id
                AND t.generation=a.generation AND t.device_id=a.device_id AND t.source_domain=a.source_domain
                AND t.entity_type IN ('session','event'))
              OR EXISTS (SELECT 1 FROM session_index_batches i
                WHERE i.account_id=a.account_id AND i.batch_id=a.batch_id))
            -- 과거 집계 뒤에 들어온 cut 이하 이벤트는 수집 경로가 건너뛰었으므로 여기서 센다.
            AND NOT EXISTS (SELECT 1 FROM migration_runs r
              JOIN migration_pages p USING(account_id,generation,device_id,source_domain,snapshot_id)
              JOIN skill_usage_batches h ON h.account_id=p.account_id AND h.batch_id=p.batch_id
              WHERE r.account_id=a.account_id AND r.generation=a.generation AND r.device_id=a.device_id
                AND r.source_domain=a.source_domain AND ${snapshotCovers("r", "a.revision", "json_extract(u.value,'$[6]')")}
                AND h.rowid<b.rowid))
      GROUP BY 5,6,7
      ON CONFLICT(account_id,generation,device_id,source_domain,day,skill_id,agent)
      DO UPDATE SET reads=reads+excluded.reads, exposures=exposures+excluded.exposures`)
      .bind(...identity, JSON.stringify(countable.slice(offset, offset + USE_CHUNK)), ...unchangedArgs, ...identity));
  }
  // 읽지 못한 페이지의 영수증은 지운다. 조회가 그 누락을 알린다. 읽은 페이지의 영수증은 그대로 둬서
  // 수집 배치 영수증과의 커밋 순서(rowid)를 보존한다.
  statements.push(env.ACTIVITY.prepare(`DELETE FROM skill_usage_batches
    WHERE account_id=? AND batch_id IN (SELECT value FROM json_each(?)) AND ${unchanged}`)
    .bind(accountId, JSON.stringify(batchIds.filter(id => !counted.includes(id))), ...unchangedArgs));
  statements.push(env.ACTIVITY.prepare(`INSERT OR IGNORE INTO skill_usage_batches
    (account_id,generation,device_id,source_domain,batch_id,applied_at)
    SELECT ?,?,?,?,value,? FROM json_each(?) WHERE ${unchanged}`)
    .bind(...identity, Date.now(), JSON.stringify(counted), ...unchangedArgs));
  // 이 집계가 지금까지의 삭제를 반영했다는 표식. 이후의 삭제는 session_index_batches를 비워 표식도 지운다.
  statements.push(env.ACTIVITY.prepare(`INSERT OR IGNORE INTO session_index_batches
    (account_id,generation,device_id,source_domain,batch_id,applied_at) SELECT ?,?,?,?,?,? WHERE ${unchanged}`)
    .bind(...identity, historyMarker(identity), Date.now(), ...unchangedArgs));
  await env.ACTIVITY.batch(statements);
  return counted.length;
}

/** 수집 경로가 일별 집계에는 더했지만 activity_count_events(0017)에 남기지 않은 이벤트의 키. 과거 집계가
 *  한 번 쓰기 전의 배치만 본다(그 뒤의 배치는 수집 경로가 스냅샷의 이벤트를 건너뛴다). */
async function unindexedLiveEvents(
  env: ContentEnv, principal: IngestPrincipal, sourceDomain: string, cut: number,
): Promise<ReadonlySet<string>> {
  const identity = [principal.accountId, principal.generation, principal.deviceId, sourceDomain];
  const batches = z.array(liveBatchSchema).parse((await env.ACTIVITY.prepare(
    `SELECT m.manifest_json,json_extract(r.metadata_json,'$.consentVersion') AS consent_version,
      (SELECT MIN(u.created_at) FROM content_uploads u
        WHERE (u.account_id,u.generation,u.device_id,u.source_domain,u.batch_id)=
              (r.account_id,r.generation,r.device_id,r.source_domain,r.batch_id)) AS created_at,
      EXISTS (SELECT 1 FROM content_uploads u
        WHERE (u.account_id,u.generation,u.device_id,u.source_domain,u.batch_id)=
              (r.account_id,r.generation,r.device_id,r.source_domain,r.batch_id)
          AND u.state IN ('purging','purged')) AS purged
    FROM ingest_receipts r
    JOIN content_manifests m USING(account_id,generation,device_id,source_domain,batch_id)
    JOIN skill_usage_batches b ON b.account_id=r.account_id AND b.batch_id=r.batch_id
    WHERE r.account_id=? AND r.generation=? AND r.device_id=? AND r.source_domain=? AND r.journal_from<=?
      AND NOT EXISTS (SELECT 1 FROM activity_count_events a
        WHERE a.account_id=r.account_id AND a.generation=r.generation AND a.device_id=r.device_id
          AND a.source_domain=r.source_domain AND a.batch_id=r.batch_id)
      AND NOT EXISTS (SELECT 1 FROM migration_pages p
        JOIN skill_usage_batches h ON h.account_id=p.account_id AND h.batch_id=p.batch_id
        WHERE p.account_id=r.account_id AND p.generation=r.generation AND p.device_id=r.device_id
          AND p.source_domain=r.source_domain AND h.rowid<b.rowid)
      -- 삭제 전에 센 배치의 일별 행은 이미 지워졌다.
      AND (NOT EXISTS (SELECT 1 FROM entity_tombstones t WHERE t.account_id=r.account_id
          AND t.generation=r.generation AND t.device_id=r.device_id AND t.source_domain=r.source_domain
          AND t.entity_type IN ('session','event'))
        OR EXISTS (SELECT 1 FROM session_index_batches i
          WHERE i.account_id=r.account_id AND i.batch_id=r.batch_id))`).bind(...identity, cut).all()).results);
  // 동의·보존은 한 번 확인하고 원본만 배치마다 읽는다. 배치마다 D1을 부르면 호출당 한도를 넘는다.
  const grants = await deviceGrants(env, principal);
  const contentKeys = new Map<number, Promise<ManagedKey>>();
  const readKey = (version: number) => {
    let key = contentKeys.get(version);
    if (key === undefined) {
      contentKeys.set(version, key = readContentKey(env.ACTIVITY, principal, env.CONTENT_KEYRING, version));
    }
    return key;
  };
  const keys = new Set<string>();
  for (const batch of batches) {
    // 보존 기간이 지났거나 지워지는 원본은 읽지 않는다. 그 일별 행도 보존 정리가 지운다.
    if (batch.purged === 1 || grants.expiry(batch.consent_version, batch.created_at) <= Date.now()) continue;
    try {
      const document = contentDocumentSchema.parse(
        await openBatchContent(env, principal, batch.manifest_json, readKey));
      for (const row of document.rows) if (row.table === "events") keys.add(await canonicalKey(row.key));
    } catch (error) {
      if (!(error instanceof ContentStorageError && error.code === "content_missing")) throw error;
    }
  }
  return keys;
}
