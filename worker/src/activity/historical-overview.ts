import { z } from "zod";
import { accountIdSchema } from "../../../shared/activity-schema.ts";
import { migrationBeginSchema } from "../../../shared/activity-sync.ts";
import { exportMigration } from "./migrations.ts";
import { sessionReplayStatements } from "./skill-usage.ts";
import type { ContentEnv } from "./content-env.ts";
import type { IngestPrincipal } from "./types.ts";

// A page is complete only once its facts and receipt committed together.
const pendingPage = `NOT EXISTS (SELECT 1 FROM session_index_batches i
  WHERE (i.account_id,i.generation,i.device_id,i.source_domain)=
        (p.account_id,p.generation,p.device_id,p.source_domain)
    AND i.batch_id='snapshot:'||p.snapshot_id||':'||p.page_index)
  AND NOT EXISTS (SELECT 1 FROM json_each(p.page_json,'$.chunks') part
    WHERE NOT EXISTS (SELECT 1 FROM content_uploads u
      WHERE (u.account_id,u.generation,u.device_id,u.source_domain,u.batch_id)=
            (p.account_id,p.generation,p.device_id,p.source_domain,p.batch_id)
        AND u.chunk_index=json_extract(part.value,'$.index') AND u.state IN ('stored','committed')))`;

const pending = `FROM migration_runs r JOIN tenant_fences f USING (account_id,generation)
  WHERE f.state='active' AND r.state='complete'
    AND json_type(r.begin_json,'$.backfill')='object'
    AND json_extract(r.begin_json,'$.counts.events')>0
    AND EXISTS (SELECT 1 FROM migration_pages p
      WHERE (p.account_id,p.generation,p.device_id,p.source_domain,p.snapshot_id)=
            (r.account_id,r.generation,r.device_id,r.source_domain,r.snapshot_id)
        AND ${pendingPage})`;

export const pendingHistoricalOverviewSql = `SELECT 1 ${pending}
  AND r.account_id=? AND r.generation=? AND r.device_id=? AND r.source_domain=?
  AND json_extract(r.begin_json,'$.projectId')=? AND json_extract(r.begin_json,'$.rootId') IS ?
  AND json_extract(r.begin_json,'$.range.fromMs')<=?
  AND json_extract(r.begin_json,'$.range.toMs')>? LIMIT 1`;

// Keep a publication cursor after projection so a poll can observe a snapshot
// even if its entire pending interval occurred between two reads.
export const historicalOverviewRevisionSql = `SELECT MAX(r.change_seq) AS revision FROM migration_runs r
  WHERE r.account_id=? AND r.generation=? AND r.device_id=? AND r.source_domain=?
    AND r.state='complete' AND json_type(r.begin_json,'$.backfill')='object'
    AND json_extract(r.begin_json,'$.counts.events')>0
    AND NOT EXISTS (SELECT 1 FROM migration_pages p
      WHERE (p.account_id,p.generation,p.device_id,p.source_domain,p.snapshot_id)=
            (r.account_id,r.generation,r.device_id,r.source_domain,r.snapshot_id)
        AND NOT EXISTS (SELECT 1 FROM session_index_batches i
          WHERE (i.account_id,i.generation,i.device_id,i.source_domain)=
                (p.account_id,p.generation,p.device_id,p.source_domain)
            AND i.batch_id='snapshot:'||p.snapshot_id||':'||p.page_index))
    AND json_extract(r.begin_json,'$.projectId')=? AND json_extract(r.begin_json,'$.rootId') IS ?
    AND json_extract(r.begin_json,'$.range.fromMs')<=?
    AND json_extract(r.begin_json,'$.range.toMs')>?`;

