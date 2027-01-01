import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { Database } from "bun:sqlite";
import { copyFileSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import express from "express";
import { distImport, makeTempDir, removeDir } from "./_helpers.mjs";
import { contentKinds, openDb } from "./helpers/sync.mjs";
import { fixture as remoteFixture } from "../../worker/test/helpers/activity-migrations.mjs";
import { fixture as reportFixture, query, runtime } from "../../worker/test/helpers/activity-reports.mjs";
import { activityRequest } from "../../site/lib/activity-routes.ts";
import { signCookie, SESSION_COOKIE } from "../../site/lib/auth.ts";

const { connectCloud, readConnection } = await distImport("sync/cloud-connection.js");
const { connectCloudDeviceFlow } = await distImport("sync/cloud-pending.js");
const { runCloudStep } = await distImport("sync/cloud.js");
const { prepareCloudSnapshot } = await distImport("sync/cloud-prepare.js");
const { cloudNotice } = await distImport("sync/cloud-notice.js");
const { registerCloudRoutes } = await distImport("api/cloud.js");
const { createStore } = await distImport("store/index.js");

const origin = "https://skillar.sh";
const day = 86_400;
// The remaining account migrations the fixture does not apply; these have no triggers.
const accountMigrations = ["0006_mcp_connections", "0009_device_pending_codes",
  "0010_device_pending_attempts", "0011_device_pending_requested_device"];

async function fixture(t, daysDead, options = {}) {
  const dir = makeTempDir();
  t.after(() => removeDir(dir));
  // The server workers run on the real clock, so the story starts in the past and ends now.
  let clock = Date.now() - (30 + daysDead) * day * 1000;
  t.mock.method(Date, "now", () => clock);
  const advance = seconds => { clock += seconds * 1000; };
  const now = () => Math.floor(clock / 1000);
  const remote = await (options.remote?.(t) ?? remoteFixture(t));
  for (const name of accountMigrations) {
    const sql = await readFile(new URL(`../../site/migrations/${name}.sql`, import.meta.url), "utf8");
    for (const statement of sql.replace(/^\s*--.*$/gm, "").split(";")) {
      if (statement.trim()) await remote.accounts.prepare(statement).run();
    }
  }
  const sid = "s".repeat(43);
  await remote.accounts.prepare("INSERT INTO sessions VALUES (?,'account-a',?)").bind(sid, now() + 365 * day).run();
  const env = {
    GOOGLE_CLIENT_ID: "fixture", GOOGLE_CLIENT_SECRET: "fixture",
    SESSION_KEY: "fixture-session-key-at-least-32-characters", PUBLIC_ORIGIN: origin,
    ACCOUNTS: remote.accounts, ACTIVITY_ENABLED: "true", ACTIVITY_INGEST_ENABLED: "true",
    ACTIVITY_SERVICE: { fetch: async request => {
      const reply = await remote.api(new URL(request.url).pathname, await request.json(),
        { ...JSON.parse(request.headers.get("x-skillar-principal")) });
      // The report fixture answers with an already read body.
      return typeof reply.json === "function" ? reply : Response.json(reply.body, { status: reply.status });
    } },
  };
  const browser = async (path, body) => {
    const cookie = `${SESSION_COOKIE}=${await signCookie({ sub: "account-a", sid }, "session", env, now())}`;
    return activityRequest(new Request(`${origin}${path}`, {
      method: "POST", headers: { cookie, origin, "content-type": "application/json" }, body: JSON.stringify(body),
    }), env);
  };
  let offline = false;
  const fetcher = (url, init) => offline && /chunks|batches/.test(new URL(url).pathname)
    ? Promise.reject(new TypeError("offline")) : activityRequest(new Request(url, init), env);
  const source = join(dir, "activity.sqlite");
  if (options.copyOf !== undefined) copyWithoutCloudState(options.copyOf, source);
  const db = openDb(source);
  t.after(() => db.close());
  const store = createStore(db);
  const grant = await (await browser("/api/devices/grants", { scopes: ["activity:read", "activity:ingest"] })).json();
  await connectCloud(dir, { origin, grant: grant.grant }, fetcher);
  const deviceId = readConnection(dir).deviceId;
  const consent = async (version, extra = {}) => {
    const response = await browser(`/api/devices/${deviceId}/consent`, { baseVersion: version - 1, consent: {
      mode: "managed-content", version, grantedAtMs: 0, serverProcessingAcknowledged: true,
      scope: { deviceId, projectIds: [`device:${deviceId}`], rootIds: [] }, contentKinds, ...extra,
    } });
    assert.equal(response.status, 200, await response.clone().text());
  };
  const record = (id, from = "mcp") => {
    const sessionId = store.upsertSession({ runtime: "codex", runtimeSessionId: id }, Date.now());
    store.append({ id: `event-${id}`, ts: Date.now(), kind: "search", source: from, ref: { runtime: "codex" }, data: {} },
      { sessionId, method: "runtime_id" }, store.directActivityGrant());
  };
  const sync = async (options = {}) => {
    let progress;
    for (let step = 0; step < 20; step++) {
      progress = await runCloudStep(dir, source, { fetcher, resume: true, ...options });
      if (progress.phase !== "queued") return progress;
      advance(1);
    }
    return progress;
  };
  const reconnect = async () => {
    let code;
    await connectCloudDeviceFlow(dir, {
      origin, fetcher, open: false,
      io: { err() {}, out: text => { code ??= /연결 코드: (\S+)/.exec(text)?.[1]; } },
      wait: async () => {
        assert.equal((await browser("/api/devices/pending/approve", { code })).status, 200);
        advance(6);
      },
    });
  };
  /** How many times the server holds each recorded event. */
  const uploaded = async () => (await remote.rows(
    `SELECT facts_json FROM event_facts ORDER BY timestamp_ms`)).length;
  return { remote, browser, fetcher, dir, source, advance, consent, record, sync, reconnect, uploaded, rows: remote.rows, deviceId, setOffline: value => { offline = value; } };
}

for (const daysDead of [2, 45]) {
  test(`every record made while the login was dead for ${daysDead} days reaches the server once`, { timeout: 60_000 }, async t => {
    const f = await fixture(t, daysDead);
    await f.consent(1);
    assert.equal((await f.sync()).phase, "caught-up");
    f.record("before");
    assert.equal((await f.sync()).phase, "caught-up");
    assert.equal(await f.uploaded(), 1);
    f.advance(30 * day + 60);
    for (const id of ["a", "b", "c"]) { f.record(id); f.advance(daysDead * day / 4); }
    assert.equal((await f.sync()).phase, "auth-required");
    await f.reconnect();
    assert.equal((await f.sync()).phase, "caught-up");
    assert.equal(await f.uploaded(), 4);
    await f.sync();
    assert.equal(await f.uploaded(), 4);
  });
}

test("a consent changed while the login was dead leaves nothing behind unnoticed", { timeout: 60_000 }, async t => {
  const f = await fixture(t, 10);
  await f.consent(1);
  await f.sync();
  f.record("before");
  await f.sync();
  f.advance(30 * day + 60);
  f.record("under-first-grant");
  f.advance(day);
  await f.consent(2);
  f.advance(day);
  f.record("under-second-grant");
  f.advance(day);
  await f.reconnect();
  const progress = await f.sync();
  // "before" and the record made under the second grant are on the server; the one in
  // between is outside that grant, so the status says so.
  assert.equal(await f.uploaded(), 2);
  assert.equal(progress.heldBack.count, 1);
  // The action it asks for: prepare a snapshot and grant that past range.
  const prepared = await prepareCloudSnapshot(f.dir, f.source);
  await f.consent(3, { backfill: { version: 1, snapshotId: prepared.snapshotId, journalCut: prepared.cut,
    range: { fromMs: 0, toMs: Date.now() } } });
  const filled = await f.sync({ backfill: true });
  assert.equal(filled.phase, "caught-up");
  assert.equal(filled.heldBack, undefined);
  // A backfill arrives as one completed snapshot holding all three records.
  const [run] = await f.rows("SELECT state,begin_json FROM migration_runs WHERE json_extract(begin_json,'$.purpose')='backfill'");
  assert.equal(run.state, "complete");
  assert.equal(JSON.parse(run.begin_json).counts.events, 3);
});

test("the local screens are told uploading stopped, their button opens approval, and success clears it", { timeout: 60_000 }, async t => {
  const f = await fixture(t, 2);
  await f.consent(1);
  await f.sync();
  f.record("before");
  await f.sync();
  const lastUploadAtMs = Date.now();
  assert.equal(cloudNotice(f.dir), null);
  f.advance(30 * day + 60);
  const notice = cloudNotice(f.dir);
  assert.equal(notice.kind, "stopped");
  assert.equal(notice.reason, "expired");
  assert.ok(Math.abs(notice.lastUploadAtMs - lastUploadAtMs) <= 2000);

  const app = express();
  app.use(express.json());
  registerCloudRoutes(app, f.dir, { SKILLAR_NO_CLI: "1" }, () => {});
  const server = app.listen(0);
  t.after(() => server.close());
  const local = `http://127.0.0.1:${server.address().port}`;
  const realFetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", (url, init) => String(url).startsWith(origin) ? f.fetcher(url, init) : realFetch(url, init));
  const { url } = await (await realFetch(`${local}/api/cloud/reconnect`, { method: "POST" })).json();
  const code = new URL(url).searchParams.get("code");
  assert.equal((await f.browser("/api/devices/pending/approve", { code })).status, 200);
  // The daemon polls on a real five second timer.
  while (readConnection(f.dir).expiresAt < Date.now() / 1000) { f.advance(1); await new Promise(resolve => setTimeout(resolve, 200)); }
  f.record("after");
  await f.sync();
  assert.equal(cloudNotice(f.dir), null);
  assert.equal(await f.uploaded(), 2);
});

test("a device with upload off is not told anything when its login expires", { timeout: 60_000 }, async t => {
  const f = await fixture(t, 2);
  await f.sync();
  f.advance(31 * day);
  await f.sync();
  assert.equal(cloudNotice(f.dir), null);
});

/** What 0.4.0 leaves behind: no direct marks, no consent boundaries, and jobs without one. */
function forgetLikeAnOldInstall(f) {
  const db = openDb(f.source);
  db.exec("DELETE FROM direct_activity; DELETE FROM meta WHERE key='cloud.directGrant' OR key LIKE 'cloud.consent:%'");
  db.close();
  const spool = new Database(join(f.dir, "cloud", "spool.sqlite"));
  for (const { name } of spool.query("SELECT name FROM sqlite_master WHERE type='trigger' AND tbl_name='sync_outbox'").all()) {
    spool.exec(`DROP TRIGGER "${name}"`);
  }
  for (const row of spool.query("SELECT stream_id, sequence, payload FROM sync_outbox").all()) {
    const { boundary, ...job } = JSON.parse(row.payload);
    const payload = JSON.stringify(job);
    spool.query("UPDATE sync_outbox SET payload=?, payload_hash=?, payload_bytes=? WHERE stream_id=? AND sequence=?")
      .run(payload, createHash("sha256").update(payload).digest("hex"), Buffer.byteLength(payload), row.stream_id, row.sequence);
  }
  spool.close();
}

test("an install from before direct recording uploads what it had queued and what it recorded while dead", { timeout: 60_000 }, async t => {
  const f = await fixture(t, 5);
  await f.consent(1);
  await f.sync();
  f.record("before");
  await f.sync();
  f.setOffline(true);
  f.record("queued");
  assert.equal((await f.sync()).phase, "retry");
  f.setOffline(false);
  f.advance(30 * day + 60);
  f.record("dead");
  f.record("not-a-direct-call", "hook");
  forgetLikeAnOldInstall(f);
  await f.reconnect();
  const progress = await f.sync();
  assert.equal(progress.phase, "caught-up");
  assert.equal(await f.uploaded(), 3);
  // What today's rule would not have sent is not dropped silently.
  assert.equal(progress.heldBack.count, 1);
});

test("a backlog larger than one batch goes out in several when all history is granted", { timeout: 300_000 }, async t => {
  const f = await fixture(t, 5);
  await f.consent(1);
  await f.sync();
  f.record("before");
  await f.sync();
  const prepared = await prepareCloudSnapshot(f.dir, f.source);
  await f.consent(2, { backfill: { version: 1, snapshotId: prepared.snapshotId, journalCut: prepared.cut,
    range: { fromMs: 0, toMs: 8_640_000_000_000_000 } } });
  await f.sync({ backfill: true });
  f.advance(30 * day + 60);
  for (let i = 0; i < 5_100; i++) f.record(`dead-${i}`);
  await f.reconnect();
  assert.equal((await f.sync()).phase, "caught-up");
  assert.equal(await f.uploaded(), 5_101);
});

for (const when of ["while the login lives", "before it expires unnoticed"]) {
  test(`a device revoked on the web ${when} is not told uploading stopped`, { timeout: 60_000 }, async t => {
    const f = await fixture(t, 2);
    await f.consent(1);
    await f.sync();
    f.record("before");
    await f.sync();
    assert.equal((await f.browser(`/api/devices/${f.deviceId}/revoke`, {})).status, 200);
    if (when !== "while the login lives") f.advance(31 * day);
    assert.equal((await f.sync()).phase, "auth-required");
    assert.equal(cloudNotice(f.dir), null);
  });
}

test("an upload from before times were written down is unknown, never none", { timeout: 60_000 }, async t => {
  const f = await fixture(t, 2);
  await f.consent(1);
  await f.sync();
  f.record("before");
  await f.sync();
  await writeFile(join(f.dir, "cloud", "upload.json"),
    JSON.stringify({ deviceId: f.deviceId, enabled: true, lastUploadAtMs: null }));
  f.advance(30 * day + 60);
  const notice = cloudNotice(f.dir);
  assert.equal(notice.lastUploadAtMs, null);
  assert.equal(notice.lastUploadUnknown, true);
});

test("an older install learns the last upload time from the server while its login lives", { timeout: 60_000 }, async t => {
  const f = await fixture(t, 2);
  await f.consent(1);
  await f.sync();
  f.record("before");
  await f.sync();
  await writeFile(join(f.dir, "cloud", "upload.json"),
    JSON.stringify({ deviceId: f.deviceId, enabled: true, lastUploadAtMs: null }));
  await f.sync();
  f.advance(30 * day + 60);
  assert.equal(typeof cloudNotice(f.dir).lastUploadAtMs, "number");
});

test("a backfill too large for one snapshot keeps newer records going and the notice up", { timeout: 300_000 }, async t => {
  const f = await fixture(t, 2);
  await f.consent(1);
  await f.sync();
  f.record("before");
  await f.sync();
  f.advance(30 * day + 60);
  f.record("held");
  // One value larger than a whole snapshot cannot be split.
  const huge = openDb(f.source);
  huge.prepare("UPDATE sessions SET first_prompt=? WHERE rowid=1").run("x".repeat(17 * 1024 * 1024));
  huge.close();
  f.advance(60);
  const grantedAtMs = Date.now();
  await f.consent(2, { grantedAtMs });
  await f.reconnect();
  assert.equal((await f.sync()).heldBack.count > 0, true);
  const prepared = await prepareCloudSnapshot(f.dir, f.source);
  await f.consent(3, { grantedAtMs, backfill: { version: 1, snapshotId: prepared.snapshotId, journalCut: prepared.cut,
    range: { fromMs: 0, toMs: grantedAtMs } } });
  const first = await f.sync({ backfill: true });
  assert.equal(first.phase, "caught-up");
  assert.equal(first.code, "backfill_too_large");
  const uploaded = await f.uploaded();
  f.advance(1);
  f.record("new");
  const after = await f.sync();
  assert.equal(after.phase, "caught-up");
  assert.equal(await f.uploaded(), uploaded + 1);
  assert.equal(cloudNotice(f.dir).kind, "held-back");
});

test("upgrading a live install from before direct recording leaves no silent gap", { timeout: 60_000 }, async t => {
  const f = await fixture(t, 0);
  await f.consent(1);
  await f.sync();
  f.record("before");
  await f.sync();
  f.advance(day);
  f.record("while-stopped");
  f.record("not-a-direct-call", "hook");
  forgetLikeAnOldInstall(f);
  await f.sync();
  f.advance(60);
  f.record("after");
  const progress = await f.sync();
  assert.equal(progress.phase, "caught-up");
  assert.equal(await f.uploaded(), 3);
  assert.equal(progress.heldBack.count, 1);
  // What is held back can still be sent from the local records.
  const prepared = await prepareCloudSnapshot(f.dir, f.source);
  await f.consent(2, { backfill: { version: 1, snapshotId: prepared.snapshotId, journalCut: prepared.cut,
    range: { fromMs: 0, toMs: Date.now() } } });
  const filled = await f.sync({ backfill: true });
  assert.equal(filled.heldBack, undefined);
});

test("a backfill larger than one snapshot goes out in parts and shows in the dashboard list", { timeout: 120_000 }, async t => {
  const f = await fixture(t, 2);
  await f.consent(1);
  await f.sync();
  f.record("before");
  await f.sync();
  f.advance(30 * day + 60);
  f.record("a");
  for (const id of ["b", "c"]) f.record(id, "hook");
  f.advance(60);
  const grantedAtMs = Date.now();
  await f.consent(2, { grantedAtMs });
  await f.reconnect();
  assert.equal((await f.sync()).heldBack.count, 1);
  const prepared = await prepareCloudSnapshot(f.dir, f.source);
  await f.consent(3, { grantedAtMs, backfill: { version: 1, snapshotId: prepared.snapshotId, journalCut: prepared.cut,
    range: { fromMs: 0, toMs: grantedAtMs } } });
  let progress = await f.sync({ backfill: true, partRows: 3 });
  for (let round = 0; round < 10 && (progress.phase !== "caught-up" || progress.heldBack !== undefined); round++) {
    progress = await f.sync({ partRows: 3 });
  }
  assert.equal(progress.phase, "caught-up");
  assert.equal(progress.heldBack, undefined);
  const runs = await f.rows(`SELECT state,begin_json FROM migration_runs WHERE json_extract(begin_json,'$.purpose')='backfill'`);
  const parts = runs.map(run => JSON.parse(run.begin_json).part);
  assert.ok(parts.length > 1, `${parts.length}`);
  assert.deepEqual(parts.map(part => part.index).sort((a, b) => a - b), [...parts.keys()]);
  assert.ok(runs.every(run => run.state === "complete"));
  const events = runs.reduce((sum, run) => sum + JSON.parse(run.begin_json).counts.events, 0);
  assert.equal(events, 4);
});

test("a queued batch from before direct recording does not stop a living login", { timeout: 60_000 }, async t => {
  const f = await fixture(t, 0);
  await f.consent(1);
  await f.sync();
  f.record("before");
  await f.sync();
  f.setOffline(true);
  f.record("queued");
  assert.equal((await f.sync()).phase, "retry");
  f.setOffline(false);
  forgetLikeAnOldInstall(f);
  f.advance(3_600);
  f.record("after");
  const progress = await f.sync();
  assert.equal(progress.phase, "caught-up");
  assert.equal(await f.uploaded(), 3);
});

test("an install already upgraded is told records may be missing until a backfill covers them", { timeout: 60_000 }, async t => {
  const f = await fixture(t, 0);
  await f.consent(1);
  await f.sync();
  f.record("before");
  await f.sync();
  // What the released upgrade left: a boundary past records it never marked, and nothing else.
  f.record("skipped");
  const db = openDb(f.source);
  db.exec(`DELETE FROM direct_activity; DELETE FROM meta WHERE key='cloud.upgradeGap';
    UPDATE meta SET value=json_set(value,'$.cut',(SELECT MAX(seq) FROM sync_journal)) WHERE key LIKE 'cloud.consent:%'`);
  db.close();
  f.advance(60);
  const progress = await f.sync();
  assert.equal(progress.upgradeGap, true);
  assert.equal(cloudNotice(f.dir).kind, "held-back");
  assert.equal(cloudNotice(f.dir).count, null);
  const prepared = await prepareCloudSnapshot(f.dir, f.source);
  await f.consent(2, { backfill: { version: 1, snapshotId: prepared.snapshotId, journalCut: prepared.cut,
    range: { fromMs: 0, toMs: Date.now() } } });
  const filled = await f.sync({ backfill: true });
  assert.equal(filled.upgradeGap, undefined);
  assert.equal(cloudNotice(f.dir), null);
});

/** The copy is uploaded as a new device, so what it knows about the real server is dropped. */
function copyWithoutCloudState(from, to) {
  copyFileSync(from, to);
  const db = openDb(to);
  db.exec("DELETE FROM meta WHERE key LIKE 'cloud.%'; DELETE FROM sync_outbox; DELETE FROM direct_activity");
  db.close();
}

// IYEN-442: 배포 전에 실제 크기의 DB 복사본으로 확인한다. 서버는 이 프로세스 안에서만 돌고, 출력은 수뿐이다.
// SKILLAR_COPY_DB=/path/to/copy.db bun test --isolate ./test/sync-cloud-reconnect-server.test.mjs -t "copy of a real database"
const copyOf = process.env.SKILLAR_COPY_DB;
test("a copy of a real database backfills and its report and lists read it", { skip: !copyOf, timeout: 3_600_000 }, async t => {
  const suffix = `
import { projectPendingHistoricalOverviews } from "./src/activity/historical-overview.ts";
import { projectPendingHistoricalSkillUsage } from "./src/activity/historical-skill-usage.ts";
fixtureActions.project=async env=>{const on={...env,ACTIVITY_INGEST_ENABLED:"true"};
  for(let i=0;i<50;i++){await projectPendingHistoricalOverviews(on);await projectPendingHistoricalSkillUsage(on);}return {};};`;
  const f = await fixture(t, -30, { copyOf, remote: context => reportFixture(context, { suffix }) });
  const local = openDb(f.source);
  const count = table => local.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
  const expected = { sessions: count("sessions"), events: count("events") };
  local.close();
  await f.consent(1);
  await f.sync();
  const grantedAtMs = Date.now();
  const prepared = await prepareCloudSnapshot(f.dir, f.source);
  await f.consent(2, { grantedAtMs, backfill: { version: 1, snapshotId: prepared.snapshotId, journalCut: prepared.cut,
    range: { fromMs: 0, toMs: grantedAtMs } } });
  let progress;
  for (let round = 0; round < 5_000; round++) {
    progress = await f.sync({ backfill: true });
    if (!["queued", "sending"].includes(progress.phase)) break;
  }
  const runs = (await f.rows(`SELECT state,begin_json FROM migration_runs
    WHERE json_extract(begin_json,'$.purpose')='backfill'`)).map(run => ({ state: run.state, ...JSON.parse(run.begin_json) }));
  const total = key => runs.reduce((sum, run) => sum + run.counts[key], 0);
  console.log({ local: expected, phase: progress.phase, code: progress.code, parts: runs.length,
    pages: runs.reduce((sum, run) => sum + run.pageCount, 0), sent: { sessions: total("sessions"), events: total("events") } });
  assert.equal(progress.phase, "caught-up");
  assert.equal(progress.code === "backfill_too_large", false);
  assert.ok(runs.length > 0 && runs.every(run => run.state === "complete"));

  const begin = runs.find(run => (run.part?.index ?? 0) === 0);
  delete begin.state;
  const who = { kind: "device", accountId: "account-a", deviceId: f.deviceId, generation: begin.generation,
    shardId: "activity-00", scopes: ["activity:ingest", "activity:read"], issuer: origin, sessionId: null };
  await f.remote.send("project", {}, who);
  const scope = { deviceId: begin.deviceId, sourceDomain: begin.sourceDomain, generation: begin.generation,
    consentVersion: begin.consentVersion, projectId: begin.projectId, rootId: begin.rootId, range: begin.range,
    backfill: begin.backfill };
  // The local server can drop an idle connection during a long step; a read is asked once more.
  const read = (path, input) => f.remote.api(path, input, who).catch(() => f.remote.api(path, input, who));
  const list = await read("/v1/activity/sessions", { ...scope, limit: 50, searchWithoutRead: false });
  const usage = await read("/v1/activity/skill-usage", scope);
  const facts = async table => (await f.rows(`SELECT COUNT(*) AS n FROM ${table}`))[0].n;
  console.log({ listStatus: list.status, listed: list.body.sessions?.length, usageStatus: usage.status,
    usageRows: usage.body.rows?.length, usageCoverage: usage.body.coverage, skillReads: await facts("session_skill_reads_backfill"),
    serverSessions: await facts("session_facts"), serverEvents: await facts("event_facts") });
  // A report needs the runtime context the daemon sends.
  await runtime({ api: (path, input) => f.remote.api(path,
    { ...input, range: { fromMs: grantedAtMs, toMs: 8_640_000_000_000_000 } }, who) }, begin, {});
  for (const kind of ["stats", "sessions"]) {
    const request = query(begin, { kind });
    const finished = f.remote.finished(request.requestId, 900_000);
    const accepted = await f.remote.api("/v1/activity/query", request, who);
    assert.equal(accepted.status, 202, accepted.body.error);
    const done = await finished;
    const status = await read("/v1/activity/reports/status", { deviceId: begin.deviceId,
      sourceDomain: begin.sourceDomain, generation: begin.generation, jobId: request.requestId });
    console.log({ report: kind, state: done.state, error: status.body.error });
    assert.equal(done.state, "complete");
  }
});
