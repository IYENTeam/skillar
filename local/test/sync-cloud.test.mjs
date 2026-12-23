import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { Database } from "bun:sqlite";
import { distImport } from "./_helpers.mjs";
import { fixture, grant } from "./helpers/sync-cloud.mjs";

const { runCloudStep, pauseCloud } = await distImport("sync/cloud.js");
const { bindSource, prepareCloudSnapshot } = await distImport("sync/cloud-prepare.js");
const { journalHead } = await distImport("sync/journal.js");
const { CloudBlobs } = await distImport("sync/cloud-blobs.js");
const { liveStream } = await distImport("sync/cloud-jobs.js");
const { restoreCloud } = await distImport("sync/cloud-restore.js");
const { rollbackCloud } = await distImport("sync/cloud-rollback.js");
const { createStore } = await distImport("store/index.js");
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
  assert.equal(spool.cursor(stream).ack_cut, baseline.cut);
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
  assert.equal(spool.cursor(stream).ack_cut, baseline.cut);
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

for (const skew of [-600_000, 600_000]) test(`direct activity storage and receipt retry (skew=${skew})`, async t => {
  const f = await fixture(t);
  const store = createStore(f.db);
  const grantedAtMs = Date.now();
  const sessionId = store.upsertSession({ runtime: 'codex', runtimeSessionId: 'old' }, grantedAtMs - 900_000);
  f.db.prepare("UPDATE sessions SET first_prompt='local only' WHERE id=?").run(sessionId);
  const append = (id, ts, kind = 'search', direct = true) => store.append({ id, ts, kind, source: 'mcp',
    ref: { runtime: 'codex' }, data: {}, ...(kind === 'load' ? { skillUri: 'skill://local/qa/test/SKILL.md' } : {}) },
    { sessionId, method: 'runtime_id' }, direct ? store.directActivityGrant() : undefined);
  append('before', grantedAtMs - 300_000 + skew);
  await f.setConsent(grant(null, { grantedAtMs }));
  bindSource(f.source, f.connection, 1);
  const boundary = journalHead(f.db).cut;
  append('early', grantedAtMs + skew);
  append('imported', grantedAtMs + 660_000 + skew, 'search', false);
  const step = options => runCloudStep(f.home, f.source, { fetcher: f.fetcher, ...options });
  assert.equal((await step()).phase, 'queued');
  assert.equal((await step()).acknowledgedCut, boundary);
  assert.equal((await step({ fetcher: () => Promise.reject(new TypeError('offline')) })).phase, 'retry');
  append('offline-read', grantedAtMs + 660_000 + skew, 'load');
  f.loseNextReceipt('/v1/activity/batches');
  assert.equal((await step({ resume: true })).phase, 'retry');
  const resumed = await step({ resume: true });
  assert.equal(resumed.phase, 'queued');
  assert.equal(resumed.acknowledgedCut, journalHead(f.db).cut);
  assert.equal(resumed.excluded, skew < 0 ? 1 : 0);
  const final = await step();
  assert.equal(final.phase, 'caught-up');
  assert.equal(final.code, 'eligible_activity_confirmed');
  assert.equal(final.excluded, resumed.excluded);
  const receipts = await f.remote.rows('SELECT batch_id FROM ingest_receipts');
  assert.equal(receipts.length, 1);
  const restored = await f.remote.send('readCdc', { sourceDomain: journalHead(f.db).sourceDomain, batchId: receipts[0].batch_id });
  assert.equal(restored.status, 200);
  const expected = skew < 0 ? ['offline-read'] : ['early', 'offline-read'];
  assert.deepEqual(restored.body.rows.filter(row => row.table === 'events').map(row => row.values.id), expected);
  assert.ok(restored.body.rows.every(row => row.table === 'events'));
  assert.deepEqual((await f.remote.rows('SELECT entity_key FROM event_facts ORDER BY entity_key')).map(r => r.entity_key), expected);
  const usage = await f.remote.api('/v1/activity/skill-usage', {
    deviceId: f.connection.deviceId, generation: f.connection.generation,
    sourceDomain: journalHead(f.db).sourceDomain, projectId: 'device:device-a', rootId: null,
    consentVersion: 1, range: { fromMs: grantedAtMs, toMs: 8_640_000_000_000_000 }, backfill: null,
  });
  assert.equal(usage.status, 200);
  assert.deepEqual(await usage.json(), { schemaVersion: 1, coverage: 'current', rows: [
    { skillUri: 'skill://local/qa/test/SKILL.md', agent: 'codex', reads: 1, exposures: 0 },
  ] });
  assert.equal((await step({ fetcher: () => Promise.reject(new TypeError('offline')) })).phase, 'retry');
  append('revoked-offline-read', grantedAtMs + 1_500_000, 'load');
  await f.setConsent({ mode: 'local-only' });
  const before = f.calls.length;
  assert.equal((await step({ resume: true })).phase, 'local-only');
  assert.deepEqual(f.calls.slice(before).map(call => call.path), ['/v1/devices/self']);
  assert.equal((await f.remote.rows('SELECT batch_id FROM ingest_receipts')).length, 1);
});

