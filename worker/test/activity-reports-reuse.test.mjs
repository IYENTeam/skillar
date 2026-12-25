import assert from "node:assert/strict";
import test from "node:test";
import { fixture as reportFixture, publish, query, result, runtime } from "./helpers/activity-reports.mjs";
import { seed, seedSuffix, smallBatch } from "./helpers/report-scale.mjs";

const BATCHES = 60;
/** Counts and slows down the reads of uploaded records; reads of report objects are left alone. */
const slowReads = `
const reads={count:0,active:0,most:0};
class SlowReportFlow extends TestReportFlow {
  async run(event,realStep) {
    const env=this.env;
    let step=realStep,dead=false;
    // A killed run: it stops at its first read and cannot release its report; its lease ends a little later.
    const die=async()=>{
      dead=true;
      await env.ACTIVITY.prepare("UPDATE report_jobs SET lease_until=? WHERE state='running'").bind(Date.now()+200).run();
      throw new Error("killed");
    };
    if(env.TEST_DIE==="true")step={
      do:(name,options,run)=>realStep.do(name,{...options,retries:{...options.retries,delay:20,backoff:"constant"}},
        ()=>{dead=false;return run();}),
      sleep:name=>realStep.sleep(name,50),
    };
    const bucket=new Proxy(env.ACTIVITY_RAW,{get(target,key){
      const value=Reflect.get(target,key,target);
      if(key==="put")return async(name,...rest)=>{
        if(name.includes("/result/"))await scheduler.wait(Number(env.TEST_WRITE_MS));
        return value.call(target,name,...rest);
      };
      if(key==="get")return async(name,...rest)=>{
        if(name.includes("/reports/"))return value.call(target,name,...rest);
        // The first of every ten objects is slow.
        const wait=Number(env.TEST_READ_MS)*(env.TEST_SLOW==="true"&&reads.count%10===0?10:1);
        reads.count++;
        if(env.TEST_DIE==="true")return die();
        reads.most=Math.max(reads.most,++reads.active);
        try{await scheduler.wait(wait);return await value.call(target,name,...rest);}finally{reads.active--;}
      };
      return typeof value==="function"?value.bind(target):value;
    }});
    // Only the retention check of an uploaded object reads two grants in one batch.
    const accounts=new Proxy(env.ACCOUNTS,{get(target,key){
      const value=Reflect.get(target,key,target);
      if(key==="batch")return async list=>{await scheduler.wait(Number(env.TEST_GRANT_MS));return target.batch(list);};
      return typeof value==="function"?value.bind(target):value;
    }});
    const database=new Proxy(env.ACTIVITY,{get(target,key){
      if(dead)throw new Error("killed");
      const value=Reflect.get(target,key,target);
      return typeof value==="function"?value.bind(target):value;
    }});
    this.env=new Proxy({},{get:(_,key)=>key==="ACTIVITY_RAW"?bucket:key==="ACCOUNTS"?accounts:key==="ACTIVITY"?database:env[key]});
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
async function source(t, { readMs = 5, writeMs = 0, grantMs = 0, batches = BATCHES, slow = false, documents = [], make, die = false } = {}) {
  const text = value => ({ type: "text", value: String(value) });
  const f = await reportFixture(t, { suffix: seedSuffix + slowReads, flow: "SlowReportFlow",
    env: { TEST_READ_MS: text(readMs), TEST_WRITE_MS: text(writeMs), TEST_GRANT_MS: text(grantMs), TEST_SLOW: text(slow), TEST_DIE: text(die) } });
  const begin = await publish(f, [{ schemaVersion: 2, rows: [clock] }, ...documents]);
  const end = await seed(f, begin, batches, make);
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
/**
 * Opens reports that are expected to share a run. No run starts before every request is registered: here a run starts
 * at once, and one that does not see the row of a later request reads the source alone. `lateMs` delays the last one.
 */
async function openTogether(s, requests, { lateMs = 0 } = {}) {
  let release;
  const registered = new Promise(resolve => { release = resolve; });
  for (const request of requests) s.f.onStart(request.requestId, () => registered);
  const accepted = await Promise.all(requests.map(async (request, index) => {
    if (index === requests.length - 1) await new Promise(resolve => setTimeout(resolve, lateMs));
    return s.ask(request);
  }));
  release();
  return Promise.all(requests.map((request, index) => s.settle(request, accepted[index])));
}
const jobs = f => f.rows("SELECT job_id,state,lease_fence,error_code FROM report_jobs ORDER BY created_at");

test("the queries of one page make one job each and share one pass over the source", { timeout: 60000 }, async t => {
  const s = await source(t);
  await s.reads();
  const opened = await openTogether(s, page.map(selection => query(s.end, selection)));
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
  const requests = [{ kind: "session-report", sessionId: "nobody" }, page[3]].map(selection => query(s.end, selection));
  const [missing, stats] = await openTogether(s, requests, { lateMs: 500 });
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

/** Runs the clock a hundred times faster than the calls until `done`; returns the simulated minutes. */
async function hurry(s, done) {
  const started = Date.now();
  for (let minutes = 1; ; minutes++) {
    if (await done()) return minutes;
    assert.ok(minutes < 60, "never done");
    assert.equal((await s.f.send("setClock", { now: started + minutes * 60_000 })).status, 200);
    await new Promise(resolve => setTimeout(resolve, 600));
  }
}
const allEnded = s => async () => (await jobs(s.f)).every(job => ["complete", "failed"].includes(job.state));
const pages = count => Array.from({ length: count }, (_, index) => ({ schemaVersion: 2, rows: [{
  table: "sessions", key: JSON.stringify([`old-${index}`]), revision: 1, operation: "upsert", sourceOrder: index + 2,
  values: { id: `old-${index}`, runtime: "codex", runtime_session_id: `old-${index}`, conversation_id: null, client_name: null,
    cwd: null, started_at: Date.now() - 86_400_000, ended_at: null, first_prompt: "x".repeat(200), end_orders_json: "{}" } }] }));
const wide = length => (index, revision, now, total) => smallBatch(index, revision, now, total, "x".repeat(length));

for (const [name, delays] of [["checking the retention of its pages", { grantMs: 120 }], ["reading its pages", { readMs: 120 }]]) {
  test(`a snapshot that takes longer than the lease is read in one attempt: ${name}`, { timeout: 90000 }, async t => {
    const s = await source(t, { ...delays, batches: 4, documents: pages(40) });
    const requests = page.slice(2).map(selection => query(s.end, selection));
    await Promise.all(requests.map(s.ask));
    const minutes = await hurry(s, allEnded(s));
    assert.ok(minutes > 6, `${minutes} minutes`);
    assert.deepEqual((await jobs(s.f)).map(job => [job.state, job.lease_fence]), requests.map(() => ["complete", 1]));
  });
}

test("one page with many chunks keeps the lease between its chunks", { timeout: 90000 }, async t => {
  const [document] = pages(1);
  document.rows[0].values.first_prompt = "x".repeat(40 * 128 * 1024);
  const s = await source(t, { readMs: 150, batches: 4, documents: [document] });
  await s.ask(query(s.end, page[3]));
  assert.ok(await hurry(s, allEnded(s)) > 6);
  assert.deepEqual((await jobs(s.f)).map(job => [job.state, job.lease_fence]), [["complete", 1]]);
});

test("a long write keeps the lease of its report and of the others that wait", { timeout: 90000 }, async t => {
  // Four reports of about 35 parts, three groups each: the last one waits for minutes while the others are written.
  const s = await source(t, { writeMs: 350, batches: 200, make: wide(30_000) });
  const requests = [0, 1, 2, 3].map(index => query(s.end, { kind: "trace", sessionId: `session-${index}` }));
  requests.push(query(s.end, page[3]));
  await Promise.all(requests.map(s.ask));
  assert.ok(await hurry(s, allEnded(s)) > 5);
  assert.deepEqual((await jobs(s.f)).map(job => [job.state, job.lease_fence]), requests.map(() => ["complete", 1]));
});

for (const [name, when, effect] of [
  // Both make the update of the first attempt find no lease of its own.
  ["before the write", "BEFORE UPDATE OF expires_at ON report_jobs WHEN OLD.lease_fence=1", "SELECT RAISE(IGNORE);"],
  ["during the write", `AFTER INSERT ON report_objects WHEN NEW.role='result'
    AND (SELECT lease_fence FROM report_jobs WHERE job_id=NEW.job_id)=1`, "UPDATE report_jobs SET lease_until=1 WHERE job_id=NEW.job_id;"],
]) {
  test(`a lease lost ${name} leads to another attempt, not to a failed report`, { timeout: 60000 }, async t => {
    const s = await source(t);
    await s.f.db.prepare(`CREATE TRIGGER test_lapse ${when} BEGIN ${effect} END`).run();
    const status = await s.open(page[0]);
    assert.deepEqual([status.state, status.error], ["complete", null]);
    assert.deepEqual((await jobs(s.f)).map(job => job.lease_fence), [2]);
  });
}

/** Leaves the given number of calls for results: adds recorded objects that are counted but never read. */
async function leaveCalls(s, batches, left) {
  const extra = 9000 - 25 - batches - left;
  await s.f.db.prepare(`INSERT INTO content_uploads (account_id,generation,device_id,source_domain,batch_id,chunk_index,revision,
      plaintext_hash,bytes,scope_hash,object_key,key_version,state,created_at)
    WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<${extra})
    SELECT account_id,generation,device_id,source_domain,batch_id,i,revision,plaintext_hash,bytes,scope_hash,
      object_key||i,key_version,'stored',created_at FROM content_uploads,n WHERE batch_id='scale-1'`).run();
}
const id = first => `${first}0000000-0000-4000-8000-000000000000`;

test("a report that does not fit beside the others of its run is made alone", { timeout: 60000 }, async t => {
  const s = await source(t, { batches: 100, make: wide(5000) }), sessions = ["session-0", "session-1"];
  await s.open({ kind: "trace", sessionId: "session-0" });
  const [{ result_chunks: parts }] = await s.f.rows("SELECT result_chunks FROM report_jobs");
  assert.ok(parts > 3);
  // Room for one report and a half.
  await leaveCalls(s, 100, Math.floor((Math.ceil(parts / 12) * 10 + parts * 2) * 1.5));
  const opened = await openTogether(s, sessions.map(sessionId =>
    query(s.end, { kind: "trace", sessionId }, { tz: "Asia/Seoul" })));
  assert.deepEqual(opened.map(status => [status.state, status.error]), sessions.map(() => ["complete", null]));
  assert.deepEqual((await jobs(s.f)).slice(1).map(job => job.lease_fence).sort(), [1, 2]);
});

test("a report too large even alone fails with the reason, and what it spent counts for the others", { timeout: 60000 }, async t => {
  // Session 0 is large, session 1 small. Reports of one run are written in the order of their IDs.
  const s = await source(t, { batches: 100, make: (index, ...rest) => wide(index < 50 ? 30_000 : 3000)(index, ...rest) });
  // The large one writes two of its three groups and leaves less than the small one needs.
  await leaveCalls(s, 100, 80);
  const requests = [["1", "session-0"], ["2", "session-1"]].map(([first, sessionId]) =>
    query(s.end, { kind: "trace", sessionId }, { requestId: id(first) }));
  const [large, small] = await openTogether(s, requests);
  assert.deepEqual([large.state, large.error], ["failed", "report_pressure"]);
  assert.deepEqual([small.state, small.error], ["complete", null]);
  // The large one used up the shared run, so both had an attempt of their own.
  assert.deepEqual((await jobs(s.f)).map(job => job.lease_fence), [2, 2]);
});

test("a report whose runs keep dying fails after a fixed number of claims and is not read again", { timeout: 60000 }, async t => {
  const s = await source(t, { die: true });
  await s.reads();
  const status = await s.open(page[0]);
  assert.deepEqual([status.state, status.error], ["failed", "report_processing_unavailable"]);
  assert.deepEqual((await jobs(s.f)).map(job => job.lease_fence), [7]);
  // Every run got as far as its first read.
  assert.equal(await s.reads(), 7);
  await new Promise(resolve => setTimeout(resolve, 1000));
  assert.equal(await s.reads(), 0);
  assert.deepEqual((await jobs(s.f)).map(job => [job.state, job.lease_fence]), [["failed", 7]]);
});

test("the last claim of a report still counts, the one after it is refused before any read", { timeout: 60000 }, async t => {
  const s = await source(t);
  for (const [claims, tz, state, reads] of [[6, "UTC", "complete", true], [7, "Asia/Seoul", "failed", false]]) {
    const request = query(s.end, page[0], { tz });
    s.f.onStart(request.requestId, () => s.f.db.prepare(`UPDATE report_jobs SET state='running',lease_until=0,lease_fence=?
      WHERE job_id=?`).bind(claims, request.requestId).run());
    await s.reads();
    assert.equal((await s.settle(request, await s.ask(request))).state, state);
    assert.equal(await s.reads() > 0, reads);
  }
  assert.deepEqual((await jobs(s.f)).map(job => job.lease_fence), [7, 7]);
});

test("fewer batches than one page keep the lease while they are read slowly", { timeout: 60000 }, async t => {
  const s = await source(t, { readMs: 300, batches: 90 });
  await s.ask(query(s.end, page[0]));
  assert.ok(await hurry(s, allEnded(s)) > 5);
  assert.deepEqual((await jobs(s.f)).map(job => [job.state, job.lease_fence]), [["complete", 1]]);
});
