import assert from "node:assert/strict";
import test from "node:test";
import { fixture as reportFixture, publish, query, result, runtime } from "./helpers/activity-reports.mjs";
import { seed, seedSuffix } from "./helpers/report-scale.mjs";

/** The real hub class, with slow and counted object reads in the run and in its readers. */
const suffix = `
import { AccountHub } from "./src/activity/account-hub.ts";
const seen={reads:0,ownReads:0,requests:0,most:0,readers:new Set()};
let readMs=5,direct=false,breakReader=null;
const slow=(env,count)=>{
  let active=0;
  const bucket=new Proxy(env.ACTIVITY_RAW,{get(target,key){
    const value=Reflect.get(target,key,target);
    if(key==="get")return async(name,...rest)=>{
      if(name.includes("/reports/"))return value.call(target,name,...rest);
      count();seen.most=Math.max(seen.most,++active);
      try{await scheduler.wait(readMs);return await value.call(target,name,...rest);}finally{active--;}
    };
    return typeof value==="function"?value.bind(target):value;
  }});
  return new Proxy({},{get:(_,key)=>key==="ACTIVITY_RAW"?bucket:env[key]});
};
export class ReadingHub extends AccountHub {
  constructor(ctx,env){super(ctx,slow({ACTIVITY:env.ACTIVITY,ACCOUNTS:env.ACCOUNTS,ACTIVITY_RAW:env.ACTIVITY_RAW,ACCOUNT_HUB:env.ACCOUNT_HUB,
    CONTENT_KEYRING:env.CONTENT_KEYRING},()=>seen.reads++));}
  async fetch(request){
    if(!request.url.endsWith("/read-batches"))return super.fetch(request);
    seen.requests++;seen.readers.add(this.ctx.id.toString());
    const {reader}=await request.clone().json(), response=await super.fetch(request);
    if(!breakReader?.readers.includes(reader))return response;
    const {how,always}=breakReader;
    if(!always)breakReader={...breakReader,readers:breakReader.readers.filter(item=>item!==reader)};
    if(how==="throws")throw new Error("reader died");
    // The object goes away in the middle of its answer: the stream ends without its last line.
    const text=await response.text();
    if(how==="skips its last batches"){const lines=text.split("\\n");return new Response([...lines.slice(0,-3),lines.at(-1)].join("\\n"));}
    return new Response(text.slice(0,text.lastIndexOf("\\n",text.length/2)+1));
  }
}
class FanOutFlow extends TestReportFlow {
  async run(event,step){
    const env=slow(this.env,()=>seen.ownReads++);
    this.env=new Proxy({},{get:(_,key)=>key==="ACCOUNT_HUB"&&direct?undefined:env[key]});
    return super.run(event,step);
  }
}
export { FanOutFlow };
fixtureActions.set=(_env,_principal,input)=>{if("readMs"in input)readMs=input.readMs;if("direct"in input)direct=input.direct;
  if("breakReader"in input)breakReader=input.breakReader;return {};};
fixtureActions.seen=()=>{const {readers,...counts}=seen;seen.reads=seen.ownReads=seen.requests=seen.most=0;seen.readers=new Set();
  return {...counts,readers:readers.size};};
fixtureActions.callReader=async(env,_principal,{name,body})=>{
  const response=await env.ACCOUNT_HUB.get(env.ACCOUNT_HUB.idFromName(name)).fetch("https://hub.internal/read-batches",
    {method:"POST",body:JSON.stringify(body)});
  return {status:response.status,text:await response.text()};
};
`;
const clock = { table: "recording_clock", key: "[1]", revision: 1, operation: "upsert", sourceOrder: 1,
  values: { singleton: 1, domain: "original-domain", position: 0 } };
const trace = { kind: "trace", sessionId: "session-0" };
const page = [trace, { kind: "session-report", sessionId: "session-0", automated: "include" },
  { kind: "sessions", filter: { automated: "include" } }, { kind: "stats", filter: {} }, { kind: "flows", limit: 20, automated: "exclude" }];

