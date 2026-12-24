import assert from "node:assert/strict";
import test from "node:test";
import { fixture, ingest, publish, query, result, runtime } from "./helpers/activity-reports.mjs";

const DAY = 86_400_000, MINUTE = 60_000;
const document = rows => ({ schemaVersion: 2, rows });
const row = (table, key, values, revision = 1) => ({
  table, key: JSON.stringify([key]), revision, operation: "upsert", sourceOrder: revision, values });
const clock = row("recording_clock", 1, { singleton: 1, domain: "original-domain", position: 0 });
const session = (id, startedAt, prompt, revision) => row("sessions", id, {
  id, runtime: "codex", runtime_session_id: id, conversation_id: null, client_name: null, cwd: null,
  started_at: startedAt, ended_at: null, first_prompt: prompt, end_orders_json: "{}" }, revision);
const prompt = (id, sessionId, ts, text, revision) => row("events", id, {
  id, ts, kind: "prompt", source: "hook", session_id: sessionId, attribution_method: "session_id",
  attribution_reason: null, runtime: "codex", trace_id: null, load_id: null, skill_uri: null, text,
  text_length: text.length, text_digest: null, data_json: "{}", tool_use_id: null, turn_key: null,
  call_id: null, span_id: null, source_key: null, recording_orders_json: "{}" }, revision);
const age = (f, days, where, ...args) => f.db.prepare(
  `UPDATE content_uploads SET created_at=? WHERE ${where}`).bind(Date.now() - days * DAY, ...args).run();
const ageSnapshot = (f, days) => age(f, days, "batch_id LIKE '%-page-%'");
const ageBatch = (f, days, receipt) => age(f, days, "batch_id=?", receipt.batchId);
async function run(f, begin, selection, changes) {
  const request = query(begin, selection, changes), finished = f.finished(request.requestId);
  const accepted = await f.api("/v1/activity/query", request);
  assert.equal(accepted.status, 202, JSON.stringify(accepted.body));
  const outcome = await finished;
  return { request, outcome, value: outcome.state === "complete" ? (await result(f, request)).value : undefined };
}
const sessionReport = sessionId => ({ kind: "session-report", sessionId, automated: "include" });
const events = value => [...value.payload.tree.turns.flatMap(turn => turn.events), ...value.payload.tree.unassignedEvents]
  .map(event => event.id).sort();

test("an expired snapshot is left out and the kept changes still make a marked report", { timeout: 60000 }, async t => {
  const f = await fixture(t), now = Date.now();
  const begin = await publish(f, [document([clock, session("s", now - 40 * DAY, "first"),
    prompt("old", "s", now - 40 * DAY, "first", 1)])]);
  await ingest(f, begin, [session("s", now - 40 * DAY, "updated", 2), prompt("kept", "s", now - DAY, "later", 2),
    session("new", now - DAY, "new session", 2), prompt("new-event", "new", now - DAY, "new session", 2)]);
  await runtime(f, { ...begin, cut: 2 }, {});
  // The original is gone, so any attempt to read it would fail the job.
  const [old] = await f.rows("SELECT object_key FROM content_uploads WHERE batch_id LIKE '%-page-0'");
  await f.bucket.delete(old.object_key);
  await ageSnapshot(f, 31);
  const partial = await run(f, begin, sessionReport("s"));
  assert.equal(partial.outcome.state, "complete", JSON.stringify(partial.outcome));
  assert.deepEqual(events(partial.value), ["kept"]);
  assert.equal(partial.value.payload.startedAt, now - 40 * DAY);
  assert.equal(partial.value.coverage.expired, true);
  assert.equal(partial.value.coverage.complete, false);
  assert.equal(partial.value.inputRevision.sequence, 1);
  // A session that began after the lost records were uploaded has lost nothing.
  const whole = await run(f, begin, sessionReport("new"));
  assert.deepEqual(events(whole.value), ["new-event"]);
  assert.equal("expired" in whole.value.coverage, false);
  // Totals over the source are marked, a list limited to later sessions is not.
  assert.equal((await run(f, begin, { kind: "stats" })).value.coverage.expired, true);
  const recent = await run(f, begin, { kind: "sessions", filter: { from: now - 2 * DAY, automated: "include" } });
  assert.deepEqual(recent.value.payload.map(item => item.id), ["new"]);
  assert.equal("expired" in recent.value.coverage, false);
});

