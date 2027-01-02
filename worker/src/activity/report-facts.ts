import type { ContentRow } from "../../../shared/activity-content.ts";
import { parseJson } from "../../../shared/facts/base.ts";
import type { ActivityQuery } from "../../../shared/activity-query.ts";
import { ReportError } from "./report-types.ts";

/** An isolate has 128 MB; the rest is for code, documents in flight and the report itself. */
export const MAX_HELD_BYTES = 72 * 1024 * 1024;
/** Object, key and number overhead of one row, measured on V8. */
const ROW_BYTES = 600;

export function heldBytes(row: ContentRow): number {
  let bytes = ROW_BYTES;
  for (const value of Object.values(row.values ?? {})) {
    // V8 stores a string in one byte per character only when all of it is Latin-1.
    if (typeof value === "string") bytes += /[^\u0000-\u00ff]/.test(value) ? value.length * 2 : value.length;
  }
  return bytes;
}

/** These read no event text and of an event's data only the keys below: the session list and the workflow list. */
const LIST_KINDS = new Set<ActivityQuery["kind"]>(["sessions", "flow", "heatmap", "skill-week", "stats", "flows"]);
const LIST_TABLES = new Set<ContentRow["table"]>(["sessions", "events", "skills", "flows", "flow_steps", "herdr_workspaces",
  "herdr_panes", "pane_sessions", "workflow_specs", "load_candidates"]);
/** What `shared/facts` reads from `data_json` for those kinds. Tool and model calls are only counted there. */
const LIST_DATA = ["requestId", "operation", "status", "startedAt", "uri", "firstCandidateUri", "total", "candidates",
  "abstained", "query", "errorCode", "code", "tool", "resourceKind"];

/** The skill screen is the session list plus each session's trace: requests, candidates and loaded versions. */
const SCREEN_TABLES = new Set<ContentRow["table"]>([...LIST_TABLES, "loads"]);
export const SCREEN_DATA = [...LIST_DATA, "traceId", "trace_id", "loadId", "manifestDigest"];

/** The skill list is the catalog alone. */
const SKILL_TABLES = new Set<ContentRow["table"]>(["skills"]);

/** Drop what a list report never reads, so that a long history fits into memory. */
function listRow(row: ContentRow, keys: readonly string[]): ContentRow {
  if (row.table !== "events" || row.values === null) return row;
  if (row.values.kind === "tool_call" || row.values.kind === "llm_call") {
    return { ...row, values: { ...row.values, text: null, data_json: "{}" } };
  }
  const data = parseJson<Record<string, unknown> | null>(row.values.data_json, null);
  if (data === null || typeof data !== "object") return row;
  const kept = Object.fromEntries(keys.filter(key => Object.hasOwn(data, key)).map(key => [key, data[key]]));
  return { ...row, values: { ...row.values, data_json: JSON.stringify(kept) } };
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
  const screen = query.kind === "skill-screen";
  const keys = screen ? SCREEN_DATA : LIST_KINDS.has(query.kind) ? LIST_DATA : null;
  const tables = query.kind === "skills" ? SKILL_TABLES : screen ? SCREEN_TABLES : keys ? LIST_TABLES : null;
  const readable = ({ table, values }: ContentRow) => {
    if (sessionId === null || values === null) return true;
    if (table === "sessions") return values.id === sessionId;
    return table !== "events" || values.session_id === sessionId || values.session_id === "unattributed";
  };
  return {
    apply(input: ContentRow) {
      if (tables !== null && !tables.has(input.table)) return;
      const row = keys ? listRow(input, keys) : input;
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

/**
 * One pass over the source for several queries. Queries that read the same rows share a set, and all sets share the row
 * objects. A set that grows too large fails its own queries only; the pass stops when no set is left.
 */
export function factSets(queries: readonly ActivityQuery[]) {
  const keyOf = (query: ActivityQuery) =>
    query.kind === "trace" || query.kind === "session-report" ? `session\0${query.sessionId}` :
    LIST_KINDS.has(query.kind) ? "list" : query.kind === "skills" ? "skills" :
    query.kind === "skill-screen" ? "screen" : "source";
  const sets = new Map<string, ReturnType<typeof factSet> | ReportError>();
  for (const query of queries) if (!sets.has(keyOf(query))) sets.set(keyOf(query), factSet(query));
  return {
    apply(row: ContentRow) {
      let left = 0;
      for (const [key, set] of sets) {
        if (set instanceof ReportError) continue;
        try {
          set.apply(row);
          left++;
        } catch (error) {
          if (!(error instanceof ReportError)) throw error;
          sets.set(key, error);
        }
      }
      if (left === 0) throw new ReportError("report_pressure");
    },
    rows(query: ActivityQuery): ContentRow[] {
      const set = sets.get(keyOf(query));
      if (set === undefined || set instanceof ReportError) throw set ?? new ReportError("report_integrity");
      return set.rows();
    },
  };
}
