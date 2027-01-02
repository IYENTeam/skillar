import assert from "node:assert/strict";
import test from "node:test";
import { fixture, publish, query, result, runtime } from "./helpers/activity-reports.mjs";

const DAY = 86_400_000;
const clock = { table: "recording_clock", key: JSON.stringify([1]), revision: 1, operation: "upsert", sourceOrder: 1,
  values: { singleton: 1, domain: "original-domain", position: 0 } };
const source = async t => {
  const f = await fixture(t), begin = await publish(f, [{ schemaVersion: 2, rows: [clock] }]);
  return { f, begin };
};
const ask = (f, begin) => f.api("/v1/activity/query", query(begin, { kind: "stats" }));
// Receipts cannot be changed, so the clock moves past the retention period instead.
const expireAll = async f => assert.equal((await f.send("setClock", { now: Date.now() + 31 * DAY })).status, 200);
const purge = (f, where, ...args) => f.db.prepare(`UPDATE content_uploads SET state='purged' WHERE ${where}`).bind(...args).run();

test("a source that never uploaded a runtime context is still waiting", { timeout: 60000 }, async t => {
  const { f, begin } = await source(t);
  const answer = await ask(f, begin);
  assert.deepEqual([answer.status, answer.body.error], [503, "report_pending"]);
});

test("records past the retention period are said to be expired", { timeout: 60000 }, async t => {
  const { f, begin } = await source(t);
  await runtime(f, begin, {});
  await expireAll(f);
  const answer = await ask(f, begin);
  assert.deepEqual([answer.status, answer.body.error], [410, "report_expired"]);
});

test("deleted originals are said to be removed", { timeout: 60000 }, async t => {
  const { f, begin } = await source(t);
  await runtime(f, begin, {});
  await purge(f, "batch_id IN (SELECT batch_id FROM runtime_contexts)");
  const answer = await ask(f, begin);
  assert.deepEqual([answer.status, answer.body.error], [410, "report_removed"]);
});

test("when only the newest upload was deleted the report is made from what is left", { timeout: 60000 }, async t => {
  const { f, begin } = await source(t);
  await runtime(f, begin, {});
  const newest = await runtime(f, begin, {}, 2);
  await purge(f, "batch_id IN (SELECT batch_id FROM runtime_contexts WHERE sequence=2)");
  const request = query(begin, { kind: "stats" }), finished = f.finished(request.requestId);
  const answer = await f.api("/v1/activity/query", request);
  assert.equal(answer.status, 202, JSON.stringify([newest, answer.body]));
  assert.equal((await finished).state, "complete");
  // Made from the older snapshot, and not called out of date for the deleted one.
  assert.equal((await result(f, request)).status.inputRevision.runtimeSequence, 1);
});

test("a new upload after everything was deleted makes a report again", { timeout: 60000 }, async t => {
  const { f, begin } = await source(t);
  await runtime(f, begin, {});
  await purge(f, "batch_id IN (SELECT batch_id FROM runtime_contexts)");
  assert.equal((await ask(f, begin)).status, 410);
  await runtime(f, begin, {}, 2);
  const request = query(begin, { kind: "stats" }), finished = f.finished(request.requestId);
  assert.equal((await f.api("/v1/activity/query", request)).status, 202);
  assert.equal((await finished).state, "complete");
});
