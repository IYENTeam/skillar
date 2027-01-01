import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { distImport, makeTempDir, removeDir } from "./_helpers.mjs";
import { contentKinds, openDb } from "./helpers/sync.mjs";
import { activityDb } from "../../site/test/helpers/activity-db.mjs";
import { activityRequest } from "../../site/lib/activity-routes.ts";
import { signCookie, SESSION_COOKIE } from "../../site/lib/auth.ts";

const { connectCloud, readConnection, renewalFailure } = await distImport("sync/cloud-connection.js");
const { connectCloudDeviceFlow } = await distImport("sync/cloud-pending.js");
const { runCloudStep } = await distImport("sync/cloud.js");
const { bindSource } = await distImport("sync/cloud-prepare.js");
const { readDirectActivity } = await distImport("sync/direct-activity.js");
const { createStore } = await distImport("store/index.js");

const origin = "https://skillar.sh";
const day = 86_400;

async function fixture(t) {
  const dir = makeTempDir();
  t.after(() => removeDir(dir));
  let clock = Date.now();
  t.mock.method(Date, "now", () => clock);
  const advance = seconds => { clock += seconds * 1000; };
  const now = () => Math.floor(clock / 1000);
  const { db: accountsDb, accounts } = await activityDb(t);
  const sid = "s".repeat(43);
  accountsDb.prepare("INSERT INTO users VALUES ('sub','fixture@example.com','','',?,?)").run(now(), now());
  accountsDb.prepare("INSERT INTO sessions VALUES (?,'sub',?)").run(sid, now() + 365 * day);
  const env = {
    GOOGLE_CLIENT_ID: "fixture", GOOGLE_CLIENT_SECRET: "fixture",
    SESSION_KEY: "fixture-session-key-at-least-32-characters", PUBLIC_ORIGIN: origin,
    ACCOUNTS: accounts, ACTIVITY_ENABLED: "true",
  };
  const browser = async (path, body) => {
    const cookie = `${SESSION_COOKIE}=${await signCookie({ sub: "sub", sid }, "session", env, now())}`;
    return activityRequest(new Request(`${origin}${path}`, {
      method: "POST", headers: { cookie, origin, "content-type": "application/json" }, body: JSON.stringify(body),
    }), env);
  };
  let offline = false;
  const fetcher = async (url, init) => offline ? new Response("{}", { status: 503 })
    : activityRequest(new Request(url, init), env);
  const source = join(dir, "activity.sqlite");
  openDb(source).close();
  const grant = await (await browser("/api/devices/grants", { scopes: ["activity:read", "activity:ingest"] })).json();
  await connectCloud(dir, { origin, grant: grant.grant }, fetcher);
  const expiry = () => accountsDb.prepare("SELECT max(expires_at) v FROM api_tokens").get().v;
  return { dir, source, browser, fetcher, accountsDb, advance, now, expiry, setOffline: v => { offline = v; } };
}

test("the login is renewed only in its last week, and then outlives the old expiry", async t => {
  const f = await fixture(t);
  const first = readConnection(f.dir);
  f.advance(22 * day);
  await runCloudStep(f.dir, f.source, { fetcher: f.fetcher });
  assert.equal(readConnection(f.dir).expiresAt, first.expiresAt);
  f.advance(2 * day);
  await runCloudStep(f.dir, f.source, { fetcher: f.fetcher });
  const renewed = readConnection(f.dir);
  assert.equal(renewed.expiresAt, f.now() + 30 * day);
  assert.deepEqual({ ...renewed, expiresAt: first.expiresAt }, first);
  f.advance(10 * day);
  const later = await runCloudStep(f.dir, f.source, { fetcher: f.fetcher, resume: true });
  assert.equal(later.phase, "local-only");
});

