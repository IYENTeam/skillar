import assert from "node:assert/strict";
import test from "node:test";
import { fixture as reportFixture, publish, query, result, runtime } from "./helpers/activity-reports.mjs";
import { seed, seedSuffix } from "./helpers/report-scale.mjs";

const BATCHES = 60;
/** Counts and slows down the reads of uploaded records; reads of report objects are left alone. */
const slowReads = `
const reads={count:0,active:0,most:0};
class SlowReportFlow extends TestReportFlow {
  async run(event,step) {
    const env=this.env;
    const bucket=new Proxy(env.ACTIVITY_RAW,{get(target,key){
      const value=Reflect.get(target,key,target);
      if(key==="get")return async(name,...rest)=>{
        if(name.includes("/reports/"))return value.call(target,name,...rest);
        // The first of every ten objects is slow.
        const wait=Number(env.TEST_READ_MS)*(env.TEST_SLOW==="true"&&reads.count%10===0?10:1);
        reads.count++;reads.most=Math.max(reads.most,++reads.active);
        try{await scheduler.wait(wait);return await value.call(target,name,...rest);}finally{reads.active--;}
      };
      return typeof value==="function"?value.bind(target):value;
    }});
    this.env=new Proxy({},{get:(_,key)=>key==="ACTIVITY_RAW"?bucket:env[key]});
    return super.run(event,step);
  }
}
export { SlowReportFlow };
fixtureActions.takeReads=()=>{const {count,most}=reads;reads.count=0;reads.most=0;return {count,most};};
`;
const clock = { table: "recording_clock", key: "[1]", revision: 1, operation: "upsert", sourceOrder: 1,
  values: { singleton: 1, domain: "original-domain", position: 0 } };
const page = [
  { kind: "trace", sessionId: "session-0" }, { kind: "session-report", sessionId: "session-0", automated: "include" },
  { kind: "sessions", filter: {} }, { kind: "stats", filter: {} }, { kind: "flows", limit: 20, automated: "exclude" },
];
async function source(t, { readMs = 5, batches = BATCHES, slow = false } = {}) {
  const f = await reportFixture(t, { suffix: seedSuffix + slowReads, flow: "SlowReportFlow",
    env: { TEST_READ_MS: { type: "text", value: String(readMs) }, TEST_SLOW: { type: "text", value: String(slow) } } });
  const begin = await publish(f, [{ schemaVersion: 2, rows: [clock] }]);
  const end = await seed(f, begin, batches);
  await runtime(f, end, {});
  const reads = async () => (await f.send("takeReads", {})).body.count;
  const ask = async request => {
    const reply = await f.api("/v1/activity/query", request);
    assert.equal(reply.status, 202, JSON.stringify(reply.body));
    return reply.body;
  };
  const reference = (request, jobId) => ({ deviceId: request.deviceId, sourceDomain: request.sourceDomain, generation: request.generation, jobId });
  /** Waits as the page does: by the job the server named, not by the request. */
  const settle = async (request, status) => {
    for (let polls = 0; status.pending; polls++) {
      assert.ok(polls < 300, "the report never ended");
      await new Promise(resolve => setTimeout(resolve, 100));
      status = (await f.api("/v1/activity/reports/status", reference(request, status.jobId))).body;
    }
    return status;
  };
  const open = async (selection, changes) => {
    const request = query(end, selection, changes);
    return settle(request, await ask(request));
  };
  const read = (request, status) => result(f, { ...request, requestId: status.jobId });
  return { f, begin, end, reads, ask, settle, open, read, reference };
}
const jobs = f => f.rows("SELECT job_id,state,lease_fence,error_code FROM report_jobs ORDER BY created_at");

test("the queries of one page make one job each and share one pass over the source", { timeout: 60000 }, async t => {
  const s = await source(t);
  await s.reads();
  const opened = await Promise.all(page.map(selection => s.open(selection)));
  assert.deepEqual(opened.map(status => status.state), page.map(() => "complete"));
  assert.equal(new Set(opened.map(status => status.jobId)).size, page.length);
  // One object per batch and the runtime context, not five times as many.
  const shared = await s.reads();
  assert.ok(shared >= BATCHES && shared <= BATCHES + 5, `${shared} reads`);
  // The oldest record that was read bounds every report of the pass.
  const [{ oldest }] = await s.f.rows("SELECT min(created_at) oldest FROM content_uploads WHERE batch_id LIKE 'scale-%'");
  assert.deepEqual(await s.f.rows("SELECT DISTINCT expires_at FROM report_jobs"), [{ expires_at: oldest + 30 * 86_400_000 }]);
  // Each report equals the one it would have been alone.
  for (const [index, selection] of page.entries()) {
    const request = query(s.end, selection, { tz: "Etc/UTC" });
    const alone = await s.settle(request, await s.ask(request));
    const strip = value => JSON.stringify(value.payload).replace(/"generatedAt":\d+/g, "");
    assert.equal(strip((await s.read(request, opened[index])).value), strip((await s.read(request, alone)).value), selection.kind);
  }
});