test("two direct batches preserve known session starts and keep unknown starts distinct", async t => {
  const f = await fixture(t);
  const store = createStore(f.db);
  const known = store.upsertSession({ runtime: "codex", runtimeSessionId: "known" }, 500);
  const unknown = store.upsertSession({ runtime: "codex", runtimeSessionId: "unknown" }, 600);
  await f.setConsent(grant(null));
  bindSource(f.source, f.connection, 1);
  const sourceDomain = journalHead(f.db).sourceDomain;
  // Model a real session fact indexed under an earlier approval.
  await f.remote.db.prepare(`INSERT INTO session_facts
    (account_id,generation,device_id,source_domain,entity_key,revision,facts_json,runtime,started_ms)
    VALUES ('account-a',1,'device-a',?,?,1,'{}','claude',500)`).bind(sourceDomain, known).run();
  const step = () => runCloudStep(f.home, f.source, { fetcher: f.fetcher });
  assert.equal((await step()).phase, "queued");
  assert.equal((await step()).phase, "queued");
  assert.equal((await step()).phase, "caught-up");

  for (const [ts, events] of [[2000, 1], [3000, 2]]) {
    for (const sessionId of [known, unknown]) {
      assert.equal(store.append({ id: `${sessionId}:${ts}`, ts, kind: "search", source: "mcp",
        ref: { runtime: "codex" }, data: {} }, { sessionId, method: "runtime_id" }, store.directActivityGrant()), true);
    }
    assert.equal((await step()).phase, "queued");
    assert.equal((await step()).phase, "caught-up");
    const response = await f.remote.api("/v1/activity/sessions", {
      deviceId: "device-a", generation: 1, sourceDomain, projectId: "device:device-a", rootId: null,
      consentVersion: 1, range: { fromMs: 1000, toMs: 8_640_000_000_000_000 }, backfill: null,
    });
    assert.equal(response.status, 200);
    const { sessions } = await response.json();
    assert.equal(sessions.length, 2);
    for (const [sessionId, startedMs] of [[known, 500], [unknown, null]]) {
      const session = sessions.find(row => row.sessionId === sessionId);
      assert.ok(session, sessionId);
      assert.equal(session.startedMs, startedMs);
      assert.equal(session.runtime, startedMs === null ? 'codex' : 'claude');
      assert.equal(session.firstEventMs, 2000);
      assert.equal(session.lastEventMs, ts);
      assert.equal(session.events, events);
    }
  }
  assert.equal((await f.remote.rows("SELECT batch_id FROM ingest_receipts")).length, 2);
});