/** Account-level status only; revoked source content stays inaccessible. */
export async function hasRevokedHistoricalActivity(env: ContentEnv, accountId: string, generation: number,
    revokedDeviceIds: readonly string[], { fromMs, toMs }: { fromMs: number; toMs: number }): Promise<boolean> {
  for (let offset = 0; offset < revokedDeviceIds.length; offset += 90) {
    const ids = revokedDeviceIds.slice(offset, offset + 90);
    const row = await env.ACTIVITY.prepare(`SELECT 1 ${pending}
      AND r.account_id=? AND r.generation=? AND r.device_id IN (${ids.map(() => "?").join(",")})
      AND json_extract(r.begin_json,'$.range.fromMs')<=?
      AND json_extract(r.begin_json,'$.range.toMs')>? LIMIT 1`)
      .bind(accountId, generation, ...ids, toMs, fromMs).first();
    if (row !== null) return true;
  }
  return false;
}

const candidateSchema = z.object({ account_id: accountIdSchema, begin_json: z.string(), attempts: z.number() });

export async function projectPendingHistoricalOverviews(env: ContentEnv): Promise<void> {
  if (env.ACTIVITY_INGEST_ENABLED !== "true") return;
  const candidates = await env.ACTIVITY.prepare(`SELECT r.account_id,r.begin_json,
    (SELECT o.attempts FROM dispatch_outbox o WHERE
      (o.account_id,o.generation,o.device_id,o.source_domain,o.batch_id)=
      (r.account_id,r.generation,r.device_id,r.source_domain,'migration:'||r.snapshot_id)) AS attempts
    ${pending} AND NOT EXISTS (SELECT 1 FROM historical_projection_blocks b
      WHERE (b.account_id,b.generation,b.device_id)=(r.account_id,r.generation,r.device_id))
    ORDER BY attempts,r.change_seq,r.account_id,r.snapshot_id LIMIT 4`).all();
  for (const candidate of candidates.results) {
    const parsed = candidateSchema.safeParse(candidate);
    if (!parsed.success) continue;
    const { account_id: accountId, begin_json, attempts } = parsed.data;
    try {
      const begin = migrationBeginSchema.parse(JSON.parse(begin_json));
      const { deviceId, sourceDomain, generation, snapshotId } = begin;
      const identity = [accountId, generation, deviceId, sourceDomain];
      // Compare-and-swap the attempt before reading content, so overlapping ticks
      // cannot claim the same selection. Page projection itself is idempotent.
      const claimed = await env.ACTIVITY.prepare(`UPDATE dispatch_outbox SET attempts=attempts+1
        WHERE account_id=? AND generation=? AND device_id=? AND source_domain=? AND batch_id=? AND attempts=?`)
        .bind(...identity, `migration:${snapshotId}`, attempts).run();
      if (claimed.meta.changes !== 1) continue;
      const principal: IngestPrincipal = { kind: "device", accountId, deviceId, generation,
        shardId: "activity-00", scopes: ["activity:read"] };
      const pages = await env.ACTIVITY.prepare(`SELECT p.page_index FROM migration_pages p
        WHERE p.account_id=? AND p.generation=? AND p.device_id=? AND p.source_domain=? AND p.snapshot_id=?
          AND ${pendingPage}
        ORDER BY p.page_index LIMIT 4`).bind(...identity, snapshotId).all<{ page_index: number }>();
      for (const { page_index: page } of pages.results) {
        const exported = await exportMigration(env, principal, { deviceId, sourceDomain, generation, snapshotId, page });
        if (exported.document === null) break;
        const applied = await env.ACTIVITY.batch(sessionReplayStatements(env.ACTIVITY, {
          accountId, generation, deviceId, sourceDomain, batchId: `snapshot:${snapshotId}:${page}`,
        }, exported.document.rows, "session_skill_reads_backfill", "historical"));
        if (applied.at(-1)?.meta.changes !== 1) break;
      }
    } catch (error) {
      // Another snapshot must still run when one grant, object, or write fails.
      console.warn("historical overview projection deferred", error instanceof Error ? error.name : "unknown");
    }
  }
}