test("a change to a session only the expired snapshot had is shown without inventing the session", { timeout: 60000 }, async t => {
  const f = await fixture(t), now = Date.now();
  const begin = await publish(f, [document([clock, session("s", now - 40 * DAY, "first"),
    prompt("old", "s", now - 40 * DAY, "first", 1), prompt("removed", "s", now - 40 * DAY, "gone", 1)])]);
  await ingest(f, begin, [prompt("kept", "s", now - DAY, "later", 2),
    { ...prompt("removed", "s", 0, "", 2), operation: "delete", values: null }]);
  await runtime(f, { ...begin, cut: 2 }, {});
  await ageSnapshot(f, 31);
  const report = await run(f, begin, sessionReport("s"));
  assert.equal(report.outcome.state, "complete", JSON.stringify(report.outcome));
  assert.deepEqual(events(report.value), ["kept"]);
  assert.equal(report.value.payload.runtime, "codex");
  assert.equal(report.value.payload.startedAt, now - DAY);
  assert.equal(report.value.coverage.expired, true);
  const trace = await run(f, begin, { kind: "trace", sessionId: "s" });
  assert.equal(trace.value.payload.length, 1);
  assert.equal(trace.value.coverage.expired, true);
  // The list does not count a session whose own row is lost.
  const list = await run(f, begin, { kind: "sessions", filter: { automated: "include" } });
  assert.deepEqual(list.value.payload, []);
  assert.equal(list.value.coverage.expired, true);
});

test("expired batches are left out and only the later unbroken run is applied", { timeout: 60000 }, async t => {
  const f = await fixture(t), now = Date.now();
  const begin = await publish(f, [document([clock])]);
  const first = await ingest(f, begin, [session("s", now - 40 * DAY, "first", 2), prompt("one", "s", now - 40 * DAY, "one", 2)]);
  const second = await ingest(f, begin, [prompt("two", "s", now - 35 * DAY, "two", 3)], { from: 2, through: 3, sequence: 2 });
  await ingest(f, begin, [prompt("three", "s", now - DAY, "three", 4)], { from: 3, through: 4, sequence: 3 });
  await runtime(f, { ...begin, cut: 4 }, {});
  await ageSnapshot(f, 41);
  await ageBatch(f, 40, first);
  await ageBatch(f, 35, second);
  const oldest = await run(f, begin, sessionReport("s"));
  assert.deepEqual(events(oldest.value), ["three"]);
  assert.equal(oldest.value.coverage.expired, true);
  // Batch 2 expired while batch 1 is kept: a value from before the gap may be out of date.
  await ageSnapshot(f, 2);
  await ageBatch(f, 2, first);
  // Another time zone: the same request would get the finished report.
  const gap = await run(f, begin, sessionReport("s"), { tz: "Asia/Seoul" });
  assert.deepEqual(events(gap.value), ["three"]);
  assert.equal(gap.value.coverage.expired, true);
});

test("a source or session with nothing kept fails as expired", { timeout: 60000 }, async t => {
  const f = await fixture(t), now = Date.now();
  const begin = await publish(f, [document([clock, session("gone", now - 40 * DAY, "first"),
    prompt("old", "gone", now - 40 * DAY, "first", 1)])]);
  const batch = await ingest(f, begin, [session("s", now - DAY, "kept", 2)]);
  await runtime(f, { ...begin, cut: 2 }, {});
  await ageSnapshot(f, 31);
  for (const selection of [sessionReport("gone"), { kind: "trace", sessionId: "gone" }]) {
    const { outcome } = await run(f, begin, selection);
    assert.deepEqual([outcome.state, outcome.error], ["failed", "report_expired"]);
  }
  await ageBatch(f, 31, batch);
  for (const selection of [sessionReport("s"), { kind: "stats" }]) {
    const { outcome } = await run(f, begin, selection);
    assert.deepEqual([outcome.state, outcome.error], ["failed", "report_expired"]);
  }
  assert.equal((await f.rows("SELECT count(*) n FROM report_objects WHERE role='result'"))[0].n, 0);
});

test("records about to expire are left out so a finished report stays readable", { timeout: 60000 }, async t => {
  const f = await fixture(t), now = Date.now();
  const begin = await publish(f, [document([clock, session("s", now - 40 * DAY, "first")])]);
  await ingest(f, begin, [prompt("kept", "s", now - DAY, "later", 2)]);
  await runtime(f, { ...begin, cut: 2 }, {});
  await f.db.prepare("UPDATE content_uploads SET created_at=? WHERE batch_id LIKE '%-page-%'")
    .bind(now - 30 * DAY + MINUTE).run();
  const report = await run(f, begin, sessionReport("s"));
  assert.deepEqual(events(report.value), ["kept"]);
  assert.equal(report.value.coverage.expired, true);
  const [job] = await f.rows("SELECT expires_at FROM report_jobs");
  assert.ok(job.expires_at > now + DAY);
});