test("upgrade holds a legacy pending batch without sending chunks or moving the cursor", async t => {
  const f = await fixture(t);
  await f.setConsent(grant(null));
  const step = options => runCloudStep(f.home, f.source, { fetcher: f.fetcher, ...options });
  await step();
  const baseline = await step();
  f.db.prepare("INSERT INTO sessions(id,runtime,started_at,first_prompt) VALUES('legacy','codex',2000,'local prompt')").run();
  const fetcher = (url, init) => new URL(url).pathname === "/v1/activity/chunks"
    ? Promise.reject(new TypeError("offline")) : f.fetcher(url, init);
  assert.equal((await step({ fetcher })).phase, "retry");
  const path = join(f.home, "cloud", "spool.sqlite");
  const spool = new Database(path);
  // Model the old on-disk job shape, with no consent boundary marker.
  spool.exec("DROP TRIGGER sync_outbox_immutable; UPDATE sync_outbox SET payload=json_remove(payload,'$.boundary')");
  spool.close();
  f.db.prepare("DELETE FROM meta WHERE key LIKE 'cloud.consent:%'").run();
  const before = f.calls.length;
  const stopped = await step({ resume: true });
  assert.equal(stopped.phase, "consent-required");
  assert.equal(stopped.code, "consent_pending_boundary_unverified");
  assert.deepEqual(f.calls.slice(before).map(call => call.path), ["/v1/devices/self"]);
  const saved = new CloudBlobs(path);
  const stream = liveStream(f.connection.instanceId, journalHead(f.db).sourceDomain);
  assert.ok(saved.pending(stream));
  assert.equal(saved.cursor(stream).ack_cut, baseline.acknowledgedCut);
  saved.close();
  assert.deepEqual(await f.remote.rows("SELECT * FROM content_uploads WHERE batch_id NOT LIKE '%:page:%'"), []);
});

test("10,001 events drain in bounded batches across a lost receipt", { timeout: 90_000 }, async t => {
  const f = await fixture(t);
  await f.setConsent(grant(null));
  bindSource(f.source, f.connection, 1);
  const step = options => runCloudStep(f.home, f.source, { fetcher: f.fetcher, ...options });
  const count = 10_001;
  const store = createStore(f.db);
  const sessionId = store.upsertSession({ runtime: 'codex', runtimeSessionId: 'bulk' }, 2000);
  const directGrant = store.directActivityGrant();
  assert.ok(directGrant);
  f.db.transaction(() => {
    for (let n = 1; n <= count; n++) {
      assert.equal(store.append({ id: `bulk-${n}`, ts: 2000 + n, kind: 'search', source: 'mcp',
        ref: { runtime: 'codex' }, data: {} }, { sessionId, method: 'runtime_id' }, directGrant), true);
    }
  })();
  const head = journalHead(f.db).cut;
  assert.equal((await step()).phase, "queued");
  assert.equal((await step()).phase, "queued");
  const first = await step();
  assert.equal(first.phase, "queued");
  assert.ok(first.acknowledgedCut < head);
  f.loseNextReceipt("/v1/activity/batches");
  assert.equal((await step()).phase, "retry");
  let progress = await step({ resume: true });
  assert.equal(progress.phase, "queued");
  for (let turns = 0; progress.phase === "queued" && turns < 150; turns++) progress = await step();
  assert.equal(progress.phase, "caught-up");
  assert.equal(progress.acknowledgedCut, head);
  assert.equal(progress.excluded, 0);
  const [{ n }] = await f.remote.rows("SELECT count(*) n FROM event_facts WHERE entity_key LIKE 'bulk-%'");
  assert.equal(n, count);
  const sent = f.calls.filter(call => call.path === "/v1/activity/batches");
  assert.equal(sent[1].body, sent[2].body);
  assert.equal((await f.remote.rows("SELECT count(*) n FROM ingest_receipts"))[0].n, sent.length - 1);
});

test("switching from full-history to future-only does not send unmarked backlog", async t => {
  const f = await fixture(t);
  const step = () => runCloudStep(f.home, f.source, { fetcher: f.fetcher });
  const prepared = await prepareCloudSnapshot(f.home, f.source);
  await f.setConsent(grant(prepared));
  let progress;
  for (let n = 0; n < 10; n++) {
    progress = await step();
    if (progress.phase === 'caught-up') break;
  }
  assert.equal(progress.phase, 'caught-up');
  const store = createStore(f.db);
  const sessionId = store.upsertSession({ runtime: 'codex', runtimeSessionId: 'transition' }, 3000);
  const append = (id, ts, directGrant) => store.append({ id, ts, kind: 'search', source: 'mcp',
    ref: { runtime: 'codex' }, data: {} }, { sessionId, method: 'runtime_id' }, directGrant);
  assert.equal(append('unmarked-backlog', 3001), true);
  await f.setConsent(grant(null, { version: 2, grantedAtMs: 2000 }));
  bindSource(f.source, f.connection, 2);
  const directGrant = store.directActivityGrant();
  assert.ok(directGrant);
  assert.equal(append('future-direct', 3002, directGrant), true);
  assert.equal((await step()).phase, 'queued');
  assert.equal((await step()).phase, 'caught-up');
  const receipts = await f.remote.rows('SELECT batch_id FROM ingest_receipts');
  assert.equal(receipts.length, 1);
  const restored = await f.remote.send('readCdc', {
    sourceDomain: journalHead(f.db).sourceDomain, batchId: receipts[0].batch_id,
  });
  assert.equal(restored.status, 200);
  assert.deepEqual(restored.body.rows.filter(row => row.table === 'events').map(row => row.values.id), ['future-direct']);
});

