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

export const SKILLS = 200, REMOVED_SKILLS = 20, FLOWS = 12;
/** The session of the one workspace that has no workflow. */
export const PLAIN_SESSION = 100;
const skillUri = n => `skill://team/catalog-${String(n).padStart(3, "0")}/SKILL.md`;
/** The skills a report lists: everything `catalog` holds but the removed ones. */
export const listedSkills = () => Array.from({ length: SKILLS - REMOVED_SKILLS }, (_, n) => skillUri(n));

/**
 * IYEN-464: skill catalog and workflow rows, which the history of IYEN-452 lacks. Flow `k` has one workspace
 * and one pane, linked to `session-k`. One more workspace without a flow is linked to `PLAIN_SESSION`.
 */
export function catalog(now) {
  const skills = Array.from({ length: SKILLS }, (_, n) => row("skills", skillUri(n), {
    uri: skillUri(n), root_id: "team", name: `catalog-${n}`, description: `description ${n}`, tags_json: "[]",
    when_to_use: null, examples_json: "[]", aliases_ko_json: "[]", group_id: null, group_stage: null,
    invocation: "automatic", body_head: "b".repeat(2000), digest: `d${n}`, manifest_digest: `m${n}`,
    resources_json: "[]", mtime_ms: 1, removed_at: n < SKILLS - REMOVED_SKILLS ? null : 1,
  }));
  const workspace = (id, session, created) => [
    row("herdr_workspaces", `ws-${id}`, { id: `ws-${id}`, label: id, created_ms: created, closed_ms: null }),
    row("herdr_panes", `pane-${id}`, { id: `pane-${id}`, workspace_id: `ws-${id}`, tab_id: null, label: id, cwd: "/p",
      agent: "codex", created_ms: created, closed_ms: null, last_seen_ms: created }),
    row("pane_sessions", `link-${id}`, { pane_id: `pane-${id}`, agent: "codex", source: "reported",
      agent_session_value: `session-${session}`, session_id: `session-${session}`, first_seen_ms: created, last_seen_ms: null }),
  ];
  const started = now - 21 * DAY;
  const flows = Array.from({ length: FLOWS }, (_, k) => [
    ...workspace(`${k}`, k, started + k),
    row("flows", `flow-${k}`, { id: `flow-${k}`, workspace_id: `ws-${k}`, tab_id: null, spec_id: "spec", label: `flow ${k}`,
      registered_ms: started + k, ended_ms: null, start_event_ids_json: null, end_event_ids_json: null,
      end_sessions_json: null, end_spans_json: null, start_order_domain: null, start_order: null,
      end_order_domain: null, end_order: null }),
    row("flow_steps", `step-${k}`, { flow_id: `flow-${k}`, pane_id: `pane-${k}`, step_id: "build", registered_ms: started + k }),
  ]).flat();
  return [...skills, ...flows, ...workspace("plain", PLAIN_SESSION, started - 1),
    row("workflow_specs", "spec", { id: "spec", name: "build", version: 1, digest: "spec", created_ms: started,
      body_json: JSON.stringify({ name: "build", steps: [{ id: "build", skills: [], together: false, expectTools: [] }] }) })];
}