async function source(t, batches = 400) {
  const f = await reportFixture(t, { suffix: seedSuffix + suffix, flow: "FanOutFlow",
    exports: { ReadingHub: { type: "durable-object", storage: "sqlite" } },
    env: { ACCOUNT_HUB: { type: "durable-object", worker: "activity-migrations-fixture", exportName: "ReadingHub" } } });
  const begin = await publish(f, [{ schemaVersion: 2, rows: [clock] }]);
  const end = await seed(f, begin, batches);
  await runtime(f, end, {});
  const ask = async (selection, changes) => {
    const request = query(end, selection, changes), reply = await f.api("/v1/activity/query", request);
    assert.equal(reply.status, 202, JSON.stringify(reply.body));
    return { request, status: reply.body };
  };
  const settle = async ({ request, status }) => {
    for (let polls = 0; status.pending; polls++) {
      assert.ok(polls < 900, "the report never ended");
      await new Promise(resolve => setTimeout(resolve, 100));
      status = (await f.api("/v1/activity/reports/status", { deviceId: request.deviceId, sourceDomain: request.sourceDomain,
        generation: request.generation, jobId: status.jobId })).body;
    }
    return { request, status };
  };
  const open = async (selection, changes) => settle(await ask(selection, changes));
  const payload = async ({ request, status }) => (await result(f, { ...request, requestId: status.jobId })).value;
  const seen = async () => (await f.send("seen", {})).body;
  const set = input => f.send("set", input);
  const reading = async () => {
    while ((await f.rows("SELECT state FROM report_jobs"))[0]?.state !== "running") await new Promise(resolve => setTimeout(resolve, 10));
    // Every reader waits for its first objects.
    while (((await seen()).reads) === 0) await new Promise(resolve => setTimeout(resolve, 10));
  };
  return { f, end, ask, settle, open, payload, seen, set, reading };
}
const jobs = f => f.rows("SELECT state,lease_fence,error_code FROM report_jobs ORDER BY created_at");
const plain = value => JSON.stringify({ ...value, generatedAt: 0 }).replace(/"generatedAt":\d+/g, "");

test("readers with six connections each give the same reports as one run", { timeout: 90000 }, async t => {
  const s = await source(t);
  await s.seen();
  const shared = await Promise.all(page.map(selection => s.open(selection)));
  const counts = await s.seen();
  assert.deepEqual(shared.map(item => item.status.state), page.map(() => "complete"));
  assert.equal(counts.reads, 400);
  // Only the runtime context and the snapshot are read by the run itself.
  assert.ok(counts.ownReads < 10, JSON.stringify(counts));
  assert.equal(counts.readers, 16);
  assert.ok(counts.most <= 6, JSON.stringify(counts));
  assert.ok(counts.requests <= 32, JSON.stringify(counts));
  await s.set({ direct: true });
  for (const [index, selection] of page.entries()) {
    const alone = await s.open(selection, { tz: "Etc/UTC" });
    assert.equal(plain(await s.payload(shared[index])), plain(await s.payload(alone)), selection.kind);
  }
  assert.equal((await s.seen()).requests, 0);
});

test("a source with few batches wakes no reader", { timeout: 60000 }, async t => {
  const s = await source(t, 60);
  await s.seen();
  assert.equal((await s.open(trace)).status.state, "complete");
  assert.equal((await s.seen()).requests, 0);
});

test("a device that keeps more than 9,000 batches gets its report", { timeout: 300000 }, async t => {
  const s = await source(t, 9300);
  await s.set({ readMs: 1 });
  await s.seen();
  const opened = await s.open(page[2]);
  assert.deepEqual([opened.status.state, opened.status.error], ["complete", null]);
  assert.equal((await s.payload(opened)).payload.length, 9300 / 50);
  assert.equal((await s.seen()).reads, 9300);
  // One run alone may not make that many calls.
  await s.set({ direct: true });
  const alone = await s.open(page[2], { tz: "Asia/Seoul" });
  assert.deepEqual([alone.status.state, alone.status.error], ["failed", "report_pressure"]);
});

for (const [name, change] of [
  ["the consent is narrowed", s => s.f.accounts.prepare(`INSERT INTO device_consents SELECT account_id,device_id,generation,2,
    json_set(consent_json,'$.version',2,'$.contentKinds',json('["prompt"]')),0 FROM device_consents WHERE version=1`).run()],
  ["the consent is replaced by an equal one", s => s.f.accounts.prepare(`INSERT INTO device_consents
    SELECT account_id,device_id,generation,2,json_set(consent_json,'$.version',2),0 FROM device_consents WHERE version=1`).run()],
  ["the device is disconnected", s => s.f.accounts.prepare("UPDATE devices SET revoked_at=1").run()],
  ["the account is closed", s => s.f.db.prepare("UPDATE tenant_fences SET state='closed'").run()],
]) {
  test(`no result is left when ${name} while the readers run`, { timeout: 60000 }, async t => {
    const s = await source(t);
    await s.set({ readMs: 300 });
    await Promise.all(page.slice(0, 3).map(selection => s.ask(selection)));
    await s.reading();
    await change(s);
    await new Promise(resolve => setTimeout(resolve, 5000));
    assert.equal((await jobs(s.f)).some(job => job.state === "complete"), false);
    assert.deepEqual(await s.f.rows("SELECT count(*) n FROM report_objects WHERE role='result'"), [{ n: 0 }]);
  });
}