test('direct activity deleted across consent versions keeps its zero-count session', async t => {
  const f = await fixture(t);
  const store = createStore(f.db), now = Date.now();
  const firstGrant = grant(null, { grantedAtMs: now - 1000, contentKinds: ['query'], countingKinds: ['search'] });
  await f.setConsent(firstGrant);
  const step = () => runCloudStep(f.home, f.source, { fetcher: f.fetcher });
  for (let i = 0; i < 5; i++) {
    if ((await step()).phase === 'caught-up') break;
  }
  const sessionId = store.upsertSession({ runtime: 'codex', runtimeSessionId: 'private-session' }, now);
  for (const [id, kind] of [['shared-search', 'search'], ['unshared-read', 'load']]) {
    store.append({ id, ts: now, kind, source: 'mcp', ref: { runtime: 'codex' }, data: {} },
      { sessionId, method: 'runtime_id' }, store.directActivityGrant());
  }
  assert.equal((await step()).phase, 'queued');
  const sourceDomain = journalHead(f.db).sourceDomain;
  const read = async () => {
    const res = await f.remote.api('/v1/activity/dashboard/activity-counts', {
      sourceDomain, activityWindow: { fromMs: now - 500, toMs: now + 500 },
    });
    assert.equal(res.status, 200);
    return res.json();
  };
  const before = await read();
  assert.equal(before.searches, 1);
  assert.equal(before.sessions.length, 1);
  const oldBatch = f.calls.findLast(call => call.path === '/v1/activity/batches');
  await f.setConsent({ ...firstGrant, version: 2, grantedAtMs: now + 1, countingKinds: ['search', 'load'] });
  // The delete happened before the local client observed the new grant boundary.
  f.db.exec('DELETE FROM events');
  assert.equal((await step()).phase, 'queued');
  const chunk = JSON.parse(f.calls.findLast(call => call.path === '/v1/activity/chunks').body);
  const deleted = JSON.parse(Buffer.from(chunk.body, 'base64').toString()).rows;
  assert.deepEqual(deleted.map(({ key, revision, ...rest }) => rest), [
    { table: 'events', operation: 'delete', sourceOrder: null, values: null },
  ]);
  assert.match(deleted[0].key, /^[a-f0-9]{64}$/);
  const replay = await f.remote.api(oldBatch.path, JSON.parse(oldBatch.body));
  assert.equal(replay.status, 403);
  const after = await read();
  assert.deepEqual(after, { searches: 0, reads: 0, omitted: true, hasCoverage: true, moreSessions: false,
    sessions: [{ ...before.sessions[0], searches: 0, reads: 0 }] });
  assert.deepEqual(await read(), after);
});

