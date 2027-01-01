import type { ContentRow } from "../../../shared/activity-content.ts";
import type { ReportRequest } from "../../../shared/activity-query.ts";
import { ReportError } from "./report-types.ts";

/** Session times come from the device clock, upload times from the server clock. Allowed on top of the measured lead. */
const CLOCK_SKEW_MS = 5 * 60_000;

/** Decide whether the records lost to retention can matter to this query, and never let that pass unmarked. */
export function keptInput(
  request: ReportRequest, rows: readonly ContentRow[], expiredThroughMs: number | null,
  clock: { readonly capturedAtMs: number; readonly receivedAtMs: number },
): { readonly rows: readonly ContentRow[]; readonly expired: boolean } {
  if (expiredThroughMs === null) return { rows, expired: false };
  // A device clock that runs ahead makes a session look newer than the upload that carried its start.
  const margin = CLOCK_SKEW_MS + Math.max(0, clock.capturedAtMs - clock.receivedAtMs);
  const query = request.query, after = (ms: unknown) => typeof ms === "number" && ms > expiredThroughMs + margin;
  if (query.kind === "sessions") return { rows, expired: !after(query.filter.from) };
  if (query.kind !== "trace" && query.kind !== "session-report") return { rows, expired: true };
  const session = rows.find(row => row.table === "sessions" && row.values?.id === query.sessionId);
  // A row made from kept events cannot tell whether earlier records of its session were lost.
  if (session !== undefined && session.values?.event_only !== 1) return { rows, expired: !after(session.values?.started_at) };
  const events = rows.filter(row => row.table === "events" && row.values?.session_id === query.sessionId);
  if (events.length === 0) throw new ReportError("report_expired", 410);
  if (query.kind === "trace" || session !== undefined) return { rows, expired: true };
  // Only the lost records had the session's own row. Its kept events supply the runtime and
  // the earliest kept time; everything else stays unknown.
  const first = events.reduce((a, b) => Number(b.values?.ts) < Number(a.values?.ts) ? b : a);
  return { expired: true, rows: [...rows, {
    table: "sessions", key: JSON.stringify([query.sessionId]), revision: first.revision, operation: "upsert", sourceOrder: null,
    values: {
      id: query.sessionId, runtime: first.values?.runtime ?? "unknown", runtime_session_id: null, conversation_id: null,
      client_name: null, cwd: null, started_at: first.values?.ts ?? null, ended_at: null, first_prompt: null, end_orders_json: "{}",
    },
  }] };
}
