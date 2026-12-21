import type { Db } from "../store/db.js";
import type { Mutation } from "./tables.js";
import { mutationSchema } from "./tables.js";

/** Read only the original direct observation, never a later journal image or a session row. */
export function readDirectActivity(db: Db, grant: string, after: number, through: number): Mutation[][] {
  return db.prepare<{ seq: number; entity_key: string; row_json: string }, [string, number, number]>(`
    SELECT j.seq, j.entity_key, j.row_json FROM direct_activity d
    JOIN sync_journal j ON j.seq=d.journal_seq
    WHERE d.grant_key=? AND d.journal_seq>? AND d.journal_seq<=?
    ORDER BY d.journal_seq LIMIT 100`).all(grant, after, through).map(row => {
    const event = mutationSchema.parse({ table: "events", key: row.entity_key, revision: row.seq,
      sourceOrder: row.seq, operation: "upsert", beforeValues: null, values: JSON.parse(row.row_json) });
    const id = event.values?.session_id;
    const ts = event.values?.ts;
    if (typeof id !== "string" || id === "unattributed" || typeof ts !== "number") return [event];
    return [event, {
      table: "sessions", key: JSON.stringify([id]), revision: row.seq, sourceOrder: row.seq, operation: "upsert",
      beforeValues: null, values: { id, runtime: event.values?.runtime ?? "unknown", started_at: ts },
    }];
  });
}