test('full consent keeps earlier count-only sessions without uploading unshared activity', async t => {
  const f = await fixture(t);
  const now = Date.now(), store = createStore(f.db);
  await f.setConsent(grant(null, { grantedAtMs: now - 1000, contentKinds: ['query'], countingKinds: ['search'] }));
  const step = () => runCloudStep(f.home, f.source, { fetcher: f.fetcher });
  for (let i = 0; i < 5; i++) if ((await step()).phase === 'caught-up') break;
  const sessionId = store.upsertSession({ runtime: 'codex', runtimeSessionId: 'before-full' }, now);
  const append = (id, kind, ts) => assert.ok(store.append({ id, ts, kind, source: 'mcp', ref: { runtime: 'codex' }, data: {} },
    { sessionId, method: 'runtime_id' }, store.directActivityGrant()));
  append('previous-search', 'search', now);
  append('previous-unshared-read', 'load', now);
  assert.equal((await step()).phase, 'queued');
  const oldBatch = f.calls.findLast(call => call.path === '/v1/activity/batches');
  const sourceDomain = journalHead(f.db).sourceDomain;
  const activityWindow = { fromMs: now - 500, toMs: now + 500 };
  const read = async (path, input) => {
    const res = await f.remote.api(`/v1/activity/${path}`, input);
    assert.equal(res.status, 200);
    return res.json();
  };
  const counts = (window = activityWindow) => read('dashboard/activity-counts', { sourceDomain, activityWindow: window });
  const before = await counts();
  assert.equal(before.searches, 1);
  assert.equal(before.reads, 0);
  assert.equal(before.sessions.length, 1);
  const grantedAtMs = now + 1;
  await f.setConsent(grant(null, { version: 2, grantedAtMs }));
  assert.deepEqual(await counts(), { ...before, omitted: true });
  const dayMs = 86_400_000;
  const days = await read('dashboard/activity-counts', { sourceDomain, includeDailyCoverage: true,
    activityWindow: { fromMs: now - 500 - dayMs, toMs: now - 500 + 2 * dayMs } });
  assert.deepEqual(days.incompleteDays, [0, 1]);
  const chunkCount = () => f.calls.filter(call => call.path === '/v1/activity/chunks').length;
  const chunksBefore = chunkCount();
  for (let i = 0; i < 5; i++) if ((await step()).phase === 'caught-up') break;
  assert.equal(chunkCount(), chunksBefore);
  append('new-shared-read', 'load', now + 10);
  assert.equal((await step()).phase, 'queued');
  const fullScope = { deviceId: f.connection.deviceId, sourceDomain, generation: 1,
    consentVersion: 2, projectId: `device:${f.connection.deviceId}`, rootId: null,
    range: { fromMs: grantedAtMs, toMs: 8_640_000_000_000_000 }, backfill: null, activityWindow };
  const full = await read('overview', fullScope);
  assert.deepEqual([full.searches, full.reads], [0, 1]);
  assert.deepEqual(await counts({ fromMs: grantedAtMs, toMs: activityWindow.toMs }),
    { searches: 0, reads: 0, omitted: false, hasCoverage: true, sessions: [], moreSessions: false });
  assert.equal((await f.remote.api(oldBatch.path, JSON.parse(oldBatch.body))).status, 403);
  assert.deepEqual(await counts(), { ...before, omitted: true });
  assert.deepEqual(await f.remote.rows('SELECT entity_key FROM event_facts'), [{ entity_key: 'new-shared-read' }]);

  // Model an older full projection coexisting with a newer count-only revision.
  await f.remote.db.prepare(`UPDATE activity_count_events SET partial_count=1, session_ref=?
    WHERE full_event_id='new-shared-read'`).bind(before.sessions[0].sessionRef).run();
  assert.deepEqual(await f.remote.rows(`SELECT c.full_event_id AS id FROM activity_count_events c
    JOIN event_facts e ON e.entity_key=c.full_event_id WHERE c.partial_count=1`), [{ id: 'new-shared-read' }]);
  const retained = await counts();
  assert.deepEqual(retained, { ...before, omitted: true });
  const fullWithOverlap = await read('overview', fullScope);
  assert.deepEqual([fullWithOverlap.searches + retained.searches, fullWithOverlap.reads + retained.reads], [1, 1]);
  const fullSessionList = await read('sessions', fullScope);
  assert.deepEqual(fullSessionList.sessions.map(row => [row.sessionId, row.searches, row.reads]), [[sessionId, 0, 1]]);
  assert.deepEqual(await counts({ fromMs: now - 1000, toMs: now - 500 }),
    { searches: 0, reads: 0, omitted: true, hasCoverage: false, sessions: [], moreSessions: false });
});

