// 과거 스냅샷의 스킬 사용 일별 집계. 페이지를 따로 더하지 않고 출처의 완료된 과거 스냅샷 전체에서
// skill_daily_usage_backfill을 다시 만든다. 그래서 재승인, 재실행, 이미 건수 반영이 끝난 계정에서도
// 같은 이벤트를 한 번만 센다.
import { z } from "zod";
import { accountIdSchema, deviceIdSchema, sourceDomainSchema } from "../../../shared/activity-schema.ts";
import { migrationBeginSchema, migrationPageSchema } from "../../../shared/activity-sync.ts";
import type { ContentRow } from "../../../shared/activity-content.ts";
import { canonicalKey } from "./activity-counts.ts";
import { readMigrationPage } from "./migration-pages.ts";
import {
  kstDay, pageReadable, replayGuard, skillUsageAgent, skillUsageDeltas, snapshotCovers, uncountedPage, USE_CHUNK,
} from "./skill-usage.ts";
import type { ContentEnv } from "./content-env.ts";
import type { IngestPrincipal } from "./types.ts";

/** 한 번의 실행에서 읽는 원본 페이지의 목표 상한(Worker 호출당 하위 요청 한도). 출처 하나는 나누지 않는다. */
const PAGE_BUDGET = 100;

const sourceSchema = z.object({
  account_id: accountIdSchema, generation: z.number(), device_id: deviceIdSchema, source_domain: sourceDomainSchema,
});
const pageSchema = z.object({
  snapshot_id: z.string(), begin_json: z.string(), page_json: z.string(), readable: z.number(),
});

