import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import test from "node:test";
import { distImport } from "./_helpers.mjs";
import { fixture, grant } from "./helpers/sync-cloud.mjs";

const { runCloudStep } = await distImport("sync/cloud.js");
const { prepareCloudSnapshot } = await distImport("sync/cloud-prepare.js");
const { journalHead } = await distImport("sync/journal.js");
const { atomicCloudJson } = await distImport("sync/cloud-connection.js");
const { createStore } = await distImport("store/index.js");

test("historical backfill interleaves with live CDC and cannot reset its acknowledged cursor", async t => {
  const f = await fixture(t);
  f.db.prepare("INSERT INTO sessions(id,runtime,started_at,first_prompt) VALUES('old','codex',100,?)")
    .run("old raw".repeat(50000));
  await f.setConsent(grant(null));
  const step = options => runCloudStep(f.home, f.source, { fetcher: f.fetcher, ...options });
  assert.equal((await step()).phase, "queued");
  assert.equal((await step()).phase, "queued");
  assert.equal((await step()).phase, "caught-up");
  const prepared = await prepareCloudSnapshot(f.home, f.source);
  await f.setConsent(grant(prepared, { version: 2 }));
  assert.equal((await step()).phase, "queued"); // The browser's explicit historical grant schedules it.
  for (let index = 0; index < 6; index++) {
    f.db.prepare("INSERT INTO sessions(id,runtime,started_at,first_prompt) VALUES(?,'codex',?,'live')")
      .run(`new-${index}`, 2000 + index);
    assert.equal((await step()).phase, "queued");
  }
  const staged = await f.remote.rows("SELECT state FROM migration_runs WHERE purpose='backfill'");
  assert.equal(staged[0].state, "staging");
  const live = (await f.remote.rows("SELECT sequence,journal_through FROM device_streams"))[0];
  assert.ok(live.sequence >= 5);
  assert.ok(live.journal_through > prepared.cut);
  for (let units = 0; units < 130; units++) {
    const progress = await step();
    if (progress.phase !== "queued") {
      assert.equal(progress.phase, "caught-up", JSON.stringify(progress));
      break;
    }
    assert.notEqual(units, 129, "bounded backfill failed to drain");
  }
  const published = (await f.remote.rows(`SELECT state,cursor_sequence,cursor_through
    FROM migration_runs WHERE purpose='backfill'`))[0];
  assert.equal(published.state, "complete");
  assert.ok(published.cursor_sequence >= live.sequence);
  assert.ok(published.cursor_through >= live.journal_through);
  const final = (await f.remote.rows("SELECT sequence,journal_through FROM device_streams"))[0];
  assert.equal(final.journal_through, journalHead(f.db).cut);
  assert.equal((await step({ backfill: true })).phase, "caught-up");
  assert.deepEqual((await f.remote.rows("SELECT sequence,journal_through FROM device_streams"))[0], final);
});

for (const committed of [false, true]) test(`reapproval resumes with an obsolete backfill (committed=${committed})`, async t => {
  const f = await fixture(t);
  const step = options => runCloudStep(f.home, f.source, { fetcher: f.fetcher, ...options });
  const store = createStore(f.db);
  const sessionId = store.upsertSession({ runtime: "codex", runtimeSessionId: "backfill-reapproval" }, 500);
  const append = (id, ts) => assert.equal(store.append({ id, ts, kind: "search", source: "mcp",
    ref: { runtime: "codex" }, data: {} }, { sessionId, method: "runtime_id" }, store.directActivityGrant()), true);
  append("old-search", 750);
  await f.setConsent(grant(null));
  assert.equal((await step()).phase, "queued");
  assert.equal((await step()).phase, "queued");
  assert.equal((await step()).phase, "caught-up");
  const remoteCursor = () => f.remote.rows("SELECT sequence,journal_through FROM device_streams");
  const baseline = await remoteCursor();

  const prepared = await prepareCloudSnapshot(f.home, f.source);
  await f.setConsent(grant(prepared, { version: 2, grantedAtMs: 1500 }));
  if (committed) f.loseNextReceipt("/v1/activity/migrations/complete");
  const unavailable = (fetcher, path) => (url, init) => new URL(url).pathname === path
    ? Promise.reject(new TypeError("offline")) : fetcher(url, init);
  const interrupted = committed ? f.fetcher : unavailable(f.fetcher, "/v1/activity/migrations/complete");
  let progress;
  for (let turn = 0; turn < 6; turn++) {
    progress = await step({ fetcher: interrupted });
    if (progress.phase !== "queued") break;
  }
  assert.equal(progress.phase, "retry");
  const snapshot = () => f.remote.rows("SELECT snapshot_id,state FROM migration_runs WHERE purpose='backfill'");
  const oldRemote = [{ snapshot_id: prepared.snapshotId, state: committed ? "complete" : "staging" }];
  assert.deepEqual(await snapshot(), oldRemote);
  const previousFacts = await f.remote.rows("SELECT entity_key FROM event_facts ORDER BY entity_key");
  if (!committed) assert.deepEqual(previousFacts, []);
  assert.deepEqual(await remoteCursor(), baseline);
  const pending = () => {
    using spool = new Database(join(f.home, "cloud", "spool.sqlite"));
    return spool.query("SELECT payload FROM sync_outbox WHERE stream_id GLOB 'cloud-migration:*'").get();
  };
  const oldCopy = pending();
  assert.ok(oldCopy?.payload.includes(prepared.snapshotId));

  await f.setConsent(grant(null, { version: 3, grantedAtMs: 2500 }));
  atomicCloudJson(f.home, "connection.json", { ...f.connection, instanceId: randomUUID() });
  const before = f.calls.length;
  assert.equal((await step({ resume: true, fetcher: unavailable(f.fetcher, "/v1/activity/export") })).phase, "retry");
  assert.deepEqual(pending(), oldCopy);
  const mismatch = async (url, init) => {
    const response = await f.fetcher(url, init);
    if (new URL(url).pathname !== "/v1/activity/export") return response;
    const page = await response.json();
    return Response.json({ ...page, head: { ...page.head, journalThrough: page.head.journalThrough + 1 } });
  };
  assert.equal((await step({ resume: true, fetcher: mismatch })).code, "consent_pending_boundary_unverified");
  assert.deepEqual(pending(), oldCopy);
  assert.equal((await step({ resume: true })).phase, "caught-up");
  assert.equal(pending(), null);
  assert.deepEqual(await remoteCursor(), baseline);
  append("new-search", 3000);
  assert.equal((await step()).phase, "queued");
  assert.equal((await step()).phase, "caught-up");
  assert.equal(f.calls.slice(before).some(call => call.path.startsWith("/v1/activity/migrations/") ||
    call.body?.includes(prepared.snapshotId)), false);
  assert.deepEqual(await snapshot(), oldRemote);
  assert.deepEqual(await f.remote.rows("SELECT entity_key FROM event_facts ORDER BY entity_key"),
    [{ entity_key: "new-search" }, ...previousFacts]);
  assert.deepEqual(f.db.query("SELECT id FROM events ORDER BY id").all(),
    [{ id: "new-search" }, { id: "old-search" }]);
});