for (const partialFirst of [true, false]) test(`deletes an uploaded search after switching ${partialFirst ? 'partial to full' : 'full to partial'}`, async t => {
  const f = await fixture(t);
  const now = Date.now(), store = createStore(f.db);
  const partial = { contentKinds: ['query'], countingKinds: ['search'] };
  const consent = (isPartial, version) => grant(null, { version, grantedAtMs: version === 1 ? now - 1000 : now + version,
    ...(isPartial ? partial : {}) });
  const step = () => runCloudStep(f.home, f.source, { fetcher: f.fetcher });
  await f.setConsent(consent(partialFirst, 1));
  for (let i = 0; i < 5; i++) if ((await step()).phase === 'caught-up') break;
  const sessionId = store.upsertSession({ runtime: 'codex', runtimeSessionId: 'transition-session' }, now);
  assert.ok(store.append({ id: 'shared-search', ts: now, kind: 'search', source: 'mcp', ref: { runtime: 'codex' }, data: {} },
    { sessionId, method: 'runtime_id' }, store.directActivityGrant()));
  assert.equal((await step()).phase, 'queued');
  const oldBatch = f.calls.findLast(call => call.path === '/v1/activity/batches');
  const sourceDomain = journalHead(f.db).sourceDomain, activityWindow = { fromMs: now - 500, toMs: now + 500 };
  const read = async (path, input) => {
    const res = await f.remote.api(`/v1/activity/${path}`, input);
    assert.equal(res.status, 200);
    return res.json();
  };
  const unknownSessionId = 'never-uploaded';
  const counts = async (isPartial, version) => {
    if (isPartial) {
      const result = await read('dashboard/activity-counts', { sourceDomain, activityWindow });
      return { searches: result.searches, sessions: result.sessions };
    }
    const scope = { deviceId: f.connection.deviceId, sourceDomain, generation: 1,
      consentVersion: version, projectId: `device:${f.connection.deviceId}`, rootId: null,
      range: { fromMs: consent(false, version).grantedAtMs, toMs: 8_640_000_000_000_000 }, backfill: null };
    return { searches: (await read('overview', { ...scope, activityWindow })).searches,
      sessions: (await read('sessions/metrics', { ...scope, sessionIds: [sessionId, unknownSessionId] })).rows };
  };
  const before = await counts(partialFirst, 1);
  assert.equal(before.searches, 1);
  assert.equal(before.sessions.length, 1);
  assert.equal(before.sessions[0].searches, 1);
  assert.equal(before.sessions[0].reads, 0);
  if (!partialFirst) assert.equal(before.sessions[0].sessionId, sessionId);
  const indexed = () => f.remote.rows('SELECT session_ref, deleted FROM activity_count_events');
  const live = [{ session_ref: partialFirst ? before.sessions[0].sessionRef : sessionId, deleted: 0 }];
  const deleted = [{ ...live[0], deleted: 1 }];
  assert.deepEqual(await indexed(), live);
  await f.setConsent(consent(!partialFirst, 2));
  // A change of consent can hide the old session without deleting it.
  const hidden = { searches: 0, sessions: [] };
  assert.deepEqual(await counts(!partialFirst, 2), hidden);
  assert.deepEqual(await indexed(), live);
  f.db.prepare('DELETE FROM events WHERE id=?').run('shared-search');
  const chunkCount = f.calls.filter(call => call.path === '/v1/activity/chunks').length;
  assert.equal((await step()).phase, 'queued');
  const uploads = f.calls.filter(call => call.path === '/v1/activity/chunks').slice(chunkCount);
  assert.equal(uploads.length, 1);
  const rows = JSON.parse(Buffer.from(JSON.parse(uploads[0].body).body, 'base64').toString()).rows;
  assert.equal(rows.length, 1);
  const [{ key, revision, ...rest }] = rows;
  assert.match(key, /^[a-f0-9]{64}$/);
  assert.deepEqual(rest, { table: 'events', operation: 'delete', sourceOrder: null, values: null });
  assert.deepEqual(await indexed(), deleted);
  assert.deepEqual(await counts(!partialFirst, 2), hidden);
  assert.equal((await f.remote.api(oldBatch.path, JSON.parse(oldBatch.body))).status, 403);
  assert.deepEqual(await indexed(), deleted);
  assert.deepEqual(await counts(!partialFirst, 2), hidden);
  await f.setConsent(consent(partialFirst, 3));
  const assertRestoredEmpty = async () => {
    const restored = await counts(partialFirst, 3);
    assert.equal(restored.searches, 0);
    assert.equal(restored.sessions.length, 1);
    const [session] = restored.sessions;
    if (partialFirst) assert.equal(session.sessionRef, before.sessions[0].sessionRef);
    else {
      assert.equal(session.sessionId, sessionId);
      assert.equal(session.events, 0);
    }
    assert.equal(session.searches, 0);
    assert.equal(session.reads, 0);
  };
  await assertRestoredEmpty();
  assert.equal((await f.remote.api(oldBatch.path, JSON.parse(oldBatch.body))).status, 403);
  await assertRestoredEmpty();
  assert.deepEqual(await indexed(), deleted);
  assert.deepEqual(await f.remote.rows("SELECT entity_key FROM event_facts WHERE entity_key='shared-search'"), []);
});


