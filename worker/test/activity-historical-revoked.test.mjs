// SPDX-License-Identifier: AGPL-3.0-only
// IYEN-212: 해제 기록 없이 해제된 기기는 과거 집계 후보에서 빠진다.
import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import test from "node:test";
import { fixture as migrationFixture, snapshot, ref } from "./helpers/activity-migrations.mjs";

const SKILL = "skill://private/00000000-0000-4000-8000-000000000001/aaaa/skill.md";
const load = id => ({ table: "events", key: JSON.stringify([id]), revision: 1, operation: "upsert", sourceOrder: 1,
  values: { id, session_id: "s1", kind: "load", ts: Date.now() - 1000, runtime: "codex", skill_uri: SKILL, data_json: "{}" } });
const browser = { kind: "browser", issuer: "https://skillar.sh", accountId: "account-a", generation: 1,
  shardId: "activity-00", deviceId: null, sessionId: "session-a-0000000000000000000000000", scopes: ["activity:read", "device:manage"] };

async function fixture(t) {
  const f = await migrationFixture(t, {
    migrations: ["0004_reports.sql", "0005_runtime.sql", "0006_dashboard_eval.sql"],
    sourceSuffix: `
import worker from "./src/activity/content-api.ts";
import { projectPendingHistoricalOverviews } from "./src/activity/historical-overview.ts";
const on=env=>({...env,ACTIVITY_INGEST_ENABLED:"true"});
fixtureActions.index=async env=>{await projectPendingHistoricalOverviews(on(env));return {};};
fixtureActions.tick=async (env,_principal,{failRead})=>{
  const warnings=[],warn=console.warn,bucket=env.ACTIVITY_RAW;let fail=failRead;
  console.warn=(...args)=>warnings.push(args.join(" "));
  const raw={get:(...a)=>{if(fail){fail=false;throw new Error("transient");}return bucket.get(...a);},
    put:(...a)=>bucket.put(...a),delete:(...a)=>bucket.delete(...a)};
  const work=[];
  try {
    worker.scheduled({cron:"*/2 * * * *"},{...on(env),ACTIVITY_RAW:raw},{waitUntil:p=>work.push(p)});
    await Promise.all(work);
  } finally {console.warn=warn;}
  return {warnings};
};
`,
  });
  await f.accounts.prepare("INSERT INTO sessions(id,user_sub,expires_at) VALUES ('session-a-0000000000000000000000000','account-a',9999999999)").run();
  return f;
}
const principalOf = deviceId => ({ kind: "device", accountId: "account-a", deviceId, generation: 1,
  shardId: "activity-00", scopes: ["activity:ingest", "activity:read"] });

async function publish(f, deviceId, pageCount = 1) {
  if (deviceId !== "device-a") {
    await f.accounts.prepare("INSERT INTO devices(account_id,device_id,created_at,revoked_at) VALUES ('account-a',?,0,NULL)")
      .bind(deviceId).run();
  }
  const device = { ...f,
    send: (name, input) => f.send(name, input, principalOf(deviceId)),
    consent: begin => f.accounts.prepare(`INSERT OR REPLACE INTO device_consents VALUES ('account-a',?,1,1,?,0)`)
      .bind(deviceId, JSON.stringify({ mode: "managed-content", version: 1, grantedAtMs: 1000,
        scope: { deviceId, projectIds: [`device:${deviceId}`], rootIds: [] }, serverProcessingAcknowledged: true,
        contentKinds: ["prompt", "query", "args", "error", "path", "span-attributes", "private-skills"],
        backfill: { ...begin.backfill, range: begin.range } })).run(),
  };
  const documents = Array.from({ length: pageCount }, (_, index) =>
    ({ schemaVersion: 2, rows: [load(`${deviceId}-${index}`)] }));
  const migration = await snapshot(device, documents, { deviceId, cut: 1, snapshotId: randomUUID(),
    projectId: `device:${deviceId}`, range: { fromMs: 0, toMs: 8_640_000_000_000_000 } });
  await device.consent(migration.begin);
  assert.equal((await device.send("begin", migration.begin)).status, 200);
  for (let index = 0; index < pageCount; index++) assert.equal((await migration.stage(index)).status, 200);
  assert.equal((await device.send("complete", ref(migration.begin))).status, 200);
  return migration.begin;
}
const revoke = (f, deviceIds) => f.accounts.prepare(`UPDATE devices SET revoked_at=1201
  WHERE device_id IN (SELECT value FROM json_each(?))`).bind(JSON.stringify(deviceIds)).run();
