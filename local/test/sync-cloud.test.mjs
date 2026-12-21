import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { distImport } from "./_helpers.mjs";
import { fixture, grant } from "./helpers/sync-cloud.mjs";

const { runCloudStep, pauseCloud } = await distImport("sync/cloud.js");
const { prepareCloudSnapshot } = await distImport("sync/cloud-prepare.js");
const { journalHead } = await distImport("sync/journal.js");
const { CloudBlobs } = await distImport("sync/cloud-blobs.js");
const { liveStream } = await distImport("sync/cloud-jobs.js");
const { restoreCloud } = await distImport("sync/cloud-restore.js");
const { rollbackCloud } = await distImport("sync/cloud-rollback.js");
const { openDb } = await distImport("store/db.js");
const { readRows } = await distImport("sync/restore-rows.js");

for (const expired of [false, true]) test(`lost receipt body resumes identical pending bytes (expired=${expired})`, async t => {
  const f = await fixture(t);
  let now = Date.now(), interrupted = false;
  t.mock.method(Date, "now", () => now);
  t.mock.method(Math, "random", () => 0);
  await f.setConsent(grant(null));
  const fetcher = async (url, init) => {
    const response = await f.fetcher(url, init);
    if (!interrupted && new URL(url).pathname === "/v1/activity/batches") {
      interrupted = true;
      assert.equal(response.status, 200);
      await response.body.cancel();
      return new Response(new ReadableStream({
        start(controller) { controller.enqueue(new TextEncoder().encode('{"batchId":')); },
        pull(controller) { controller.error(new TypeError("terminated")); },
      }));
    }
    return response;
  };
  const step = () => runCloudStep(f.home, f.source, { fetcher });
  assert.equal((await step()).phase, "queued");
  assert.equal((await step()).phase, "queued");
  const baseline = journalHead(f.db);
  f.db.prepare("INSERT INTO sessions(id,runtime,started_at,first_prompt) VALUES('new','codex',2000,'body loss')").run();
  const progress = await step();
  assert.equal(progress.phase, "retry");
  assert.equal(progress.code, "network_unavailable");
  let spool = new CloudBlobs(join(f.home, "cloud", "spool.sqlite"));
  const stream = liveStream(f.connection.instanceId, baseline.sourceDomain);
  const pending = spool.pending(stream);
  assert.ok(pending);
  assert.equal(spool.cursor(stream).ack_cut, 0);
  spool.close();
  const calls = f.calls.length;
  assert.equal((await step()).phase, "retry");
  assert.equal(f.calls.length, calls);
  if (expired) {
    const chunks = await f.remote.rows("SELECT object_key FROM content_uploads WHERE batch_id=?", pending.batch_id);
    assert.ok(chunks.length > 0);
    await f.remote.db.prepare("UPDATE content_uploads SET state='purged',created_at=? WHERE batch_id=?")
      .bind(Date.now() - 31 * 86_400_000, pending.batch_id).run();
    await f.remote.bucket.delete(chunks.map(row => row.object_key));
  }
  now = progress.retryAtMs; // Advance the clock to the scheduler's exact signal, without a delay.
  assert.equal((await step()).acknowledgedCut, journalHead(f.db).cut);
  const sent = f.calls.filter(call => call.path === "/v1/activity/batches");
  assert.equal(sent.length, 2);
  assert.equal(sent[0].body, sent[1].body);
  assert.equal((await f.remote.rows("SELECT count(*) n FROM ingest_receipts"))[0].n, 1);
  spool = new CloudBlobs(join(f.home, "cloud", "spool.sqlite"));
  assert.equal(spool.pending(stream), null);
  assert.equal(spool.cursor(stream).ack_sequence, pending.sequence);
  spool.close();
  if (expired) {
    f.db.prepare("INSERT INTO sessions(id,runtime,started_at) VALUES('after-expiry','codex',3000)").run();
    assert.equal((await step()).acknowledgedCut, journalHead(f.db).cut);
    assert.equal((await f.remote.rows("SELECT count(*) n FROM ingest_receipts"))[0].n, 2);
  }
});

test("connection alone, metadata mode, and disabled ingestion never serialize source rows", async t => {
  const f = await fixture(t);
  f.db.prepare("INSERT INTO sessions(id,runtime,started_at,first_prompt) VALUES('s','codex',1,'LOCAL ONLY')").run();
  const before = journalHead(f.db);
  const step = () => runCloudStep(f.home, f.source, { fetcher: f.fetcher });
  assert.equal((await step()).phase, "local-only");
  const { contentKinds, serverProcessingAcknowledged, ...metadata } = grant(null);
  await f.setConsent({ ...metadata, mode: "metadata" });
  assert.equal((await step()).phase, "metadata-only");
  await f.setConsent(grant(null));
  f.setEnabled(false);
  assert.equal((await step()).phase, "disabled");
  assert.deepEqual(journalHead(f.db), before);
  assert.equal(f.calls.every(call => call.path === "/v1/devices/self"), true);
  assert.deepEqual(await f.remote.rows("SELECT * FROM content_uploads"), []);
});

