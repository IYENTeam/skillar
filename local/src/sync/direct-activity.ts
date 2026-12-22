import type { Db } from "../store/db.js";
import type { Mutation } from "./tables.js";
import { mutationSchema } from "./tables.js";

/** Read the original grant-bound observation or its deletion, never a later upsert image. */
export function readDirectActivity(db: Db, grant: string, after: number, through: number): Mutation[] {
  return db.prepare<{ seq: number; entity_key: string; row_json: string | null; before_json: string | null;
    operation: "upsert" | "delete" }, [string, number, number]>(`
    SELECT j.seq, j.entity_key, j.row_json, NULL AS before_json, j.operation FROM direct_activity d
    JOIN sync_journal j ON j.seq=d.journal_seq
    WHERE d.grant_key=?1 AND j.seq>?2 AND j.seq<=?3
    UNION ALL
    SELECT j.seq, j.entity_key, NULL, original.row_json, j.operation FROM direct_activity_deletions d
    JOIN sync_journal original ON original.seq=d.original_seq
    JOIN sync_journal j ON j.seq=(SELECT min(del.seq) FROM sync_journal del
      WHERE del.table_name='events' AND del.entity_key=original.entity_key AND del.seq>original.seq AND del.operation='delete')
    WHERE d.grant_key=?1 AND j.seq>?2 AND j.seq<=?3
    ORDER BY seq LIMIT 100`).all(grant, after, through).map(row =>
      mutationSchema.parse({ table: "events", key: row.entity_key, revision: row.seq,
        sourceOrder: row.operation === "delete" ? null : row.seq, operation: row.operation,
        beforeValues: row.before_json === null ? null : JSON.parse(row.before_json),
        values: row.row_json === null ? null : JSON.parse(row.row_json) }));
}
