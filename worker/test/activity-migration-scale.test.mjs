// 큰 과거 기록은 complete 요청 하나에서 모든 쪽을 다시 읽어 검증한다. 그 요청의 D1 호출이 쪽 수에
// 비례하면 CLI의 30초 제한 안에 끝나지 않아 같은 요청을 끝없이 다시 보낸다(IYEN-203).
import assert from "node:assert/strict";
import test from "node:test";
import { fixture, snapshot, ref } from "./helpers/activity-migrations.mjs";

const instrumentation = `
let calls=0, afterRead=null;
const wrap=db=>{
  const statement=inner=>({inner,bind:(...args)=>statement(inner.bind(...args)),
    first:(...args)=>{calls++;return inner.first(...args);},all:()=>{calls++;return inner.all();},
    run:()=>{calls++;return inner.run();}});
  return {prepare:sql=>statement(db.prepare(sql)),
    batch:list=>{calls++;return db.batch(list.map(item=>item.inner));}};
};
fixtureActions.environment=env=>{
  const bucket=env.ACTIVITY_RAW, raw=env.ACTIVITY;
  env.ACTIVITY=wrap(raw);env.ACCOUNTS=wrap(env.ACCOUNTS);
  env.ACTIVITY_RAW={put:(...args)=>bucket.put(...args),delete:(...args)=>bucket.delete(...args),
    get:async key=>{
      const object=await bucket.get(key);
      if(afterRead!==null) {const sql=afterRead;afterRead=null;await raw.prepare(sql).run();}
      return object;
    }};
};
fixtureActions.calls=()=>{const value=calls;calls=0;return {value};};
fixtureActions.afterNextRead=(_env,_principal,input)=>{afterRead=input.sql;return {armed:true};};
`;
const events = (pages, rows) => Array.from({ length: pages }, (_, page) => ({
  schemaVersion: 2,
  rows: Array.from({ length: rows }, (_, index) => ({
    table: "events", key: `["e${page}-${index}"]`, values: { id: `e${page}-${index}`, ts: 100 },
    revision: 0, sourceOrder: 0, operation: "upsert",
  })),
}));
const success = response => {
  assert.equal(response.status, 200, JSON.stringify(response));
  return response.body;
};
async function staged(t, documents) {
  const f = await fixture(t, { sourceSuffix: instrumentation }), s = await snapshot(f, documents);
  success(await f.send("begin", s.begin));
  for (const index of documents.keys()) success(await s.stage(index));
  success(await f.send("calls", null));
  return { f, s };
}
async function completionCalls(t, documents) {
  const { f, s } = await staged(t, documents);
  assert.equal(success(await f.send("complete", ref(s.begin))).accepted, true);
  return success(await f.send("calls", null)).value;
}

test("completion D1 calls do not grow with the page count, up to the 128-page contract limit", { timeout: 300000 }, async t => {
  const one = await completionCalls(t, events(1, 1));
  assert.ok(one < 50, String(one));
  assert.equal(await completionCalls(t, events(41, 100)), one);
  assert.equal(await completionCalls(t, events(128, 78)), one);
});

test("content purged, the device revoked or the grant withdrawn during verification is never accepted", { timeout: 120000 }, async t => {
  for (const [database, sql, status] of [
    ["activity", "UPDATE content_uploads SET state='purged'", 409],
    ["activity", "UPDATE content_uploads SET created_at=0", 409],
    ["activity", "UPDATE tenant_fences SET state='closed'", undefined],
  ]) {
    const { f, s } = await staged(t, events(8, 1));
    success(await f.send("afterNextRead", { sql }));
    const denied = await f.send("complete", ref(s.begin));
    if (status === undefined) assert.notEqual(denied.status, 200, sql);
    else assert.equal(denied.status, status, `${database}: ${JSON.stringify(denied)}`);
    assert.equal((await f.rows("SELECT state FROM migration_runs"))[0].state, "staging", sql);
  }
  for (const sql of [
    "UPDATE devices SET revoked_at=1", "DELETE FROM device_consents",
  ]) {
    const { f, s } = await staged(t, events(8, 1));
    await f.accounts.prepare(sql).run();
    assert.equal((await f.send("complete", ref(s.begin))).status, 403, sql);
    assert.equal((await f.rows("SELECT state FROM migration_runs"))[0].state, "staging", sql);
  }
});
