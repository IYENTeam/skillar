import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import test from "node:test";
import { distImport } from "./_helpers.mjs";
import { fixture, grant } from "./helpers/sync-cloud.mjs";

const { runCloudStep } = await distImport("sync/cloud.js");
const { prepareCloudSnapshot } = await distImport("sync/cloud-prepare.js");
const { atomicCloudJson } = await distImport("sync/cloud-connection.js");
const { createStore } = await distImport("store/index.js");

const complete = "/v1/activity/migrations/complete";
const batches = "/v1/activity/batches";
const exportPath = "/v1/activity/export";
const unavailable = (fetcher, path) => (url, init) => new URL(url).pathname === path
  ? Promise.reject(new TypeError("offline")) : fetcher(url, init);

const cases = [
  ...["initial", "live", "backfill"].flatMap(kind => [false, true].map(committed => ({ kind, committed }))),
  { kind: "backfill + live", committed: false },
];

const mixedLabel = (kind, committed) => kind.includes("+") ? "backfill staging, live committed" : `committed=${committed}`;

for (const { kind, committed } of cases) test(`reapproval recovery: ${kind} (${mixedLabel(kind, committed)})`, async t => {
  const f = await fixture(t);
  const step = options => runCloudStep(f.home, f.source, { ...options, fetcher: options?.fetcher ?? f.fetcher });
  const drain = async options => {
    for (let turn = 0; turn < 12; turn++) {
      const progress = await step(turn === 0 ? options : { fetcher: options?.fetcher });
      if (progress.phase !== "queued") return progress;
    }
    assert.fail("sync did not settle");
  };
  const store = createStore(f.db);
  const sessionId = store.upsertSession({ runtime: "codex", runtimeSessionId: "reapproval" }, 500);
  const append = (id, ts) => assert.equal(store.append({ id, ts, kind: "search", source: "mcp",
    ref: { runtime: "codex" }, data: {} }, { sessionId, method: "runtime_id" }, store.directActivityGrant()), true);
  const backfill = kind.includes("backfill");
  const mixed = kind === "backfill + live";
  const cursor = () => f.remote.rows("SELECT sequence,journal_through FROM device_streams");
  const snapshot = () => f.remote.rows("SELECT snapshot_id,state FROM migration_runs WHERE purpose='backfill'");
  const facts = () => f.remote.rows("SELECT entity_key FROM event_facts ORDER BY entity_key");
  const sourceEvents = () => f.db.query("SELECT * FROM events ORDER BY id").all();
  const spoolPath = join(f.home, "cloud", "spool.sqlite");
  const outbox = () => {
    using spool = new Database(spoolPath);
    return spool.query("SELECT stream_id,batch_id,payload FROM sync_outbox ORDER BY stream_id").all();
  };
  const interrupt = async (path, saved) => {
    if (saved) f.loseNextReceipt(path);
    const fetcher = saved ? f.fetcher : unavailable(f.fetcher, path);
    assert.equal((await drain({ resume: true, fetcher })).phase, "retry");
  };

  if (backfill) append("old-search", 750);
  await f.setConsent(grant(null));
  if (kind === "initial") {
    assert.equal((await step()).phase, "queued");
    append("old-search", 2000);
    await interrupt(complete, committed);
    assert.equal((await cursor()).length, committed ? 1 : 0);
  } else {
    assert.equal((await drain()).phase, "caught-up");
    const [baseline] = await cursor();
    if (backfill) {
      const prepared = await prepareCloudSnapshot(f.home, f.source);
      await f.setConsent(grant(prepared, { version: 2, grantedAtMs: 1500 }));
      await interrupt(complete, committed);
      assert.deepEqual(await snapshot(), [{ snapshot_id: prepared.snapshotId, state: committed ? "complete" : "staging" }]);
    }
    if (kind === "live" || mixed) {
      append("old-live", 2000);
      // The mixed case has a staged backfill and a committed live batch whose receipt was lost.
      await interrupt(batches, mixed || committed);
      if (kind === "live") {
        using spool = new Database(spoolPath);
        spool.exec("DROP TRIGGER sync_outbox_immutable; UPDATE sync_outbox SET payload=json_remove(payload,'$.boundary')");
        assert.equal((await step({ resume: true })).code, "consent_pending_boundary_unverified");
      }
    }
    assert.equal((await cursor())[0].sequence, baseline.sequence + Number(mixed || (kind === "live" && committed)));
  }

  const previousFacts = await facts();
  assert.deepEqual(previousFacts.map(row => row.entity_key),
    mixed || (kind === "live" && committed) ? ["old-live"] : []);
  const originals = sourceEvents();
  const oldCopies = outbox();
  assert.equal(oldCopies.length, mixed ? 2 : 1);
  assert.equal(oldCopies.filter(row => row.stream_id.startsWith("cloud-migration:")).length,
    kind === "initial" || backfill ? 1 : 0);
  const oldRemoteSnapshots = await snapshot();

  await f.setConsent(grant(null, { version: backfill ? 3 : 2, grantedAtMs: 2500 }));
  atomicCloudJson(f.home, "connection.json", { ...f.connection, instanceId: randomUUID() });
  const before = f.calls.length;
  assert.equal((await step({ resume: true, fetcher: unavailable(f.fetcher, exportPath) })).phase, "retry");
  assert.deepEqual(outbox(), oldCopies);
  const mismatch = async (url, init) => {
    const response = await f.fetcher(url, init);
    if (new URL(url).pathname !== exportPath) return response;
    const page = await response.json();
    return Response.json({ ...page, head: { ...page.head, journalThrough: page.head.journalThrough + 1 } });
  };
  if (kind !== "initial" || committed) {
    assert.equal((await step({ resume: true, fetcher: mismatch })).code, "consent_pending_boundary_unverified");
    assert.deepEqual(outbox(), oldCopies);
  }
  assert.equal((await drain({ resume: true })).phase, "caught-up");
  assert.deepEqual(sourceEvents(), originals);
  assert.deepEqual(outbox(), []);
  assert.deepEqual(await facts(), previousFacts);

  append("new-search", 3000);
  assert.equal((await step()).phase, "queued");
  assert.equal((await drain()).phase, "caught-up");
  assert.deepEqual(await facts(), [{ entity_key: "new-search" }, ...previousFacts]);
  assert.deepEqual(sourceEvents().filter(row => row.id !== "new-search"), originals);
  assert.deepEqual(await snapshot(), oldRemoteSnapshots);
  const recoveryCalls = f.calls.slice(before);
  assert.equal(recoveryCalls.some(call => oldCopies.some(old => call.body?.includes(old.batch_id))), false);
  const reads = recoveryCalls.filter(call => call.path === exportPath).map(call => JSON.parse(call.body));
  assert.ok(reads.length > 0);
  assert.equal(reads.filter(read => read.afterSequence === read.throughSequence).length, reads.length);
});