const tick = async (f, input = {}) => {
  const response = await f.send("tick", input);
  assert.equal(response.status, 200, JSON.stringify(response));
  return response.body.warnings;
};
const olds = count => Array.from({ length: count }, (_, index) => `old-${index}`);
const receipts = (f, deviceId) => f.rows(`SELECT batch_id FROM session_index_batches
  WHERE device_id=? AND batch_id GLOB 'snapshot:*'`, deviceId);
const usage = (f, deviceId) => f.rows("SELECT reads,exposures FROM skill_daily_usage_backfill WHERE device_id=?", deviceId);

test("revoked devices without a disconnect record do not hold the four historical slots", async t => {
  const f = await fixture(t);
  for (const id of olds(4)) await publish(f, id);
  await publish(f, "device-a");
  await revoke(f, olds(4));
  assert.deepEqual(await tick(f), []);
  assert.equal((await receipts(f, "device-a")).length, 1);
  assert.equal((await usage(f, "device-a")).length, 1);
});

test("revoked devices do not hold the slots when only the skill aggregate is left", async t => {
  const f = await fixture(t);
  for (const id of olds(4)) await publish(f, id);
  await publish(f, "device-a");
  for (let run = 0; run < 2; run++) await f.send("index", {});
  assert.equal((await receipts(f, "device-a")).length, 1);
  assert.deepEqual(await usage(f, "device-a"), []);
  await revoke(f, olds(4));
  assert.deepEqual(await tick(f), []);
  assert.equal((await usage(f, "device-a")).length, 1);
});

test("revoked devices are not retried, including partly projected ones, and visible results stay the same", async t => {
  const f = await fixture(t);
  await publish(f, "old-0", 5);
  for (const id of olds(8).slice(1)) await publish(f, id);
  const active = await publish(f, "device-a");
  await f.send("index", {});
  assert.equal((await receipts(f, "old-0")).length, 4);
  // device-a는 먼저 반영해 두고, 그 결과가 해제 기록을 채운 뒤에도 같은지 본다.
  while ((await receipts(f, "device-a")).length === 0) await f.send("index", {});
  await f.db.prepare("DELETE FROM session_index_batches WHERE device_id='old-7'").run();
  await revoke(f, olds(8));

  const activityWindow = { fromMs: Date.now() - 86_400_000, toMs: Date.now() };
  const visible = async () => {
    const profiles = await f.api("/v1/activity/dashboard/profiles", { activityWindow, disconnects: true }, browser);
    assert.equal(profiles.status, 200, await profiles.clone().text());
    const body = await profiles.json();
    return { devices: body.devices, revoked: body.revokedHistoricalActivity,
      active: await f.rows("SELECT * FROM session_facts WHERE device_id='device-a'") };
  };
  const state = () => Promise.all([
    f.rows("SELECT device_id,batch_id FROM session_index_batches WHERE device_id LIKE 'old-%' ORDER BY 1,2"),
    f.rows("SELECT device_id,batch_id,attempts FROM dispatch_outbox WHERE device_id LIKE 'old-%' ORDER BY 1,2"),
    f.rows("SELECT * FROM skill_daily_usage_backfill WHERE device_id LIKE 'old-%'"),
  ]);
  const [shown, before] = [await visible(), await state()];
  assert.equal(shown.revoked, true);
  for (let run = 0; run < 3; run++) assert.deepEqual(await tick(f), []);
  assert.deepEqual(await state(), before);
  assert.deepEqual(await visible(), shown);
  assert.equal((await usage(f, active.deviceId)).length, 1);
  assert.equal((await f.rows("SELECT * FROM historical_projection_blocks WHERE disconnect_completed_at IS NOT NULL")).length, 8);
});

test("a transient failure on a device that is not revoked is retried", async t => {
  const f = await fixture(t);
  await publish(f, "device-a");
  assert.match((await tick(f, { failRead: true })).join("\n"), /historical overview projection deferred/);
  assert.equal((await receipts(f, "device-a")).length, 0);
  assert.deepEqual(await f.rows("SELECT * FROM historical_projection_blocks"), []);
  assert.deepEqual(await tick(f), []);
  assert.equal((await receipts(f, "device-a")).length, 1);
});
