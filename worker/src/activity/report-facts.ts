import type { ContentRow } from "../../../shared/activity-content.ts";
import type { ActivityQuery } from "../../../shared/activity-query.ts";
import { ReportError } from "./report-types.ts";

/** An isolate has 128 MB; the rest is for code, documents in flight and the report itself. */
const MAX_HELD_BYTES = 72 * 1024 * 1024;
/** Object, key and number overhead of one row, measured on V8. */
const ROW_BYTES = 600;

function heldBytes(row: ContentRow): number {
  let bytes = ROW_BYTES;
  for (const value of Object.values(row.values ?? {})) {
    // V8 stores a string in one byte per character only when all of it is Latin-1.
    if (typeof value === "string") bytes += /[^\u0000-\u00ff]/.test(value) ? value.length * 2 : value.length;
  }
  return bytes;
}

/**
 * The latest version of each row. A session query holds only the rows it can read: its own session row,
 * its own events, loads not yet attributed to any session, and every row of the other tables. Each version
 * is still seen: one that moves an event to another session removes the version held before.
 */
export function factSet(query: ActivityQuery) {
  const sessionId = query.kind === "trace" || query.kind === "session-report" ? query.sessionId : null;
  const facts = new Map<string, ContentRow>();
  let held = 0;
  const readable = ({ table, values }: ContentRow) => {
    if (sessionId === null || values === null) return true;
    if (table === "sessions") return values.id === sessionId;
    return table !== "events" || values.session_id === sessionId || values.session_id === "unattributed";
  };
  return {
    apply(row: ContentRow) {
      const key = `${row.table}\0${row.key}`, previous = facts.get(key);
      if (previous !== undefined) held -= heldBytes(previous);
      if (row.operation === "delete" || !readable(row)) {
        facts.delete(key);
        return;
      }
      facts.set(key, row);
      held += heldBytes(row);
      if (held > MAX_HELD_BYTES) throw new ReportError("report_pressure");
    },
    rows: () => [...facts.values()],
  };
}