test("expired chunks without a committed CDC receipt never advance the connector cursor", async t => {
  const f = await fixture(t);
  await f.setConsent(grant(null));
  const step = options => runCloudStep(f.home, f.source, { fetcher: f.fetcher, ...options });
  assert.equal((await step()).phase, "queued");
  assert.equal((await step()).phase, "queued");
  const baseline = journalHead(f.db);
  f.db.prepare("INSERT INTO sessions(id,runtime,started_at) VALUES('pending','codex',2000)").run();
  f.loseNextReceipt("/v1/activity/chunks");
  assert.equal((await step()).phase, "retry");
  const stream = liveStream(f.connection.instanceId, baseline.sourceDomain);
  let spool = new CloudBlobs(join(f.home, "cloud", "spool.sqlite"));
  const pending = spool.pending(stream);
  assert.ok(pending);
  spool.close();
  await f.remote.db.prepare("UPDATE content_uploads SET state='purged',created_at=? WHERE batch_id=?")
    .bind(Date.now() - 31 * 86_400_000, pending.batch_id).run();
  const progress = await step({ resume: true });
  assert.equal(progress.phase, "quarantine");
  assert.equal(progress.code, "content_expired");
  assert.equal((await f.remote.rows("SELECT count(*) n FROM ingest_receipts"))[0].n, 0);
  spool = new CloudBlobs(join(f.home, "cloud", "spool.sqlite"));
  assert.equal(spool.pending(stream).batch_id, pending.batch_id);
  assert.equal(spool.cursor(stream).ack_cut, 0);
  spool.close();
});

test("snapshot checkpoint, concurrent CDC, lost final ACK and restart preserve exact accepted bytes", async t => {
  const f = await fixture(t);
  const prompt = `Unicode 한글 🧪\n${"raw prompt\n".repeat(30000)}`;
  f.db.prepare("INSERT INTO sessions(id,runtime,started_at,first_prompt) VALUES('s','codex',100,?)").run(prompt);
  const prepared = await prepareCloudSnapshot(f.home, f.source);
  await f.setConsent(grant(prepared));
  const step = options => runCloudStep(f.home, f.source, { fetcher: f.fetcher, ...options });
  assert.equal((await step()).phase, "queued"); // One staged page, not a snapshot ACK.
  let spool = new CloudBlobs(join(f.home, "cloud", "spool.sqlite"));
  const streamId = liveStream(f.connection.instanceId, prepared.sourceDomain);
  assert.equal(spool.cursor(streamId), null);
  spool.close();
  f.db.prepare("UPDATE sessions SET first_prompt='changed after cut' WHERE id='s'").run();
  f.loseNextReceipt("/v1/activity/migrations/complete");
  let progress;
  for (let units = 0; units < 129; units++) {
    progress = await step();
    if (progress.phase !== "queued") break;
  }
  assert.equal(progress.phase, "retry");
  assert.equal((await f.remote.rows("SELECT state FROM migration_runs"))[0].state, "complete");
  assert.equal((await step({ resume: true })).acknowledgedCut, prepared.cut);
  f.loseNextReceipt("/v1/activity/batches");
  assert.equal((await step()).phase, "retry");
  const finalRequests = f.calls.filter(call => call.path === "/v1/activity/batches");
  assert.equal(finalRequests.length, 1);
  spool = new CloudBlobs(join(f.home, "cloud", "spool.sqlite"));
  const pending = spool.pending(streamId);
  assert.ok(pending);
  assert.equal(spool.cursor(streamId).ack_cut, prepared.cut);
  spool.close();
  assert.equal((await step({ resume: true })).acknowledgedCut, journalHead(f.db).cut);
  const replay = f.calls.filter(call => call.path === "/v1/activity/batches");
  assert.equal(replay[0].body, replay[1].body);
  assert.equal((await f.remote.rows("SELECT * FROM ingest_receipts")).length, 1);
  const batch = JSON.parse(replay[0].body);
  const restored = await f.remote.send("readCdc", {
    sourceDomain: prepared.sourceDomain, batchId: batch.batchId,
  });
  assert.equal(restored.status, 200);
  assert.equal(restored.body.rows.find(row => row.table === "sessions").values.first_prompt, "changed after cut");
  const baseline = await f.remote.send("export", {
    deviceId: "device-a", generation: 1, sourceDomain: prepared.sourceDomain,
    snapshotId: prepared.snapshotId, page: 0,
  });
  assert.equal(baseline.body.document.rows.find(row => row.table === "sessions").values.first_prompt, prompt);
  assert.equal((await step()).phase, "caught-up");
  assert.ok(existsSync(join(f.home, "cloud", "spool.sqlite")));
  assert.equal((await rollbackCloud(f.home, f.fetcher)).rollbackRequested, true);
  assert.equal((await step()).phase, "paused");
  f.setEnabled(false);
  const destination = join(f.home, "restored.sqlite");
  const reference = {
    deviceId: "device-a", generation: 1,
    sourceDomain: prepared.sourceDomain, snapshotId: prepared.snapshotId,
  };
  const result = await restoreCloud(f.home, destination, reference, f.fetcher);
  assert.equal(result.cut, journalHead(f.db).cut);
  assert.equal(result.throughSequence, 1);
  const restoredDb = openDb(destination);
  try {
    const clock = JSON.parse(restoredDb.prepare("SELECT clock_json FROM sync_restore_state").get().clock_json);
    assert.deepEqual(readRows(restoredDb, result.cut, clock), readRows(f.db, result.cut));
    assert.notEqual(restoredDb.prepare("SELECT domain FROM recording_clock").get().domain,
      f.db.prepare("SELECT domain FROM recording_clock").get().domain);
    assert.notEqual(journalHead(restoredDb).sourceDomain, prepared.sourceDomain);
    assert.equal(journalHead(restoredDb).cut, 0);
    assert.equal(restoredDb.prepare("SELECT count(*) n FROM sync_outbox").get().n, 0);
  } finally {
    restoredDb.close();
  }
  await assert.rejects(() => restoreCloud(f.home, destination, reference, f.fetcher), /destination_exists/);
});