test("a batch purged while the readers run is not in any result", { timeout: 60000 }, async t => {
  const s = await source(t);
  await s.set({ readMs: 300 });
  const asked = await s.ask(trace);
  await s.reading();
  // The first batch of the session; its reader has already asked for it.
  await s.f.db.prepare("UPDATE content_uploads SET state='purged' WHERE batch_id='scale-1'").run();
  const opened = await s.settle(asked), value = await s.payload(opened);
  assert.equal(opened.status.state, "complete");
  assert.equal(value.coverage.expired, true);
  assert.equal(value.payload.length, 49 * 3);
  assert.deepEqual((await jobs(s.f)).map(job => job.lease_fence), [2]);
});

for (const [how, readers] of [["throws", [3]], ["ends early", [3]], ["throws", [0, 5, 11]], ["ends early", [0, 5, 11]]]) {
  test(`readers that die fail only the attempt: ${readers.length} that ${how}`, { timeout: 60000 }, async t => {
    const s = await source(t);
    await s.set({ breakReader: { readers, how } });
    const opened = await s.open(trace);
    assert.deepEqual([opened.status.state, opened.status.error], ["complete", null]);
    assert.equal((await s.payload(opened)).payload.length, 150);
    assert.deepEqual((await jobs(s.f)).map(job => job.lease_fence), [2]);
  });
}

const none = async s => assert.deepEqual(await s.f.rows("SELECT count(*) n FROM report_objects WHERE role='result'"), [{ n: 0 }]);
for (const how of ["throws", "ends early"]) {
  test(`a report of which some readers never answer fails and shows no part of itself: they ${how}`, { timeout: 60000 }, async t => {
    const s = await source(t), requests = page.map(selection => query(s.end, selection));
    await s.set({ breakReader: { readers: [2, 9], how, always: true } });
    // The last attempt each report has.
    s.f.onStart(requests[0].requestId, () => s.f.db.prepare("UPDATE report_jobs SET lease_fence=6").run());
    const request = requests[0], reply = await s.f.api("/v1/activity/query", request);
    const { status } = await s.settle({ request, status: reply.body });
    assert.deepEqual([status.state, status.error, status.result], ["failed", "report_processing_unavailable", null]);
    await none(s);
  });
}

for (const [name, readers] of [["in the middle", [4]], ["at the very end", [15]]]) {
  test(`a reader that says it is done but left out batches ${name} never makes a report`, { timeout: 60000 }, async t => {
    const s = await source(t);
    await s.set({ breakReader: { readers, how: "skips its last batches", always: true } });
    const { status } = await s.open(trace);
    assert.deepEqual([status.state, status.error, status.result], ["failed", "source_gap", null]);
    await none(s);
  });
}

test("a changed object found by a reader ends without a result", { timeout: 60000 }, async t => {
  const s = await source(t);
  const [stored] = await s.f.rows("SELECT object_key FROM content_uploads WHERE batch_id='scale-200'");
  const [other] = await s.f.rows("SELECT object_key FROM content_uploads WHERE batch_id='scale-201'");
  await s.f.bucket.put(stored.object_key, await (await s.f.bucket.get(other.object_key)).arrayBuffer());
  await s.ask(trace);
  await s.reading();
  await new Promise(resolve => setTimeout(resolve, 2500));
  assert.equal((await jobs(s.f)).some(job => job.state === "complete"), false);
  assert.deepEqual(await s.f.rows("SELECT count(*) n FROM report_objects WHERE role='result'"), [{ n: 0 }]);
});

test("a reader answers only under its own name and with a valid consent", { timeout: 60000 }, async t => {
  const s = await source(t, 60), { deviceId, sourceDomain, generation, consentVersion, projectId, rootId, range, backfill } = s.end;
  const body = { accountId: "account-a", reader: 0, range: { sequence: 0, through: 3, journalThrough: null },
    scope: { deviceId, sourceDomain, generation, consentVersion, projectId, rootId, range, backfill } };
  const name = JSON.stringify(["report-reader", "account-a", generation, deviceId, sourceDomain, 0]);
  const call = async (as, changes = {}) => (await s.f.send("callReader", { name: as, body: { ...body, ...changes } })).body;
  assert.match((await call(name)).text, /\{"done":true\}$/);
  assert.equal((await call("account-a")).status, 403);
  assert.equal((await call(name, { accountId: "account-b" })).status, 403);
  assert.equal((await call(name, { extra: 1 })).status, 403);
  await s.f.accounts.prepare("UPDATE devices SET revoked_at=1").run();
  assert.deepEqual(await call(name), { status: 200, text: '{"failed":"other"}' });
});
