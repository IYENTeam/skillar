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
const other = "skill://private/22222222-2222-4222-8222-222222222222/SKILL.md";
// Without the history grant the client publishes an empty baseline; `publish` otherwise declares that grant.
const live = f => publish(f, [document([])], { backfill: null });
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
  const begin = await live(f);
  await ingest(f, begin, [
    event("a1", "searched", now - 9 * MINUTE, "search"),
    event("b1", "read", now - 8 * MINUTE, "read_file", { runtime: "unknown" }),
    event("b2", "read", now - 7 * MINUTE, "load", { runtime: "claude-code" }),
    event("b3", "read", now - 6 * MINUTE, "load", { runtime: "claude-code", skill_uri: other }),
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

  // The skills screen counts reads and reading sessions per skill from these traces.
  const reads = {};
  for (const id of listed.keys()) {
    for (const step of await run(f, begin, { kind: "trace", sessionId: id })) {
      if (step.kind !== "load") continue;
      (reads[step.detail.uri] ??= []).push(id);
    }
  }
  const counted = Object.fromEntries(Object.entries(reads).map(([skill, ids]) =>
    [skill, { reads: ids.length, sessions: [...new Set(ids)].sort() }]));
  assert.deepEqual(counted, {
    [uri]: { reads: 3, sessions: ["nameless", "read", "unattributed"] },
    [other]: { reads: 1, sessions: ["read"] },
  });

  for (const [id, name] of [["searched", "codex"], ["read", "claude-code"], ["nameless", "unknown"], ["unattributed", "codex"]]) {
    const report = await run(f, begin, { kind: "session-report", sessionId: id, automated: "exclude" });
    assert.equal(report.runtime, name, id);
  }
  assert.equal((await run(f, begin, { kind: "stats" })).automatedSessions, 0);
});

for (const [source, publishSource, listedIds] of [
  ["an event-only source", live, ["direct", "full"]],
  // With the history grant a missing session row is not made up.
  ["a history source", f => publish(f, [document([clock])]), ["full"]],
]) {
  test(`beside session rows, ${source} lists no session twice`, { timeout: 60000 }, async t => {
    const f = await fixture(t), now = Date.now();
    const begin = await publishSource(f);
    await ingest(f, begin, [
      session("full", now - 20 * MINUTE, 2),
      event("f1", "full", now - 19 * MINUTE, "load"),
      event("d1", "direct", now - 5 * MINUTE, "load"),
      event("u1", "unattributed", now - 4 * MINUTE, "load"),
      // A hook event means the session had a row of its own, which is gone.
      event("h1", "lost", now - 3 * MINUTE, "prompt", { source: "hook", text: "typed", text_length: 5 }),
    ]);
    await runtime(f, { ...begin, cut: 2 }, {});
    const listed = await run(f, begin, { kind: "sessions", filter: { automated: "include" } });
    assert.deepEqual(listed.map(item => item.id).sort(), listedIds);
    assert.equal(byId(listed).get("full").firstPrompt, "asked");
  });
}

const DAY = 86_400_000;
const age = (f, days, where, ...args) => f.db.prepare(`UPDATE content_uploads SET created_at=? WHERE ${where}`)
  .bind(Date.now() - days * DAY, ...args).run();


/** The first records of a session expire; one later MCP read of that session stays. */
async function expired(t, history) {
  const f = await fixture(t), now = Date.now();
  const prompt = { ...event("old", "s", now - 40 * DAY, "prompt", { source: "hook", text: "asked", text_length: 5 }),
    revision: 1, sourceOrder: 1 };
  // With the history grant they are in the baseline, without it in the first live batch.
  const begin = history ? await publish(f, [document([clock, session("s", now - 40 * DAY, 1), prompt])]) : await live(f);
  const first = history ? null : await ingest(f, begin, [event("early", "s", now - 40 * DAY, "search")]);
  await ingest(f, begin, [{ ...event("kept", "s", now - DAY, "load"), ...(history ? {} : { revision: 3, sourceOrder: 3 }) }],
    history ? {} : { from: 2, through: 3, sequence: 2 });
  await runtime(f, { ...begin, cut: history ? 2 : 3 }, {});
  if (history) await age(f, 31, "batch_id LIKE '%-page-%'");
  else await age(f, 31, "batch_id=?", first.batchId);
  const value = async selection => {
    const request = query(begin, selection), finished = f.finished(request.requestId);
    assert.equal((await f.api("/v1/activity/query", request)).status, 202);
    assert.equal((await finished).state, "complete");
    return (await result(f, request)).value;
  };
  return { value };
}

for (const [source, history, listedIds] of [
  ["a history source", true, []],
  ["an event-only source", false, ["s"]],
]) {
  test(`${source} that lost records stays marked as expired`, { timeout: 60000 }, async t => {
    const { value } = await expired(t, history);
    const report = await value({ kind: "session-report", sessionId: "s", automated: "include" });
    assert.equal(report.coverage.expired, true);
    const trace = await value({ kind: "trace", sessionId: "s" });
    assert.equal(trace.coverage.expired, true);
    assert.equal(trace.payload.length, 1);
    const list = await value({ kind: "sessions", filter: { automated: "include" } });
    assert.equal(list.coverage.expired, true);
    assert.deepEqual(list.payload.map(item => item.id), listedIds);
  });
}