export async function projectPendingHistoricalSkillUsage(env: ContentEnv): Promise<void> {
  if (env.ACTIVITY_INGEST_ENABLED !== "true") return;
  const sources = await env.ACTIVITY.prepare(`SELECT r.account_id,r.generation,r.device_id,r.source_domain
    FROM migration_runs r JOIN tenant_fences f USING (account_id,generation)
    JOIN migration_pages p USING (account_id,generation,device_id,source_domain,snapshot_id)
    LEFT JOIN dispatch_outbox o ON (o.account_id,o.generation,o.device_id,o.source_domain,o.batch_id)=
      (r.account_id,r.generation,r.device_id,r.source_domain,'migration:'||r.snapshot_id)
    WHERE f.state='active' AND ${uncountedPage("r", "p")} AND ${pageReadable("p")}
      AND NOT EXISTS (SELECT 1 FROM historical_projection_blocks x
        WHERE (x.account_id,x.generation,x.device_id)=(r.account_id,r.generation,r.device_id))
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

async function projectSource(env: ContentEnv, source: z.infer<typeof sourceSchema>): Promise<number> {
  const { account_id: accountId, generation, device_id: deviceId, source_domain: sourceDomain } = source;
  const identity = [accountId, generation, deviceId, sourceDomain] as const;
  const principal: IngestPrincipal = { kind: "device", accountId, deviceId, generation,
    shardId: "activity-00", scopes: ["activity:read"] };
  const stored = z.array(pageSchema).parse((await env.ACTIVITY.prepare(
    `SELECT r.snapshot_id,r.begin_json,p.page_json,${pageReadable("p")} AS readable FROM migration_runs r
      JOIN migration_pages p USING (account_id,generation,device_id,source_domain,snapshot_id)
      WHERE r.account_id=? AND r.generation=? AND r.device_id=? AND r.source_domain=?
        AND r.state='complete' AND json_type(r.begin_json,'$.backfill')='object'
        AND json_extract(r.begin_json,'$.counts.events')>0
      ORDER BY r.cut,r.change_seq,p.page_index`).bind(...identity).all()).results);
  // 뒤 스냅샷의 같은 행이 앞의 것을 대신한다.
  const events = new Map<string, ContentRow>();
  const sessions = new Map<string, ContentRow>();
  const counted: string[] = [];
  const batchIds: string[] = [];
  for (const item of stored) {
    const page = migrationPageSchema.parse(JSON.parse(item.page_json));
    batchIds.push(page.batchId);
    if (item.readable !== 1) continue;
    const begin = migrationBeginSchema.parse(JSON.parse(item.begin_json));
    for (const row of (await readMigrationPage(env, principal, begin, page, true)).rows) {
      if (row.table === "events") events.set(row.key, row);
      else if (row.table === "sessions") sessions.set(row.key, row);
    }
    counted.push(page.batchId);
  }
  const tombstones = new Map(z.array(z.object({ entity_key: z.string(), revision: z.number() })).parse(
    (await env.ACTIVITY.prepare(`SELECT entity_key,revision FROM entity_tombstones
      WHERE account_id=? AND generation=? AND device_id=? AND source_domain=? AND entity_type='event'`)
      .bind(...identity).all()).results).map(t => [JSON.stringify([t.entity_key]), t.revision]));
  for (const [key, row] of events) {
    if ((tombstones.get(key) ?? -1) >= row.revision) events.delete(key);
  }
  const deltas = skillUsageDeltas([...sessions.values(), ...events.values()]);
  const uses = await Promise.all(deltas.uses.map(async use => [await canonicalKey(use.eventKey), kstDay(use.ts),
    use.skillUri, skillUsageAgent(use, deltas.sessionClients),
    use.kind === "read" ? 1 : 0, use.kind === "read" ? 0 : 1, use.ts]));

  const { sql: fence, args: fenceArgs } = replayGuard(
    { accountId, generation, deviceId, sourceDomain }, "historical");
  // 더 새 스냅샷까지 읽은 실행이 먼저 썼으면 아무것도 덮어쓰지 않는다.
  const guard = `${fence} AND NOT EXISTS (SELECT 1 FROM migration_pages p
    JOIN skill_usage_batches h ON h.account_id=p.account_id AND h.batch_id=p.batch_id
    WHERE p.account_id=? AND p.generation=? AND p.device_id=? AND p.source_domain=?
      AND p.batch_id NOT IN (SELECT value FROM json_each(?)))`;
  const guardArgs = [...fenceArgs, ...identity, JSON.stringify(batchIds)];
  const statements = [env.ACTIVITY.prepare(`DELETE FROM skill_daily_usage_backfill
    WHERE account_id=? AND generation=? AND device_id=? AND source_domain=? AND ${guard}`)
    .bind(...identity, ...guardArgs)];
  for (let offset = 0; offset < uses.length; offset += USE_CHUNK) {
    // 평소 수집이 이미 센 이벤트는 뺀다. 쓰기와 같은 트랜잭션에서 확인해 동시에 들어온 배치와 겹치지 않는다.
    statements.push(env.ACTIVITY.prepare(`INSERT INTO skill_daily_usage_backfill
      (account_id,generation,device_id,source_domain,day,skill_id,agent,reads,exposures)
      SELECT ?,?,?,?,json_extract(u.value,'$[1]'),json_extract(u.value,'$[2]'),json_extract(u.value,'$[3]'),
        SUM(json_extract(u.value,'$[4]')),SUM(json_extract(u.value,'$[5]'))
      FROM json_each(?) u WHERE ${guard}
        AND NOT EXISTS (SELECT 1 FROM activity_count_events a
          JOIN skill_usage_batches b ON b.account_id=a.account_id AND b.batch_id=a.batch_id
          WHERE a.account_id=? AND a.generation=? AND a.device_id=? AND a.source_domain=?
            AND a.event_key=json_extract(u.value,'$[0]') AND a.partial_count=0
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
      .bind(...identity, JSON.stringify(uses.slice(offset, offset + USE_CHUNK)), ...guardArgs, ...identity));
  }
  // 읽지 못한 페이지의 영수증은 지운다. 조회가 그 누락을 알린다. 읽은 페이지의 영수증은 그대로 둬서
  // 수집 배치 영수증과의 커밋 순서(rowid)를 보존한다.
  statements.push(env.ACTIVITY.prepare(`DELETE FROM skill_usage_batches
    WHERE account_id=? AND batch_id IN (SELECT value FROM json_each(?)) AND ${guard}`)
    .bind(accountId, JSON.stringify(batchIds.filter(id => !counted.includes(id))), ...guardArgs));
  statements.push(env.ACTIVITY.prepare(`INSERT OR IGNORE INTO skill_usage_batches
    (account_id,generation,device_id,source_domain,batch_id,applied_at)
    SELECT ?,?,?,?,value,? FROM json_each(?) WHERE ${guard}`)
    .bind(...identity, Date.now(), JSON.stringify(counted), ...guardArgs));
  await env.ACTIVITY.batch(statements);
  return counted.length;
}
