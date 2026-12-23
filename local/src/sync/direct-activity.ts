import type { Db } from "../store/db.js";
import type { Mutation } from "./tables.js";
import { mutationSchema } from "./tables.js";

type DirectMutation = Mutation & { priorGrant: boolean };

/** Read the original grant-bound observation or its deletion, never a later upsert image. */
export function readDirectActivity(db: Db, grant: string, after: number, through: number,
  source?: { domain: string; grantCut: number }): DirectMutation[] {
  return db.prepare<{ seq: number; entity_key: string; row_json: string | null; before_json: string | null; prior_grant: number;
    operation: "upsert" | "delete" }, [string, number, number, string | null, number]>(`
    SELECT j.seq, j.entity_key, j.row_json, NULL AS before_json, 0 AS prior_grant, j.operation FROM direct_activity d
    JOIN sync_journal j ON j.seq=d.journal_seq
    WHERE d.grant_key=?1 AND j.seq>max(?2,?5) AND j.seq<=?3
    UNION ALL
    SELECT j.seq, j.entity_key, NULL, original.row_json, d.grant_key<>?1, j.operation FROM direct_activity_deletions d
    JOIN sync_journal original ON original.seq=d.original_seq
    JOIN sync_journal j ON j.seq=(SELECT min(del.seq) FROM sync_journal del
      WHERE del.table_name='events' AND del.entity_key=original.entity_key AND del.seq>original.seq AND del.operation='delete')
    WHERE (d.grant_key=?1 OR (?4 IS NOT NULL AND EXISTS (
      SELECT 1 FROM meta, json_each(meta.value,'$.counting.kinds') allowed
      WHERE meta.key=d.grant_key AND json_extract(meta.value,'$.sourceDomain')=?4
        AND original.seq<=?2 AND allowed.value=json_extract(original.row_json,'$.kind')
        AND json_extract(original.row_json,'$.ts')>=json_extract(meta.value,'$.counting.fromMs'))))
      AND j.seq>?2 AND j.seq<=?3
    ORDER BY seq LIMIT 100`).all(grant, after, through, source?.domain ?? null, source?.grantCut ?? 0).map(row =>
      ({ ...mutationSchema.parse({ table: "events", key: row.entity_key, revision: row.seq,
        sourceOrder: row.operation === "delete" ? null : row.seq, operation: row.operation,
        beforeValues: row.before_json === null ? null : JSON.parse(row.before_json),
        values: row.row_json === null ? null : JSON.parse(row.row_json) }), priorGrant: row.prior_grant === 1 }));
}