test("a slow object holds up neither the order nor the other connections", { timeout: 60000 }, async t => {
  const s = await source(t, { readMs: 20, batches: 300, slow: true });
  await s.f.send("takeReads", {});
  const started = Date.now(), status = await s.open({ kind: "sessions", filter: { automated: "include" } });
  const elapsed = Date.now() - started, { most } = (await s.f.send("takeReads", {})).body;
  assert.equal(status.state, "complete");
  assert.equal((await s.read(query(s.end, page[2]), status)).value.payload.length, 6);
  assert.ok(most <= 6, `${most} reads at once`);
  // Groups of six that wait for their slowest object need about 300 / 10 * 200 ms = 6 s.
  assert.ok(elapsed < 5000, `${elapsed} ms`);
});

test("opening the same data again reads nothing and makes no job", { timeout: 60000 }, async t => {
  const s = await source(t);
  const first = await Promise.all(page.map(selection => s.open(selection)));
  const before = await jobs(s.f);
  await s.reads();
  for (const [index, selection] of page.entries()) {
    const again = await s.ask(query(s.end, selection));
    assert.deepEqual([again.state, again.jobId, again.generatedAt], ["complete", first[index].jobId, first[index].generatedAt]);
  }
  assert.equal(await s.reads(), 0);
  assert.deepEqual(await jobs(s.f), before);
});

test("a retry after the page gave up picks up the running job", { timeout: 60000 }, async t => {
  const s = await source(t, { readMs: 200 }), selection = page[0];
  const first = await s.ask(query(s.end, selection));
  while ((await jobs(s.f))[0].state !== "running") await new Promise(resolve => setTimeout(resolve, 20));
  const request = query(s.end, selection), retry = await s.ask(request);
  assert.deepEqual([retry.jobId, retry.state], [first.jobId, "running"]);
  assert.equal((await s.settle(request, retry)).state, "complete");
  assert.equal((await jobs(s.f)).length, 1);
});

test("other data, consent, time zone or query makes a new job", { timeout: 60000 }, async t => {
  const s = await source(t), selection = page[0], seen = new Set([(await s.open(selection)).jobId]);
  const fresh = async (label, status) => {
    assert.equal(status.state, "complete", label);
    assert.equal(seen.has(status.jobId), false, label);
    seen.add(status.jobId);
  };
  await fresh("time zone", await s.open(selection, { tz: "Asia/Seoul" }));
  await fresh("session", await s.open({ ...selection, sessionId: "session-1" }));
  await runtime(s.f, s.end, { tz: "Asia/Seoul" }, 2);
  await fresh("runtime context", await s.open(selection));
  await s.f.accounts.prepare(`INSERT INTO device_consents SELECT account_id,device_id,generation,8,
    json_set(consent_json,'$.version',8),0 FROM device_consents WHERE version=1`).run();
  await fresh("consent", await s.open(selection, { consentVersion: 8 }));
  // The old consent version can neither start nor join a report.
  assert.equal((await s.f.api("/v1/activity/query", query(s.end, selection))).status, 403);
});

const events = value => value.payload.map(step => step.detail.args ?? step.summary).length;
const setConsent = (s, version, change) => s.f.accounts.prepare(`INSERT INTO device_consents
  SELECT account_id,device_id,generation,${version},json_set(consent_json,'$.version',${version}${change}),0
  FROM device_consents WHERE version=1`).run();

test("withdrawn permission or consent is never answered from an earlier report", { timeout: 60000 }, async t => {
  const s = await source(t), selection = page[0], first = await s.open(selection), request = query(s.end, selection);
  const reference = s.reference(request, first.jobId);
  const refused = async label => {
    assert.equal((await s.f.api("/v1/activity/query", query(s.end, selection))).status, 403, label);
    assert.equal((await s.f.api("/v1/activity/reports/status", reference)).status, 403, label);
    assert.equal((await s.f.api("/v1/activity/reports/result", { ...reference, part: 0 })).status, 403, label);
  };
  // The device is revoked, then allowed again.
  await s.f.accounts.prepare("UPDATE devices SET revoked_at=1").run();
  await refused("revoked device");
  await s.f.accounts.prepare("UPDATE devices SET revoked_at=NULL").run();
  assert.equal((await s.ask(query(s.end, selection))).jobId, first.jobId);
  // One kind of content is no longer allowed.
  await setConsent(s, 2, `,'$.contentKinds',json('["prompt"]')`);
  await refused("narrower consent");
  assert.equal((await s.f.api("/v1/activity/query", query(s.end, selection, { consentVersion: 2 }))).status, 403);
  // Granting everything again is a new consent and gets a new report.
  await setConsent(s, 3, "");
  const granted = await s.open(selection, { consentVersion: 3 });
  assert.equal(granted.state, "complete");
  assert.notEqual(granted.jobId, first.jobId);
  await s.f.db.prepare("UPDATE tenant_fences SET state='closed'").run();
  assert.notEqual((await s.f.api("/v1/activity/query", query(s.end, selection, { consentVersion: 3 }))).status, 202);
});