test('full-consent dashboard keeps empty real sessions but drops the empty unattributed bucket', async t => {
  const f = await fixture(t);
  const now = Date.now(), store = createStore(f.db);
  const grantedAtMs = now - 1000;
  await f.setConsent(grant(null, { version: 1, grantedAtMs }));
  const step = () => runCloudStep(f.home, f.source, { fetcher: f.fetcher });
  for (let i = 0; i < 5; i++) if ((await step()).phase === 'caught-up') break;
  const sessionId = store.upsertSession({ runtime: 'codex', runtimeSessionId: 'dashboard-session' }, now);
  for (const [id, kind] of [['dashboard-search', 'search'], ['dashboard-read', 'load']]) {
    assert.ok(store.append({ id, ts: now, kind, source: 'mcp', ref: { runtime: 'codex' }, data: {} },
      { sessionId, method: 'runtime_id' }, store.directActivityGrant()));
  }
  assert.ok(store.append({ id: 'unattributed-read', ts: now, kind: 'load', source: 'mcp', ref: { runtime: 'codex' }, data: {} },
    { sessionId: 'unattributed', method: 'none', reason: 'no_session' }, store.directActivityGrant()));
  assert.equal((await step()).phase, 'queued');
  const scope = { deviceId: f.connection.deviceId, sourceDomain: journalHead(f.db).sourceDomain, generation: 1,
    consentVersion: 1, projectId: `device:${f.connection.deviceId}`, rootId: null,
    range: { fromMs: grantedAtMs, toMs: 8_640_000_000_000_000 }, backfill: null };
  const activityWindow = { fromMs: now - 7 * 86_400_000, toMs: now + 500 };
  const read = async (endpoint, filter = {}) => {
    const res = await f.remote.api(`/v1/activity/sessions${endpoint}`, { ...scope, ...filter });
    assert.equal(res.status, 200);
    return res.json();
  };
  const expectedList = async (searches, reads, withUnattributed = false) => {
    const expected = [[sessionId, searches, reads]];
    if (withUnattributed) expected.push(['unattributed', 0, 1]);
    for (const filter of [{}, { activityWindow }]) {
      const { sessions } = await read('', filter);
      assert.deepEqual(sessions.map(row => [row.sessionId, row.searches, row.reads]), expected);
      assert.equal((await read('/count', filter)).total, expected.length);
      if (searches === 0 && reads === 0) assert.deepEqual(sessions[0].skills, []);
    }
  };
  const expectedOverview = async (searches, reads) => {
    const res = await f.remote.api('/v1/activity/overview', { ...scope, activityWindow });
    assert.equal(res.status, 200);
    const result = await res.json();
    assert.deepEqual([result.searches, result.reads], [searches, reads]);
  };
  await expectedList(1, 1, true);
  await expectedOverview(1, 2);
  f.db.prepare('DELETE FROM events WHERE id=?').run('unattributed-read');
  assert.equal((await step()).phase, 'queued');
  await expectedList(1, 1);
  await expectedList(1, 1);
  await expectedOverview(1, 1);
  for (const [id, searches, reads] of [['dashboard-read', 1, 0], ['dashboard-search', 0, 0]]) {
    f.db.prepare('DELETE FROM events WHERE id=?').run(id);
    assert.equal((await step()).phase, 'queued');
    await expectedList(searches, reads);
  }
  await expectedList(0, 0);
  const [empty] = (await read('')).sessions;
  assert.deepEqual((await read('/filter-options')).runtimes, [{ runtime: empty.runtime, sessions: 1 }]);
  for (const filter of [{ activityWindow: { fromMs: now + 1, toMs: now + 500 } }, { searchWithoutRead: true },
    { skillId: '00000000-0000-4000-8000-000000000001' }]) {
    assert.deepEqual((await read('', filter)).sessions, []);
    assert.equal((await read('/count', filter)).total, 0);
  }
  assert.deepEqual((await read('', { cursor: { lastEventMs: now, sessionId } })).sessions, []);
});
