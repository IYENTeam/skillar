// SPDX-License-Identifier: AGPL-3.0-only
// 한 스냅샷에 안 들어가는 과거 기록은 같은 backfill 동의의 조각 여러 개로 올라온다.
// 읽는 쪽은 모든 조각이 완료된 묶음만, 하나의 스냅샷처럼 읽는다.
import { z } from "zod";
import { migrationBeginSchema } from "../../../shared/activity-sync.ts";
import type { MigrationBegin } from "../../../shared/activity-sync.ts";

/** SQL: migration_runs 행 r이 조각이 아니거나, 그 묶음의 조각이 모두 완료됐다. */
export const groupComplete = (r: string) => `(json_type(${r}.begin_json,'$.part') IS NULL OR
  json_extract(${r}.begin_json,'$.part.count')=(SELECT COUNT(*) FROM migration_runs g
    WHERE g.account_id=${r}.account_id AND g.generation=${r}.generation AND g.device_id=${r}.device_id
      AND g.source_domain=${r}.source_domain AND g.state='complete'
      AND json_extract(g.begin_json,'$.backfill.snapshotId')=json_extract(${r}.begin_json,'$.backfill.snapshotId')))`;

/** 완료된 묶음의 조각을 순서대로. 조각이 아니면 그 스냅샷 하나. identity는 account, generation, device, source. */
export async function snapshotMembers(
  db: D1Database, identity: readonly (string | number)[], begin: MigrationBegin,
): Promise<readonly MigrationBegin[]> {
  if (begin.part === undefined) return [begin];
  const rows = await db.prepare(`SELECT begin_json FROM migration_runs
    WHERE account_id=? AND generation=? AND device_id=? AND source_domain=? AND state='complete'
      AND json_extract(begin_json,'$.backfill.snapshotId')=?
    ORDER BY json_extract(begin_json,'$.part.index')`)
    .bind(...identity, begin.backfill?.snapshotId ?? "").all();
  return z.array(z.object({ begin_json: z.string() })).parse(rows.results)
    .map(row => migrationBeginSchema.parse(JSON.parse(row.begin_json)));
}
