// SPDX-License-Identifier: AGPL-3.0-only
// 새 읽기 색인(skill_read_events)을 보존 원본에서 채운다. 예약 실행이 조금씩 나눠 하고, 원본을 모두 읽은 출처만
// 완료로 표시한다. 만료된 원본은 어차피 세지 않으므로 건너뛴다. 읽을 수 없는 단위는 'failed:' 표시를 남기고
// 나머지를 계속 채운다. 표시가 남은 출처는 완료가 아니며, 새 단위가 없을 때 한 회에 하나씩 다시 읽어 본다.
import { z } from "zod";
import { migrationPageSchema } from "../../../shared/activity-sync.ts";
import { ContentConsentError } from "./content-consent.ts";
import { ContentStorageError } from "./content-keys.ts";
import type { ContentEnv } from "./content-env.ts";
import { deviceGrants } from "./content-retention.ts";
import { readBatchContent } from "./content-service.ts";
import { exportMigration, MigrationError } from "./migrations.ts";
import { skillReadIndexStatements } from "./skill-usage.ts";
import type { IngestPrincipal, StreamIdentity } from "./types.ts";

const UNITS_PER_TICK = 20;
const sourceSchema = z.object({ account_id: z.string(), generation: z.number(), device_id: z.string(), source_domain: z.string() });
const unitSchema = z.object({ unit: z.string(), batch_id: z.string().nullable(), snapshot_id: z.string().nullable(),
  page_json: z.string().nullable(), consent_version: z.number().nullable() });
const SOURCE = "account_id=?1 AND generation=?2 AND device_id=?3 AND source_domain=?4";

export async function fillSkillReadIndex(env: ContentEnv): Promise<void> {
  if (env.ACTIVITY_INGEST_ENABLED !== "true") return;
  const sources = await env.ACTIVITY.prepare(`SELECT account_id,generation,device_id,source_domain
    FROM skill_read_sources WHERE completed_at IS NULL ORDER BY attempts LIMIT 4`).all();
  // 읽기에 실패한 출처에서 이미 처리한 단위도 한 회 상한에 들어가야 하므로 함께 줄인다.
  const budget = { left: UNITS_PER_TICK };
  for (const raw of sources.results) {
    if (budget.left <= 0) return;
    const source = sourceSchema.parse(raw);
    const identity = [source.account_id, source.generation, source.device_id, source.source_domain] as const;
    // 실패한 출처가 다른 출처를 막지 않게 시도 횟수를 먼저 올린다.
    // 이 값은 채우는 동안 과거 스냅샷이 들어왔는지 알아보는 표식이기도 하다.
    const started = await env.ACTIVITY.prepare(`UPDATE skill_read_sources SET attempts=attempts+1 WHERE ${SOURCE}
      RETURNING attempts`).bind(...identity).first<number>("attempts");
    try {
      await fillSource(env, source, budget, started);
    } catch (error) {
      logFailure(source, error);
    }
  }
}

function logFailure(source: z.infer<typeof sourceSchema>, error: unknown, unit?: string) {
  console.error("skill-read fill failed", JSON.stringify({ device: source.device_id.slice(0, 6),
    sourceDomain: source.source_domain, unit, error: error instanceof Error ? error.name : "unknown",
    code: (error as { code?: unknown } | null)?.code }));
}

/** 다시 읽어도 같은 결과가 나는 실패. 그 밖의 실패(저장소·DB·키 장애)는 표시 없이 다음 회에 다시 읽는다. */
const unreadable = (error: unknown) => error instanceof MigrationError || error instanceof ContentConsentError ||
  error instanceof z.ZodError || error instanceof SyntaxError ||
  error instanceof ContentStorageError && (error.code === "content_missing" || error.code === "content_conflict");

/** 지워졌거나 보존 기간이 지난 스냅샷 페이지. 페이지 검증은 이를 누락으로 보므로 보고서와 같은 규칙으로 먼저 거른다. */
async function pageExpired(env: ContentEnv, principal: IngestPrincipal, sourceDomain: string,
  batchId: string, consentVersion: number) {
  const chunks = await env.ACTIVITY.prepare(`SELECT MIN(created_at) AS created,
      MAX(state IN ('purging','purged')) AS purged FROM content_uploads
    WHERE account_id=? AND generation=? AND device_id=? AND source_domain=? AND batch_id=?`)
    .bind(principal.accountId, principal.generation, principal.deviceId, sourceDomain, batchId)
    .first<{ created: number | null; purged: number | null }>();
  if (chunks?.purged === 1) return true;
  const expiry = (await deviceGrants(env, principal)).expiry(consentVersion, chunks?.created ?? null);
  // 0은 업로드 기록이나 동의가 없는 것이지 기간이 지난 것이 아니다.
  return expiry > 0 && expiry <= Date.now();
}

