import type { ContentRow } from "../../../shared/activity-content.ts";
import type { ActivityQuery } from "../../../shared/activity-query.ts";

/** The only events a connection without the history grant uploads (`direct-activity`). */
const DIRECT_KINDS = new Set(["search", "load", "read_file"]);

/**
 * Such a connection sends events and never their session rows. Reports list sessions from those rows,
 * so each session known only by its direct events gets one here, for this report only. A session with
 * any other event had its own row once and stays unlisted when that row is lost.
 * `unattributed` is counted by the session index too, but beside real rows it has never been a session.
 */
export function withEventSessions(query: ActivityQuery, rows: readonly ContentRow[]): readonly ContentRow[] {
  const known = new Set<unknown>();
  const events = new Map<string, ContentRow[]>();
  for (const row of rows) {
    if (row.table === "sessions") known.add(row.values?.id);
    else if (row.table === "events" && typeof row.values?.session_id === "string") {
      const list = events.get(row.values.session_id);
      if (list === undefined) events.set(row.values.session_id, [row]); else list.push(row);
    }
  }
  // A query for one session holds no other session row, so there only the asked id is filled in.
  const asked = query.kind === "trace" || query.kind === "session-report" ? query.sessionId : null;
  const added: ContentRow[] = [];
  for (const [id, list] of events) {
    if (known.has(id) || (asked !== null ? id !== asked : id === "unattributed" && known.size > 0)) continue;
    if (!list.every(({ values }) => values?.source === "mcp" && DIRECT_KINDS.has(String(values.kind)))) continue;
    const ordered = [...list].sort((a, b) => Number(a.values?.ts) - Number(b.values?.ts));
    const first = ordered[0]!;
    // The same events the session list takes its runtime from.
    const runtime = ordered.find(({ values }) => values?.kind !== "read_file" &&
      typeof values?.runtime === "string" && values.runtime !== "unknown")?.values?.runtime;
    added.push({
      table: "sessions", key: JSON.stringify([id]), revision: first.revision, operation: "upsert", sourceOrder: null,
      values: {
        id, runtime: runtime ?? "unknown", runtime_session_id: null, conversation_id: null, client_name: null,
        cwd: null, started_at: first.values?.ts ?? null, ended_at: null, first_prompt: null, end_orders_json: "{}",
        event_only: 1,
      },
    });
  }
  return added.length === 0 ? rows : [...rows, ...added];
}