test("nothing expired keeps the report bytes unchanged", { timeout: 60000 }, async t => {
  const f = await fixture(t), now = Date.now();
  const begin = await publish(f, [document([clock, session("s", now - 40 * DAY, "first")]),
    document([prompt("old", "s", now - 40 * DAY, "first", 1), prompt("removed", "s", now - 40 * DAY, "x", 1)])]);
  await ingest(f, begin, [session("s", now - 40 * DAY, "updated", 2), prompt("kept", "s", now - DAY, "later", 2),
    { ...prompt("removed", "s", 0, "", 2), operation: "delete", values: null }]);
  await runtime(f, { ...begin, cut: 2 }, {});
  await ageSnapshot(f, 29);
  const report = await run(f, begin, sessionReport("s"));
  assert.deepEqual(events(report.value), ["kept", "old"]);
  assert.equal(report.value.payload.startedAt, now - 40 * DAY);
  assert.deepEqual(report.value.coverage, { complete: true, fromMs: -8_640_000_000_000_000, toMs: 8_640_000_000_000_000 });
  assert.deepEqual(Object.keys(report.value), ["generatedAt", "inputRevision", "analysisVersion", "coverage",
    "sourceCapturedAt", "sourceReceivedAt", "pending", "payload"]);
});

test("a new request after an expired failure makes a new job", { timeout: 60000 }, async t => {
  const f = await fixture(t), now = Date.now();
  const begin = await publish(f, [document([clock, session("s", now - 40 * DAY, "first")])]);
  await ingest(f, begin, [prompt("kept", "s", now - DAY, "later", 2)]);
  await runtime(f, { ...begin, cut: 2 }, {});
  await ageSnapshot(f, 31);
  const before = await run(f, begin, sessionReport("s"));
  // The row as the previous version left it in production.
  await f.db.prepare(`UPDATE report_jobs SET state='failed',error_code='report_expired',
    result_chunks=NULL,result_bytes=NULL,result_hash=NULL WHERE job_id=?`).bind(before.request.requestId).run();
  const after = await run(f, begin, sessionReport("s"));
  assert.equal(after.outcome.state, "complete", JSON.stringify(after.outcome));
  assert.notEqual(after.request.requestId, before.request.requestId);
  const jobs = await f.rows("SELECT job_id,state FROM report_jobs ORDER BY created_at");
  assert.deepEqual(jobs.map(job => job.state).sort(), ["complete", "failed"]);
});

test("an expired batch sent under a narrower consent is left out, a kept one still blocks", { timeout: 60000 }, async t => {
  const f = await fixture(t), now = Date.now();
  const begin = await publish(f, [document([clock])]);
  const narrow = await ingest(f, begin, [session("s", now - 40 * DAY, "first", 2)]);
  await ingest(f, begin, [prompt("kept", "s", now - DAY, "later", 3)], { from: 2, through: 3, sequence: 2 });
  await runtime(f, { ...begin, cut: 3 }, {});
  await f.accounts.prepare(`INSERT INTO device_consents SELECT account_id,device_id,generation,7,
    json_set(consent_json,'$.version',7,'$.contentKinds',json('["prompt"]')),0 FROM device_consents WHERE version=1`).run();
  await f.accounts.prepare(`INSERT INTO device_consents SELECT account_id,device_id,generation,8,
    json_set(consent_json,'$.version',8),0 FROM device_consents WHERE version=1`).run();
  await f.db.prepare("UPDATE ingest_receipts SET metadata_json=json_set(metadata_json,'$.consentVersion',7) WHERE batch_id=?")
    .bind(narrow.batchId).run();
  const current = { ...begin, consentVersion: 8 };
  assert.equal((await run(f, current, sessionReport("s"))).outcome.error, "source_gap");
  await ageSnapshot(f, 41);
  await ageBatch(f, 40, narrow);
  const report = await run(f, current, sessionReport("s"));
  assert.equal(report.outcome.state, "complete", JSON.stringify(report.outcome));
  assert.deepEqual(events(report.value), ["kept"]);
  assert.equal(report.value.coverage.expired, true);
});

test("a device clock that runs ahead cannot hide the lost start of a session", { timeout: 60000 }, async t => {
  const f = await fixture(t), now = Date.now(), ahead = 20 * MINUTE;
  const begin = await publish(f, [document([clock, prompt("old", "s", now - 31 * DAY + 10 * MINUTE, "first", 1)])]);
  await ingest(f, begin, [session("s", now - 31 * DAY + 10 * MINUTE, "first", 2), prompt("kept", "s", now - DAY, "later", 2)]);
  await runtime(f, { ...begin, cut: 2 }, { capturedAtMs: now + ahead });
  await ageSnapshot(f, 31);
  const report = await run(f, begin, sessionReport("s"));
  assert.deepEqual(events(report.value), ["kept"]);
  assert.equal(report.value.coverage.expired, true);
});