test("a consent withdrawn while reports share a pass ends all of them without a result", { timeout: 60000 }, async t => {
  const s = await source(t, { readMs: 100 }), requests = page.slice(0, 3).map(selection => query(s.end, selection));
  await Promise.all(requests.map(s.ask));
  while (!(await jobs(s.f)).some(job => job.state === "running")) await new Promise(resolve => setTimeout(resolve, 20));
  await setConsent(s, 2, `,'$.contentKinds',json('["prompt"]')`);
  await new Promise(resolve => setTimeout(resolve, 4000));
  assert.equal((await jobs(s.f)).some(job => job.state === "complete"), false);
  assert.deepEqual(await s.f.rows("SELECT count(*) n FROM report_objects WHERE role='result'"), [{ n: 0 }]);
});

test("records past their retention are not shown from an earlier report", { timeout: 60000 }, async t => {
  // Session 0 began 29 days ago: 50 batches, three events each.
  const s = await source(t), selection = page[0], first = await s.open(selection);
  const before = (await s.read(query(s.end, selection), first)).value;
  assert.deepEqual([events(before), "expired" in before.coverage], [150, false]);
  // A shorter retention is a new consent: only the last ten days are left.
  await setConsent(s, 2, ",'$.retention.contentDays',10");
  const shorter = await s.open(selection, { consentVersion: 2 });
  assert.notEqual(shorter.jobId, first.jobId);
  const less = (await s.read(query(s.end, selection), shorter)).value;
  assert.ok(events(less) > 0 && events(less) < 150, `${events(less)} events`);
  assert.equal(less.coverage.expired, true);
});

test("a report ends with the oldest record in it, and the next one leaves that record out", { timeout: 60000 }, async t => {
  const s = await source(t), selection = page[0], first = await s.open(selection), now = Date.now();
  const reference = s.reference(query(s.end, selection), first.jobId);
  // Two days later the first records are past 30 days.
  assert.equal((await s.f.send("setClock", { now: now + 2 * 86_400_000 })).status, 200);
  assert.equal((await s.f.api("/v1/activity/reports/result", { ...reference, part: 0 })).status, 410);
  const next = await s.open(selection);
  assert.notEqual(next.jobId, first.jobId);
  const value = (await s.read(query(s.end, selection), next)).value;
  assert.ok(events(value) > 0 && events(value) < 150, `${events(value)} events`);
  assert.equal(value.coverage.expired, true);
});

test("a failed report is made again", { timeout: 60000 }, async t => {
  const s = await source(t), selection = page[0], first = await s.open(selection);
  await s.f.db.prepare(`UPDATE report_jobs SET state='failed',error_code='report_processing_unavailable',
    result_chunks=NULL,result_bytes=NULL,result_hash=NULL`).run();
  const again = await s.open(selection);
  assert.equal(again.state, "complete");
  assert.notEqual(again.jobId, first.jobId);
});

test("a reason that concerns one report leaves the others of the same pass alone", { timeout: 60000 }, async t => {
  const s = await source(t);
  await s.reads();
  const [missing, stats] = await Promise.all([s.open({ kind: "session-report", sessionId: "nobody" }), s.open(page[3])]);
  assert.deepEqual([missing.state, missing.error, stats.state], ["failed", "session_not_found", "complete"]);
  assert.ok(await s.reads() <= BATCHES + 5);
});

test("a report held by a run that died is taken over when its lease ends", { timeout: 60000 }, async t => {
  const s = await source(t), request = query(s.end, page[0]), started = Date.now();
  s.f.onStart(request.requestId, () => s.f.db.prepare(`UPDATE report_jobs SET state='running',lease_fence=1,lease_until=?`)
    .bind(started + 3000).run());
  const status = await s.settle(request, await s.ask(request));
  assert.equal(status.state, "complete");
  assert.ok(Date.now() - started >= 3000);
  assert.deepEqual((await jobs(s.f)).map(job => job.lease_fence), [2]);
});

test("a pass longer than its lease keeps its reports", { timeout: 90000 }, async t => {
  const s = await source(t, { readMs: 40, batches: 400 }), request = query(s.end, page[0]), started = Date.now();
  const accepted = await s.ask(request);
  while ((await jobs(s.f))[0].state !== "running") await new Promise(resolve => setTimeout(resolve, 20));
  const [{ lease_until: claimed }] = await s.f.rows("SELECT lease_until FROM report_jobs");
  // The clock runs a hundred times faster than the reads: four minutes pass, twice the lease.
  let minutes = 0;
  while (minutes < 4) {
    assert.equal((await s.f.send("setClock", { now: started + ++minutes * 60_000 })).status, 200);
    await new Promise(resolve => setTimeout(resolve, 600));
  }
  const [{ state, lease_until: renewed }] = await s.f.rows("SELECT state,lease_until FROM report_jobs");
  assert.ok(state === "complete" || renewed > claimed, JSON.stringify({ state, claimed, renewed }));
  assert.equal((await s.settle(request, accepted)).state, "complete");
  assert.deepEqual((await jobs(s.f)).map(job => job.lease_fence), [1]);
});