test("future-only baseline skips history and revoked pending consent cannot send durable raw bytes", async t => {
  const f = await fixture(t);
  f.db.prepare("INSERT INTO sessions(id,runtime,started_at,first_prompt) VALUES('old','codex',100,'old raw')").run();
  await f.setConsent(grant(null, { contentKinds: ["prompt"] }));
  const step = options => runCloudStep(f.home, f.source, { fetcher: f.fetcher, ...options });
  assert.equal((await step()).phase, "queued");
  assert.equal((await step()).phase, "queued");
  assert.equal((await step()).phase, "queued");
  assert.equal((await step()).phase, "caught-up");
  f.db.prepare("INSERT INTO sessions(id,runtime,started_at,first_prompt) VALUES('new','codex',2000,'new allowed')").run();
  f.loseNextReceipt("/v1/activity/batches");
  assert.equal((await step()).phase, "retry");
  const before = f.calls.length;
  await f.setConsent({ mode: "local-only" });
  assert.equal((await step({ resume: true })).phase, "local-only");
  assert.equal(f.calls.slice(before).every(call => call.path === "/v1/devices/self"), true);
  pauseCloud(f.home);
  const pausedAt = f.calls.length;
  assert.equal((await step()).phase, "paused");
  assert.equal(f.calls.length, pausedAt);
});

test("first sync filters at approval, replays a lost ACK, and only then reports caught-up", async t => {
  const f = await fixture(t);
  const grantedAtMs = Date.now();
  const event = f.db.prepare(`INSERT INTO events
    (id, ts, kind, source, session_id, attribution_method, runtime, skill_uri)
    VALUES (?, ?, ?, 'mcp', 'session', 'explicit', 'codex', ?)`);
  event.run('before', grantedAtMs - 1, 'search', null);
  await f.setConsent(grant(null, { grantedAtMs }));
  event.run('search', grantedAtMs, 'search', null);
  event.run('read', grantedAtMs + 1, 'load', 'skill://local/qa/test/SKILL.md');
  const step = options => runCloudStep(f.home, f.source, { fetcher: f.fetcher, ...options });
  assert.equal((await step()).phase, 'queued');
  assert.equal((await step()).acknowledgedCut, 0);
  f.loseNextReceipt('/v1/activity/batches');
  assert.equal((await step()).phase, 'retry');
  assert.equal((await step({ resume: true })).acknowledgedCut, journalHead(f.db).cut);
  assert.equal((await step()).phase, 'caught-up');
  const receipts = await f.remote.rows('SELECT batch_id FROM ingest_receipts');
  assert.equal(receipts.length, 1);
  const restored = await f.remote.send('readCdc', {
    sourceDomain: journalHead(f.db).sourceDomain, batchId: receipts[0].batch_id,
  });
  assert.equal(restored.status, 200);
  assert.deepEqual(restored.body.rows.filter(row => row.table === 'events').map(row => row.values.id), ['search', 'read']);
  assert.deepEqual((await f.remote.rows('SELECT entity_key FROM event_facts ORDER BY entity_key')).map(r => r.entity_key), ['read', 'search']);
  const usage = await f.remote.api('/v1/activity/skill-usage', {
    deviceId: f.connection.deviceId, generation: f.connection.generation,
    sourceDomain: journalHead(f.db).sourceDomain, projectId: 'device:device-a', rootId: null,
    consentVersion: 1, range: { fromMs: grantedAtMs, toMs: 8_640_000_000_000_000 }, backfill: null,
  });
  assert.equal(usage.status, 200);
  assert.deepEqual(await usage.json(), { schemaVersion: 1, coverage: 'current', rows: [
    { skillUri: 'skill://local/qa/test/SKILL.md', agent: 'codex', reads: 1, exposures: 0 },
  ] });
});
