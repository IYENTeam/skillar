import assert from "node:assert/strict";
import test from "node:test";
import { fixture, ingest, publish, query, result, runtime } from "./helpers/activity-reports.mjs";

// A connection without the history grant uploads MCP search/load/read_file events and no session rows.
const MINUTE = 60_000;
const document = rows => ({ schemaVersion: 2, rows });
const row = (table, key, values, revision = 1) => ({
  table, key: JSON.stringify([key]), revision, operation: "upsert", sourceOrder: revision, values });
const clock = row("recording_clock", 1, { singleton: 1, domain: "original-domain", position: 0 });
const uri = "skill://private/11111111-1111-4111-8111-111111111111/SKILL.md";
const event = (id, sessionId, ts, kind, changes = {}) => row("events", id, {
  id, ts, kind, source: "mcp", session_id: sessionId, attribution_method: "runtime_id",
  attribution_reason: null, runtime: "codex", trace_id: null, load_id: null,
  skill_uri: kind === "load" ? uri : null, text: null, text_length: null, text_digest: null,
  data_json: kind === "search" ? JSON.stringify({ abstained: { reason: "none" } }) : "{}",
  tool_use_id: null, turn_key: null, call_id: null, span_id: null, source_key: null,
  recording_orders_json: "{}", ...changes }, 2);
const session = (id, startedAt, revision) => row("sessions", id, {
  id, runtime: "codex", runtime_session_id: id, conversation_id: null, client_name: null, cwd: null,
  started_at: startedAt, ended_at: null, first_prompt: "asked", end_orders_json: "{}" }, revision);
async function run(f, begin, selection) {
  const request = query(begin, selection), finished = f.finished(request.requestId);
  const accepted = await f.api("/v1/activity/query", request);
  assert.equal(accepted.status, 202, JSON.stringify(accepted.body));
  const outcome = await finished;
  assert.equal(outcome.state, "complete", JSON.stringify(outcome));
  return (await result(f, request)).value.payload;
}
const byId = rows => new Map(rows.map(item => [item.id, item]));

test("a source with events only lists the sessions the session index counts", { timeout: 60000 }, async t => {
  const f = await fixture(t), now = Date.now();
  const begin = await publish(f, [document([clock])]);
  await ingest(f, begin, [
    event("a1", "searched", now - 9 * MINUTE, "search"),
    event("b1", "read", now - 8 * MINUTE, "read_file", { runtime: "unknown" }),
    event("b2", "read", now - 7 * MINUTE, "load", { runtime: "claude-code" }),
    event("b3", "read", now - 6 * MINUTE, "load", { runtime: "claude-code" }),
    event("c1", "nameless", now - 5 * MINUTE, "load", { runtime: "unknown" }),
    event("u1", "unattributed", now - 4 * MINUTE, "load"),
  ]);
  await runtime(f, { ...begin, cut: 2 }, {});

  // The default filter hides automated sessions; none of these can be told to be one.
  const listed = byId(await run(f, begin, { kind: "sessions", filter: {} }));
  const indexed = await f.rows("SELECT session_id,runtime FROM session_activity");
  assert.deepEqual([...listed.keys()].sort(), indexed.map(item => item.session_id).sort());
  for (const item of indexed) assert.equal(listed.get(item.session_id).runtime, item.runtime ?? "unknown", item.session_id);
  assert.equal(listed.get("read").startedAt, now - 8 * MINUTE);
  assert.equal("firstPrompt" in listed.get("read"), false);

  let loads = 0;
  for (const id of listed.keys()) {
    loads += (await run(f, begin, { kind: "trace", sessionId: id })).filter(step => step.kind === "load").length;
  }
  assert.equal(loads, 4);

  for (const [id, name] of [["searched", "codex"], ["read", "claude-code"], ["nameless", "unknown"], ["unattributed", "codex"]]) {
    const report = await run(f, begin, { kind: "session-report", sessionId: id, automated: "exclude" });
    assert.equal(report.runtime, name, id);
  }
  assert.equal((await run(f, begin, { kind: "stats" })).automatedSessions, 0);
});

test("beside session rows, only event-only sessions are added and none twice", { timeout: 60000 }, async t => {
  const f = await fixture(t), now = Date.now();
  const begin = await publish(f, [document([clock, session("full", now - 20 * MINUTE, 1),
    { ...event("f1", "full", now - 19 * MINUTE, "load"), revision: 1, sourceOrder: 1 }])]);
  await ingest(f, begin, [
    event("d1", "direct", now - 5 * MINUTE, "load"),
    event("u1", "unattributed", now - 4 * MINUTE, "load"),
    // A hook event means the session had a row of its own, which is gone.
    event("h1", "lost", now - 3 * MINUTE, "prompt", { source: "hook", text: "typed", text_length: 5 }),
  ]);
  await runtime(f, { ...begin, cut: 2 }, {});
  const listed = await run(f, begin, { kind: "sessions", filter: { automated: "include" } });
  assert.deepEqual(listed.map(item => item.id).sort(), ["direct", "full"]);
  assert.equal(byId(listed).get("full").firstPrompt, "asked");
});