test("a failed renewal records why without the token and succeeds on a later try", async t => {
  const f = await fixture(t);
  const { token, expiresAt } = readConnection(f.dir);
  f.advance(25 * day);
  f.setOffline(true);
  await runCloudStep(f.dir, f.source, { fetcher: f.fetcher });
  const failure = renewalFailure(f.dir);
  assert.equal(failure.code, "remote_unavailable");
  assert.equal(failure.failedAtMs, Date.now());
  assert.equal(JSON.stringify(failure).includes(token), false);
  f.setOffline(false);
  f.advance(11 * 60);
  await runCloudStep(f.dir, f.source, { fetcher: f.fetcher, resume: true });
  assert.equal(renewalFailure(f.dir), null);
  assert.ok(readConnection(f.dir).expiresAt > expiresAt);
});

test("an expired or revoked token cannot be renewed", async t => {
  const f = await fixture(t);
  const { token, deviceId } = readConnection(f.dir);
  const renew = () => f.fetcher(`${origin}/v1/devices/renew`, {
    method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: "{}",
  });
  const before = f.expiry();
  assert.equal((await f.browser(`/api/devices/${deviceId}/revoke`, {})).status, 200);
  assert.equal((await renew()).status, 401);
  assert.equal(f.expiry(), before);
  f.accountsDb.exec("UPDATE devices SET revoked_at=NULL; UPDATE api_tokens SET revoked_at=NULL");
  f.advance(31 * day);
  assert.equal((await renew()).status, 401);
  assert.equal(f.expiry(), before);
});

test("reconnecting an expired login keeps the device and everything recorded meanwhile", async t => {
  const f = await fixture(t);
  const first = readConnection(f.dir);
  const consent = {
    mode: "managed-content", version: 1, grantedAtMs: Date.now(), serverProcessingAcknowledged: true,
    scope: { deviceId: first.deviceId, projectIds: [`device:${first.deviceId}`], rootIds: [] }, contentKinds,
  };
  f.accountsDb.prepare(`INSERT INTO device_consents
    (account_id,device_id,generation,version,consent_json,granted_at_ms)
    SELECT account_id,device_id,1,1,?,? FROM devices`).run(JSON.stringify(consent), consent.grantedAtMs);
  bindSource(f.source, first, 1);
  await assert.rejects(connectCloudDeviceFlow(f.dir, { origin, fetcher: f.fetcher, open: false }),
    { code: "already_connected" });

  f.advance(31 * day);
  const db = openDb(f.source);
  t.after(() => db.close());
  const store = createStore(db);
  const sessionId = store.upsertSession({ runtime: "codex", runtimeSessionId: "session" }, Date.now());
  for (const id of ["a", "b", "c"]) {
    store.append({ id, ts: Date.now(), kind: "search", source: "mcp", ref: { runtime: "codex" }, data: {} },
      { sessionId, method: "runtime_id" }, store.directActivityGrant());
  }
  let code;
  await connectCloudDeviceFlow(f.dir, {
    origin, fetcher: f.fetcher, open: false,
    io: { err() {}, out: text => { code ??= /연결 코드: (\S+)/.exec(text)?.[1]; } },
    // The browser approves while the CLI waits.
    wait: async () => {
      assert.equal((await f.browser("/api/devices/pending/approve", { code })).status, 200);
      f.advance(6);
    },
  });
  const again = readConnection(f.dir);
  assert.equal(again.deviceId, first.deviceId);
  assert.equal(again.instanceId, first.instanceId);
  bindSource(f.source, again, 1);
  const grant = db.prepare("SELECT value FROM meta WHERE key='cloud.directGrant'").get().value;
  assert.deepEqual(readDirectActivity(db, grant, 0, 1e9).map(row => row.values.id).sort(), ["a", "b", "c"]);
});

for (const [name, days] of [["revoked", 0], ["revoked and since expired", 31]]) {
  test(`connect on a ${name} device says to disconnect instead of waiting for an approval`, async t => {
    const f = await fixture(t);
    const { deviceId } = readConnection(f.dir);
    assert.equal((await f.browser(`/api/devices/${deviceId}/revoke`, {})).status, 200);
    f.advance(days * day);
    let out = "";
    await assert.rejects(connectCloudDeviceFlow(f.dir, {
      origin, fetcher: f.fetcher, open: false, io: { err() {}, out: text => { out += text; } },
      wait: async () => assert.fail("it waited for an approval"),
    }), { code: "device_revoked" });
    assert.match(out, /skillar sync disconnect/);
  });
}
