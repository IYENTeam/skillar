import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { publish, query, runtime } from "./helpers/activity-reports.mjs";
import { BATCHES_PER_SESSION, fixture, measured, seed, smallBatch } from "./helpers/report-scale.mjs";

const document = rows => ({ schemaVersion: 2, rows });
const row = (table, key, revision, values) => ({ table, key: JSON.stringify(key), revision,
  operation: values === null ? "delete" : "upsert", sourceOrder: revision, values });
const clock = row("recording_clock", [1], 1, { singleton: 1, domain: "original-domain", position: 0 });
const sessionReport = sessionId => ({ kind: "session-report", sessionId, automated: "include" });
const events = value => [...value.payload.tree.turns.flatMap(turn => turn.events), ...value.payload.tree.unassignedEvents]
  .map(event => event.id).sort();
/** The status a waiting page gets once the Workflow has ended. */
async function settled(f, request) {
  const reference = { deviceId: request.deviceId, sourceDomain: request.sourceDomain, generation: request.generation, jobId: request.requestId };
  for (let attempt = 0; attempt < 100; attempt++) {
    const { body } = await f.api("/v1/activity/reports/status", reference);
    if (body.pending === false) return body;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  return assert.fail("the report never ended");
}

test("a report over 1,000 batches stays inside the default platform limits", { timeout: 180000 }, async t => {
  const total = 1000, f = await fixture(t), begin = await publish(f, [document([clock])]);
  const end = await seed(f, begin, total);
  await runtime(f, end, {});
  const trace = await measured(f, end, { kind: "trace", sessionId: "session-10" });
  assert.equal(trace.outcome.state, "complete", JSON.stringify(trace));
  assert.equal(trace.value.payload.length, BATCHES_PER_SESSION * 3);
  // One object per batch; everything else may not grow with each batch.
  assert.ok(trace.calls.calls < total + 150, JSON.stringify(trace.calls));
  assert.ok(trace.calls.queries < 200, JSON.stringify(trace.calls));
  const report = await measured(f, end, sessionReport("session-10"));
  assert.equal(events(report.value).length, BATCHES_PER_SESSION * 3);
  assert.equal(report.value.payload.tree.id, "session-10");
  assert.equal("expired" in report.value.coverage, false);
  const list = await measured(f, end, { kind: "sessions", filter: { automated: "include" } });
  assert.equal(list.value.payload.length, total / BATCHES_PER_SESSION);
});

test("a session query sees every later change to its rows", { timeout: 60000 }, async t => {
  const f = await fixture(t), begin = await publish(f, [document([clock])]), now = Date.now();
  const base = smallBatch(0, 1, now, 1), pick = (id, revision, changes) => {
    const found = base.find(item => item.key === JSON.stringify([id]));
    return { ...found, revision, sourceOrder: revision, values: { ...found.values, ...changes } };
  };
  const other = (revision, changes = {}) => row("sessions", ["other"], revision,
    { ...base[0].values, id: "other", runtime_session_id: "other", conversation_id: "other", ...changes });
  const load = (id, revision, session, reason) => pick("event-0-0", revision, { id, kind: "load", source: "mcp", session_id: session,
    attribution_reason: reason, load_id: id, call_id: null, skill_uri: "skill://team/a/SKILL.md", data_json: "{}" });
  const steps = [
    revision => [pick("session-0", revision, {}), other(revision), pick("event-0-0", revision, {}), pick("event-0-1", revision, {})],
    // Moved to another session, then deleted, moved in, and a first prompt that arrives late.
    revision => [pick("event-0-0", revision, { session_id: "other" }), row("events", ["event-0-1"], revision, null)],
    revision => [{ ...pick("event-0-2", revision, { id: "moved-in", session_id: "other" }), key: JSON.stringify(["moved-in"]) }],
    revision => [{ ...pick("event-0-2", revision, { id: "moved-in" }), key: JSON.stringify(["moved-in"]) },
      pick("session-0", revision, { first_prompt: "late" })],
    revision => [{ ...load("lost", revision, "unattributed", "ambiguous"), key: JSON.stringify(["lost"]) },
      row("load_candidates", ["lost", "session-0"], revision, { load_id: "lost", session_id: "session-0", ts: now })],
    revision => [row("otel_spans", ["trace", "late"], revision, { ...base[4].values, name: "codex.turn_input", span_id: "late", conversation_id: null,
      call_id: "call-0-2", turn_key: "turn-late" })],
  ];
  const end = await seed(f, begin, steps.length, (index, revision) => steps[index](revision));
  await runtime(f, end, {});
  const report = await measured(f, end, sessionReport("session-0"));
  assert.equal(report.outcome.state, "complete", JSON.stringify(report.outcome));
  assert.deepEqual(events(report.value), ["moved-in"]);
  assert.equal(report.value.payload.unattributedLoads.count, 1);
  assert.deepEqual(report.value.payload.tree.turns.map(turn => turn.id), ["turn-late"]);
  const there = await measured(f, end, sessionReport("other"));
  assert.deepEqual(events(there.value), ["event-0-0"]);
  const list = await measured(f, end, { kind: "sessions", filter: { automated: "include" } });
  assert.equal(list.value.payload.find(item => item.id === "session-0").firstPrompt, "late");
});

test("a changed or missing batch fails instead of leaving a gap", { timeout: 60000 }, async t => {
  const f = await fixture(t), begin = await publish(f, [document([clock])]);
  const end = await seed(f, begin, 8);
  await runtime(f, end, {});
  const [stored] = await f.rows("SELECT object_key FROM content_uploads WHERE batch_id='scale-4'");
  const [other] = await f.rows("SELECT object_key FROM content_uploads WHERE batch_id='scale-5'");
  const bytes = await (await f.bucket.get(stored.object_key)).arrayBuffer();
  await f.bucket.put(stored.object_key, await (await f.bucket.get(other.object_key)).arrayBuffer());
  // Each check asks for a report of its own: the same request would join the one before.
  const state = async tz => {
    const request = query(end, { kind: "trace", sessionId: "session-0" }, { tz });
    // The first attempt decides; the Workflow would only repeat it.
    const attempted = Promise.race([f.finished(request.requestId).then(value => value.state),
      new Promise(resolve => setTimeout(resolve, 2500, "failed attempt"))]);
    await f.api("/v1/activity/query", request);
    return attempted;
  };
  assert.equal(await state("UTC"), "failed attempt");
  await f.bucket.put(stored.object_key, bytes);
  assert.equal(await state("Asia/Seoul"), "complete");
  await f.db.prepare("UPDATE ingest_receipts SET payload_hash=? WHERE batch_id='scale-4'").bind("0".repeat(64)).run();
  assert.equal(await state("Europe/Paris"), "failed attempt");
});

test("a source with more objects than one run may read fails at once with the reason", { timeout: 60000 }, async t => {
  const f = await fixture(t), begin = await publish(f, [document([clock])]);
  const end = await seed(f, begin, 2);
  await runtime(f, end, {});
  await f.db.prepare(`INSERT INTO content_uploads (account_id,generation,device_id,source_domain,batch_id,chunk_index,revision,
      plaintext_hash,bytes,scope_hash,object_key,key_version,state,created_at)
    WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<9000)
    SELECT account_id,generation,device_id,source_domain,batch_id,i,revision,plaintext_hash,bytes,scope_hash,
      object_key||i,key_version,'stored',created_at FROM content_uploads,n WHERE batch_id='scale-1'`).run();
  const report = await measured(f, end, sessionReport("session-0"));
  assert.deepEqual([report.outcome.state, report.outcome.error], ["failed", "report_pressure"]);
  assert.equal(report.calls.gets <= 4, true, JSON.stringify(report.calls));
});

test("the platform's call limit is not met again by useless retries", { timeout: 60000 }, async t => {
  const f = await fixture(t, { limit: 40 }), begin = await publish(f, [document([clock])]);
  const end = await seed(f, begin, 60);
  await runtime(f, end, {});
  const request = query(end, { kind: "trace", sessionId: "session-0" }), finished = f.finished(request.requestId);
  assert.equal((await f.api("/v1/activity/query", request)).status, 202);
  assert.equal((await finished).state, "errored");
  assert.deepEqual(await f.rows("SELECT state,error_code,lease_fence FROM report_jobs"),
    [{ state: "running", error_code: null, lease_fence: 1 }]);
  // The spent invocation cannot store the reason; the next status request does, from the Workflow's own error.
  const status = await settled(f, request);
  assert.deepEqual([status.state, status.pending, status.error], ["failed", false, "report_pressure"]);
  assert.deepEqual(await f.rows("SELECT state,error_code,lease_until FROM report_jobs"),
    [{ state: "failed", error_code: "report_pressure", lease_until: 0 }]);
});

test("the calls that write the result count towards the limit", { timeout: 120000 }, async t => {
  const f = await fixture(t), begin = await publish(f, [document([clock])]), now = Date.now();
  // Two sessions over the same batches: one result fits into a single part, the other needs many.
  const end = await seed(f, begin, 24, (index, revision) => smallBatch(index < 4 ? 0 : 50, revision, now, 100, "x".repeat(index < 4 ? 10 : 30_000))
    .map(item => item.table === "events" ? { ...item, key: JSON.stringify([`${index}-${item.key}`]), values: { ...item.values, id: `${index}-${item.values.id}` } } : item));
  await runtime(f, end, {});
  const small = await measured(f, end, { kind: "trace", sessionId: "session-0" });
  const large = await measured(f, end, { kind: "trace", sessionId: "session-1" });
  assert.deepEqual([small.outcome.state, large.outcome.state], ["complete", "complete"]);
  const parts = large.calls.puts - small.calls.puts;
  assert.ok(parts >= 10, JSON.stringify(large.calls));
  assert.ok((large.calls.calls - small.calls.calls) / parts < 2.5, JSON.stringify(large.calls));
  // Same source, now with so many recorded objects that 30 calls are left: enough for the small result only.
  await f.db.prepare(`INSERT INTO content_uploads (account_id,generation,device_id,source_domain,batch_id,chunk_index,revision,
      plaintext_hash,bytes,scope_hash,object_key,key_version,state,created_at)
    WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<8921)
    SELECT account_id,generation,device_id,source_domain,batch_id,i,revision,plaintext_hash,bytes,scope_hash,
      object_key||i,key_version,'stored',created_at FROM content_uploads,n WHERE batch_id='scale-1'`).run();
  const again = { tz: "Asia/Seoul" };
  const fits = await measured(f, end, { kind: "trace", sessionId: "session-0" }, again);
  assert.equal(fits.outcome.state, "complete", JSON.stringify(fits.outcome));
  const tooLarge = await measured(f, end, { kind: "trace", sessionId: "session-1" }, again);
  assert.deepEqual([tooLarge.outcome.state, tooLarge.outcome.error], ["failed", "report_pressure"]);
});

test("holding only a session's rows gives the same reports as holding every row", async () => {
  const bundle = await build({
    stdin: { contents: `export { factSet } from "./src/activity/report-facts.ts"; export { executeReport } from "./src/activity/report-execute.ts";`,
      resolveDir: fileURLToPath(new URL("..", import.meta.url)), loader: "ts" },
    bundle: true, write: false, format: "esm", platform: "node",
  });
  const { factSet, executeReport } = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`);
  let state = 7;
  const next = size => (state = (state * 48271) % 2147483647) % size, any = list => list[next(list.length)];
  const context = { capturedAtMs: 1000, activeRequests: [], tz: "UTC", ingest: { accepted: 0, rejected: 0, dropped: 0 } };
  const sessions = ["a", "b", "c"], maybe = value => next(2) ? value : null;
  const change = revision => {
    const id = String(next(12)), turn = maybe(`t${next(4)}`), call = maybe(`k${next(6)}`), span = `p${next(8)}`;
    switch (next(6)) {
      case 0: { const session = any(sessions); return row("sessions", [session], revision, next(12) === 0 ? null : { id: session, runtime: "codex",
        runtime_session_id: session, conversation_id: maybe(`v-${session}`), client_name: null, cwd: null, started_at: next(100), ended_at: null,
        first_prompt: null, end_orders_json: "{}" }); }
      case 1: return row("otel_spans", ["x", span], revision, next(10) === 0 ? null : { trace_id: "x", span_id: span, parent_span_id: null,
        name: any(["codex.turn_input", "tool"]), runtime: "codex", conversation_id: maybe(any(["a", "b", "v-a", "v-c"])), turn_key: turn, call_id: call,
        start_ms: next(500), end_ms: 500, received_at: 500, recording_orders_json: "{}" });
      case 2: return row("load_candidates", [id, "a"], revision, next(8) === 0 ? null : { load_id: id, session_id: any(sessions), ts: next(500) });
      case 3: return row("loads", [`l${id}`], revision, { load_id: `l${id}`, trace_id: null, uri: `skill://s/${next(3)}/SKILL.md`,
        manifest_digest: `sha256:${revision}`, resources_json: "[]", created_at: next(500) });
      default: return row("events", [id], revision, next(8) === 0 ? null : { id, ts: next(500), kind: any(["prompt", "load", "load", "tool_call", "search"]),
        source: any(["mcp", "otel"]), session_id: any([...sessions, "unattributed"]), attribution_method: "session_id",
        attribution_reason: "ambiguous", runtime: "codex", trace_id: null, load_id: `l${id}`, skill_uri: maybe(`skill://s/${next(3)}/SKILL.md`),
        text: maybe("text"), text_length: null, text_digest: null, data_json: JSON.stringify({ otelTraceId: "x" }), tool_use_id: null,
        turn_key: turn, call_id: call, span_id: maybe(span), source_key: null, recording_orders_json: "{}" });
    }
  };
  let reports = 0, turns = 0, pending = 0;
  for (let round = 0; round < 150; round++) {
    const changes = Array.from({ length: 20 + next(120) }, (_, index) => change(index + 1));
    const all = factSet({ kind: "stats", filter: {} });
    for (const item of changes) all.apply(item);
    for (const sessionId of sessions) for (const selection of [{ kind: "trace", sessionId }, sessionReport(sessionId)]) {
      const own = factSet(selection);
      for (const item of changes) own.apply(item);
      const run = facts => {
        try { return executeReport({ query: selection, tz: "UTC" }, facts.rows(), context, 1000); }
        catch (error) { return { error: error.code }; }
      };
      const expected = run(all), actual = run(own);
      assert.deepEqual(actual, expected);
      assert.ok(own.rows().length <= all.rows().length);
      if (expected.error === undefined) reports++;
      turns += expected.tree?.turns.length ?? 0;
      pending += expected.unattributedLoads?.count ?? 0;
    }
  }
  // The comparison is only worth something when the reports had content.
  assert.ok(reports > 500 && turns > 100 && pending > 5, JSON.stringify({ reports, turns, pending }));
});

test("a source-wide report with too much content fails with the reason, a session report does not", async () => {
  const bundle = await build({
    stdin: { contents: `export { factSet } from "./src/activity/report-facts.ts";`,
      resolveDir: fileURLToPath(new URL("..", import.meta.url)), loader: "ts" },
    bundle: true, write: false, format: "esm", platform: "node",
  });
  const { factSet } = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`);
  const text = "x".repeat(1024 * 1024), events = Array.from({ length: 80 }, (_, index) =>
    row("events", [index], index + 1, { id: String(index), session_id: `s${index}`, text }));
  const fill = selection => { const facts = factSet(selection); for (const item of events) facts.apply(item); return facts.rows().length; };
  assert.throws(() => fill({ kind: "stats", filter: {} }), { code: "report_pressure" });
  assert.equal(fill({ kind: "trace", sessionId: "s5" }), 1);
  // Replacing one row many times holds it once.
  const same = factSet({ kind: "stats", filter: {} });
  for (const item of events) same.apply({ ...item, key: "one" });
  assert.equal(same.rows().length, 1);
});
