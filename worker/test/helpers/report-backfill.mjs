// Synthetic history of IYEN-452: 13,546 events, 1,129 sessions and 339 skill loads in 479 snapshot pages of one
// backfill. No recorded data. Deterministic apart from `now`, which keeps the records inside the reports' windows.
import assert from "node:assert/strict";
import { ref, snapshot } from "./activity-reports.mjs";

export const SESSIONS = 1129, EVENTS = 13_546, LOADS = 339, PAGES = 479, PARTS = 8;
export const SKILL = "skill://team/synthetic/SKILL.md";
/** Brings the `data_json` of all events to about 112 MB. */
const PADDING = "x".repeat(8100);
const ALL = { fromMs: -8_640_000_000_000_000, toMs: 8_640_000_000_000_000 };
const DAY = 86_400_000;
const row = (table, id, values) => ({ table, key: JSON.stringify([id]), revision: 5, operation: "upsert", sourceOrder: 1, values });

export function history(now) {
  const sessions = Array.from({ length: SESSIONS }, (_, n) => row("sessions", `session-${n}`, {
    id: `session-${n}`, runtime: "codex", runtime_session_id: `session-${n}`, conversation_id: `session-${n}`,
    client_name: null, cwd: "/p", started_at: now - 20 * DAY + n * 1000, ended_at: null, first_prompt: `prompt ${n}`,
    end_orders_json: "{}",
  }));
  const every = Math.floor(EVENTS / LOADS);
  const events = Array.from({ length: EVENTS }, (_, n) => {
    const session = n % SESSIONS, load = n % every === 0 && n / every < LOADS;
    const kind = load ? "load" : ["tool_call", "llm_call", "tool_call", "prompt", "search", "tool_call"][n % 6];
    return row("events", `event-${String(n).padStart(5, "0")}`, {
      id: `event-${String(n).padStart(5, "0")}`, ts: now - 20 * DAY + session * 1000 + Math.floor(n / SESSIONS) + 1, kind,
      source: kind === "load" || kind === "search" ? "mcp" : "otel", session_id: `session-${session}`,
      attribution_method: "session_id", attribution_reason: null, runtime: "codex", trace_id: null, load_id: null,
      skill_uri: load ? SKILL : null, text: kind === "prompt" ? `ask ${n}` : null, text_length: null, text_digest: null,
      data_json: JSON.stringify({ toolName: "shell", success: true, output: PADDING }), tool_use_id: null, turn_key: null,
      call_id: null, span_id: null, source_key: null, recording_orders_json: "{}",
    });
  });
  // Each session is followed by its events, so that every page carries about the same number of bytes.
  return sessions.flatMap((session, n) => [session, ...events.filter((_, index) => index % SESSIONS === n)]);
}

/** Splits the rows into `pages` pages of nearly equal size and `parts` parts of consecutive pages. */
export function paginate(rows, pages, parts) {
  const page = n => rows.slice(Math.floor(n * rows.length / pages), Math.floor((n + 1) * rows.length / pages));
  return Array.from({ length: parts }, (_, part) => Array.from(
    { length: Math.floor((part + 1) * pages / parts) - Math.floor(part * pages / parts) },
    (_, n) => ({ schemaVersion: 2, rows: page(Math.floor(part * pages / parts) + n) })));
}

/** Uploads the parts through the migration actions, as one backfill group on top of an empty baseline. */
export async function publishParts(f, parts) {
  let first;
  for (const [index, documents] of parts.entries()) {
    const migration = await snapshot(f, documents, {
      cut: 5, purpose: "backfill", snapshotId: index === 0 ? "history" : `history.${index}`,
      backfill: { version: 1, snapshotId: "history", journalCut: 5 }, projectId: "device:device-a", range: ALL,
      ...(parts.length > 1 ? { part: { index, count: parts.length } } : {}),
    });
    await f.consent(migration.begin, { scope: { deviceId: "device-a", projectIds: ["device:device-a"], rootIds: [] } });
    assert.equal((await f.send("begin", migration.begin)).status, 200);
    for (let page = 0; page < documents.length; page++) assert.equal((await migration.stage(page)).status, 200);
    const done = await f.send("complete", ref(migration.begin));
    assert.equal(done.status, 200, JSON.stringify(done.body));
    first ??= migration.begin;
  }
  return first;
}