async function fillSource(env: ContentEnv, source: z.infer<typeof sourceSchema>, budget: { left: number },
  started: number | null): Promise<void> {
  const identity = [source.account_id, source.generation, source.device_id, source.source_domain] as const;
  const stream = { accountId: source.account_id, generation: source.generation,
    deviceId: source.device_id, sourceDomain: source.source_domain } as unknown as StreamIdentity;
  const principal = { kind: "device", accountId: source.account_id, deviceId: source.device_id,
    generation: source.generation, shardId: "activity-00", scopes: ["activity:read"] } as unknown as IngestPrincipal;
  const units = `(
      SELECT 'batch:'||batch_id AS unit, batch_id, NULL AS snapshot_id, NULL AS page_json, NULL AS consent_version
        FROM content_manifests WHERE ${SOURCE}
      UNION ALL
      SELECT 'snapshot:'||p.snapshot_id||':'||p.page_index, p.batch_id, p.snapshot_id, p.page_json,
          json_extract(r.begin_json,'$.consentVersion')
        FROM migration_pages p JOIN migration_runs r USING (account_id,generation,device_id,source_domain,snapshot_id)
        WHERE r.account_id=?1 AND r.generation=?2 AND r.device_id=?3 AND r.source_domain=?4 AND r.state='complete'
    ) q`;
  const marked = (unit: string) => `EXISTS (SELECT 1 FROM skill_read_units WHERE ${SOURCE} AND unit=${unit})`;
  const pending = z.array(unitSchema).parse((await env.ACTIVITY.prepare(`SELECT * FROM ${units}
      WHERE NOT ${marked("q.unit")} AND NOT ${marked("'failed:'||q.unit")} LIMIT ?5`)
    .bind(...identity, budget.left + 1).all()).results);
  let now = pending.slice(0, budget.left);
  const done = pending.length <= budget.left;
  if (pending.length === 0) {
    now = z.array(unitSchema).parse((await env.ACTIVITY.prepare(`SELECT * FROM ${units}
        WHERE ${marked("'failed:'||q.unit")} ORDER BY random() LIMIT 1`).bind(...identity).all()).results);
  }
  // 남은 단위가 없는 출처도 조회를 썼으므로 1로 센다.
  if (now.length === 0) budget.left--;
  const save = (unit: string) => env.ACTIVITY.prepare(`INSERT OR IGNORE INTO skill_read_units
    (account_id,generation,device_id,source_domain,unit) VALUES (?,?,?,?,?)`).bind(...identity, unit);
  for (const item of now) {
    budget.left--;
    let statements: D1PreparedStatement[] = [];
    try {
      let rows;
      if (item.snapshot_id === null) {
        rows = (await readBatchContent(env, principal, { sourceDomain: source.source_domain, batchId: item.batch_id! })).rows;
      } else {
        if (await pageExpired(env, principal, source.source_domain, item.batch_id!, item.consent_version!)) {
          throw new ContentStorageError("content_expired", 409);
        }
        const page = migrationPageSchema.parse(JSON.parse(item.page_json!));
        const exported = await exportMigration(env, principal, { deviceId: source.device_id,
          sourceDomain: source.source_domain, generation: source.generation,
          snapshotId: item.snapshot_id, page: page.index });
        if (exported.document === null) throw new ContentStorageError("content_missing", 409);
        rows = exported.document.rows;
      }
      statements = skillReadIndexStatements(env.ACTIVITY, stream, rows);
    } catch (error) {
      if (!(error instanceof ContentStorageError && error.code === "content_expired")) {
        if (!unreadable(error)) throw error;
        logFailure(source, error, item.unit);
        await save(`failed:${item.unit}`).run();
        continue;
      }
    }
    await env.ACTIVITY.batch([...statements, save(item.unit), env.ACTIVITY.prepare(
      `DELETE FROM skill_read_units WHERE ${SOURCE} AND unit=?5`).bind(...identity, `failed:${item.unit}`)]);
  }
  if (done) {
    await env.ACTIVITY.prepare(`UPDATE skill_read_sources SET completed_at=?5 WHERE ${SOURCE} AND attempts=?6
        AND NOT EXISTS (SELECT 1 FROM skill_read_units WHERE ${SOURCE} AND unit LIKE 'failed:%')`)
      .bind(...identity, Date.now(), started).run();
  }
}
