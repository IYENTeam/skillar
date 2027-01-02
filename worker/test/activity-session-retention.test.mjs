// SPDX-License-Identifier: AGPL-3.0-only
import assert from "node:assert/strict";
import test from "node:test";
import { fixture, ingest, publish, query, result, runtime } from "./helpers/activity-reports.mjs";

const DAY = 86_400_000;
const row = (table, key, values, revision) => ({
  table, key: JSON.stringify([key]), revision, operation: "upsert", sourceOrder: revision, values });
const event = (id, sessionId, ts, kind, revision) => row("events", id, {
  id, ts, kind, source: "mcp", session_id: sessionId, attribution_method: "runtime_id",
  attribution_reason: null, runtime: "codex", trace_id: null, load_id: null,
  skill_uri: kind === "load" ? "skill://private/11111111-1111-4111-8111-111111111111/SKILL.md" : null,
  text: null, text_length: null, text_digest: null,
  data_json: kind === "search" ? JSON.stringify({ abstained: { reason: "none" } }) : "{}",
  tool_use_id: null, turn_key: null, call_id: null, span_id: null, source_key: null,
  recording_orders_json: "{}" }, revision);

const scope = b => ({ deviceId: b.deviceId, sourceDomain: b.sourceDomain, generation: b.generation,
  consentVersion: b.consentVersion, projectId: b.projectId, rootId: b.rootId, range: b.range, backfill: b.backfill });
async function read(f, path, begin, extra = {}) {
  const r = await f.api(path, { ...scope(begin), ...extra });
  assert.equal(r.status, 200, `${path} ${JSON.stringify(r.body)}`);
  return r.body;
}

test("the session list and overview leave out the records the report leaves out", { timeout: 60000 }, async t => {
  const f = await fixture(t), now = Date.now();
  const begin = await publish(f, [{ schemaVersion: 2, rows: [] }], { backfill: null });
  const first = [event("s1", "mixed", now - 9000, "search", 2), event("l1", "mixed", now - 8000, "load", 2),
    event("s2", "gone", now - 7000, "search", 2), event("l2", "searched", now - 6000, "load", 2)];
  await ingest(f, begin, first);
  const window = { activityWindow: { fromMs: now - DAY, toMs: now + DAY } };
  const before = await read(f, "/v1/activity/sessions", begin);
  assert.equal(before.expired, undefined);
  assert.equal((await read(f, "/v1/activity/overview", begin, window)).expired, undefined);

  const { runtimes } = await read(f, "/v1/activity/sessions/filter-options", begin);

  // The first batch was uploaded long before the retention period; the second one is new.
  await f.db.prepare("UPDATE content_uploads SET created_at=1 WHERE source_domain=? AND batch_id IN " +
    "(SELECT batch_id FROM ingest_receipts WHERE sequence=1)").bind(begin.sourceDomain).run();
  await ingest(f, begin, [event("s3", "mixed", now - 5000, "search", 3),
    event("s4", "searched", now - 4000, "search", 3)], { sequence: 2, from: 2, through: 3 });

  const list = await read(f, "/v1/activity/sessions", begin);
  assert.equal(list.expired, true);
  assert.deepEqual(list.sessions.map(s => [s.sessionId, s.searches, s.reads, s.events]),
    [["searched", 1, 0, 1], ["mixed", 1, 0, 1]]);
  assert.equal((await read(f, "/v1/activity/sessions/count", begin)).total, 2);
  assert.equal((await read(f, "/v1/activity/sessions/count", begin, { searchWithoutRead: true })).total, 2);
  assert.equal((await read(f, "/v1/activity/sessions/count", begin, window)).total, 2);
  assert.deepEqual((await read(f, "/v1/activity/sessions", begin, { searchWithoutRead: true })).sessions.length, 2);
  assert.deepEqual((await read(f, "/v1/activity/sessions/filter-options", begin)).runtimes, [{ runtime: runtimes[0].runtime, sessions: 2 }]);
  const overview = await read(f, "/v1/activity/overview", begin, window);
  assert.deepEqual([overview.sessions, overview.searches, overview.reads, overview.searchWithoutRead, overview.expired],
    [2, 2, 0, 2, true]);
  assert.equal((await read(f, "/v1/activity/sessions/events", begin, { sessionId: "mixed" })).events.length, 1);
  assert.deepEqual((await read(f, "/v1/activity/sessions/metrics", begin, { sessionIds: ["gone"] })).rows, []);

  // The report of the same connection counts the same records.
  await runtime(f, { ...begin, cut: 3 }, {});
  const request = query(begin, { kind: "sessions", filter: {} }), finished = f.finished(request.requestId);
  assert.equal((await f.api("/v1/activity/query", request)).status, 202);
  assert.equal((await finished).state, "complete");
  const report = (await result(f, request)).value.payload;
  assert.deepEqual(report.map(s => s.id).sort(), ["mixed", "searched"]);
});

test("read skills follow the retention boundary once the new index is filled", { timeout: 60000 }, async t => {
  const f = await fixture(t, { suffix: `
import { fillSkillReadIndex } from "./src/activity/skill-read-fill.ts";
fixtureActions.fill=async env=>{await fillSkillReadIndex({...env,ACTIVITY_INGEST_ENABLED:"true"});return {};};` }), now = Date.now();
  const begin = await publish(f, [{ schemaVersion: 2, rows: [] }], { backfill: null });
  const ids = { old: "11111111-1111-4111-8111-111111111111", both: "22222222-2222-4222-8222-222222222222", new: "33333333-3333-4333-8333-333333333333" };
  const name = uri => Object.keys(ids).find(key => uri.includes(ids[key]));
  const skill = n => `skill://private/${ids[n]}/SKILL.md`;
  const load = (id, session, at, which, revision = 2) => { const made = event(id, session, at, "load", revision); return { ...made, values: { ...made.values, skill_uri: skill(which) } }; };
  await ingest(f, begin, [load("l1", "mixed", now - 9000, "old"), load("l2", "mixed", now - 8000, "both")]);
  await f.db.prepare("UPDATE content_uploads SET created_at=1 WHERE source_domain=?").bind(begin.sourceDomain).run();
  await ingest(f, begin, [load("l3", "mixed", now - 5000, "both", 3), load("l4", "mixed", now - 4000, "new", 3)],
    { sequence: 2, from: 2, through: 3 });
  const chips = async () => {
    const list = await read(f, "/v1/activity/sessions", begin);
    return { pending: list.skillsPending, skills: list.sessions[0].skills.map(s => [name(s.skillId), s.reads]) };
  };
  // 이전 버전에서 올라온 출처처럼 다시 채워야 하는 상태로 둔다.
  await f.db.prepare("UPDATE skill_read_sources SET completed_at=NULL").run();
  const oldRows = (await f.db.prepare("SELECT * FROM session_skill_reads").all()).results;
  assert.equal((await chips()).pending, true);
  assert.equal((await read(f, "/v1/activity/skills/reads", begin, { skillId: ids.old })).skillsPending, true);
  await f.db.prepare("DELETE FROM skill_read_events").run();
  assert.equal((await f.send("fill", {})).status, 200);
  assert.deepEqual(await chips(), { pending: undefined, skills: [["both", 1], ["new", 1]] });
  assert.equal((await read(f, "/v1/activity/sessions/count", begin, { skillId: ids.old })).total, 0);
  assert.equal((await read(f, "/v1/activity/sessions/count", begin, { skillId: ids.both })).total, 1);
  const usage = await read(f, "/v1/activity/skill-usage", begin);
  assert.deepEqual(usage.rows.filter(r => r.reads > 0).map(r => name(r.skillUri)).sort(), ["both", "new"]);
  assert.deepEqual((await f.db.prepare("SELECT * FROM session_skill_reads").all()).results, oldRows);
});

test("after the retention sweep the list, overview, report and skill screen still agree", { timeout: 60000 }, async t => {
  const f = await fixture(t, { suffix: `
import { fillSkillReadIndex } from "./src/activity/skill-read-fill.ts";
import { sweepSourceContent } from "./src/activity/content-retention.ts";
fixtureActions.fill=async env=>{await fillSkillReadIndex({...env,ACTIVITY_INGEST_ENABLED:"true"});return {};};
fixtureActions.sweepContent=env=>sweepSourceContent(env);` }), now = Date.now(), long = now - 45 * DAY;
  const begin = await publish(f, [{ schemaVersion: 2, rows: [] }], { backfill: null });
  const ids = { a: "11111111-1111-4111-8111-111111111111", b: "22222222-2222-4222-8222-222222222222", gone: "33333333-3333-4333-8333-333333333333" };
  const name = uri => Object.keys(ids).find(key => uri.includes(ids[key]));
  const load = (id, at, which, revision) => { const made = event(id, "mixed", at, "load", revision);
    return { ...made, values: { ...made.values, skill_uri: `skill://private/${ids[which]}/SKILL.md` } }; };
  // The first upload is past retention. The second is new but carries an event that happened long ago.
  await ingest(f, begin, [load("l1", now - 9000, "gone", 2), load("l2", now - 8000, "a", 2)]);
  await f.db.prepare("UPDATE content_uploads SET created_at=1 WHERE source_domain=?").bind(begin.sourceDomain).run();
  await ingest(f, begin, [load("l3", long, "a", 3), load("l4", now - 4000, "b", 3)], { sequence: 2, from: 2, through: 3 });
  assert.equal((await f.send("fill", {})).status, 200);
  const window = { activityWindow: { fromMs: now - 60 * DAY, toMs: now + DAY } };
  const screens = async () => {
    const list = await read(f, "/v1/activity/sessions", begin);
    const usage = await read(f, "/v1/activity/skill-usage", begin, { days: 90 });
    const first = {};
    for (const [key, skillId] of Object.entries(ids)) first[key] = (await read(f, "/v1/activity/skills/reads", begin, { skillId })).totalSessions;
    return {
      list: [list.sessions[0].reads, list.sessions[0].skills.map(s => [name(s.skillId), s.reads]).sort()],
      overview: (await read(f, "/v1/activity/overview", begin, window)).reads,
      filtered: (await read(f, "/v1/activity/sessions/count", begin, { skillId: ids.a })).total,
      usage: usage.rows.filter(r => r.reads > 0).map(r => [name(r.skillUri), r.reads]).sort(),
      first,
    };
  };
  const expected = { list: [2, [["a", 1], ["b", 1]]], overview: 2, filtered: 1, usage: [["a", 1], ["b", 1]], first: { a: 1, b: 1, gone: 0 } };
  assert.deepEqual(await screens(), expected);
  assert.equal((await f.send("sweepContent", {})).status, 200);
  assert.deepEqual(await screens(), expected);
  assert.deepEqual((await f.db.prepare("SELECT event_id FROM skill_read_events ORDER BY event_id").all()).results.map(r => r.event_id), ["l3", "l4"]);
  assert.deepEqual((await f.db.prepare("SELECT SUM(reads) AS reads, MIN(bucket) AS bucket FROM skill_read_rollup").all()).results, [{ reads: 2, bucket: 3 }]);

  await runtime(f, { ...begin, cut: 3 }, {});
  const request = query(begin, { kind: "sessions", filter: {} }), finished = f.finished(request.requestId);
  assert.equal((await f.api("/v1/activity/query", request)).status, 202);
  assert.equal((await finished).state, "complete");
  const [report] = (await result(f, request)).value.payload;
  assert.deepEqual([report.requests.load.total, report.skills.map(name).sort()], [2, ["a", "b"]]);
});

for (const lost of [false, true]) {
  test(lost ? "a skill the old index lost by event time shows again and matches the report"
    : "a source without expired records shows the same values after switching to the new index", { timeout: 60000 }, async t => {
    const f = await fixture(t, { suffix: `
import { fillSkillReadIndex } from "./src/activity/skill-read-fill.ts";
import { sweepSourceContent } from "./src/activity/content-retention.ts";
fixtureActions.fill=async env=>{await fillSkillReadIndex({...env,ACTIVITY_INGEST_ENABLED:"true"});return {};};
fixtureActions.sweepContent=env=>sweepSourceContent(env);` }), now = Date.now();
    const begin = await publish(f, [{ schemaVersion: 2, rows: [] }], { backfill: null });
    const ids = { a: "11111111-1111-4111-8111-111111111111", b: "22222222-2222-4222-8222-222222222222" };
    const name = uri => Object.keys(ids).find(key => uri.includes(ids[key]));
    const load = (id, at, which) => { const made = event(id, "mixed", at, "load", 2);
      return { ...made, values: { ...made.values, skill_uri: `skill://private/${ids[which]}/SKILL.md` } }; };
    await ingest(f, begin, [load("l1", lost ? now - 45 * DAY : now - 9000, "a"), load("l2", now - 8000, "b")]);
    assert.equal((await f.send("sweepContent", {})).status, 200);
    await f.db.prepare("UPDATE skill_read_sources SET completed_at=NULL").run();
    const window = { activityWindow: { fromMs: now - 60 * DAY, toMs: now + DAY } };
    const screens = async () => {
      const list = await read(f, "/v1/activity/sessions", begin);
      const overview = await read(f, "/v1/activity/overview", begin, window);
      const usage = await read(f, "/v1/activity/skill-usage", begin, { days: 90 });
      const first = {}, filtered = {};
      for (const [key, skillId] of Object.entries(ids)) {
        first[key] = (await read(f, "/v1/activity/skills/reads", begin, { skillId })).totalSessions;
        filtered[key] = (await read(f, "/v1/activity/sessions/count", begin, { skillId })).total;
      }
      return {
        list: [list.sessions[0].reads, list.sessions[0].skills.map(s => [name(s.skillId), s.reads]).sort()],
        overview: [overview.sessions, overview.reads], filtered, first,
        usage: usage.rows.filter(r => r.reads > 0).map(r => [name(r.skillUri), r.reads]).sort(),
      };
    };
    const both = { list: [2, [["a", 1], ["b", 1]]], overview: [1, 2], filtered: { a: 1, b: 1 }, first: { a: 1, b: 1 },
      usage: [["a", 1], ["b", 1]] };
    const before = await screens();
    if (lost) assert.deepEqual([before.list, before.filtered.a, before.first.a], [[2, [["b", 1]]], 0, 0]);
    else assert.deepEqual(before, both);
    assert.equal((await f.send("fill", {})).status, 200);
    assert.deepEqual(await screens(), both);

    await runtime(f, { ...begin, cut: 2 }, {});
    const request = query(begin, { kind: "sessions", filter: {} }), finished = f.finished(request.requestId);
    assert.equal((await f.api("/v1/activity/query", request)).status, 202);
    assert.equal((await finished).state, "complete");
    const [report] = (await result(f, request)).value.payload;
    assert.deepEqual([report.requests.load.total, report.skills.map(name).sort()], [2, ["a", "b"]]);
  });
}

test("a source stays unfilled and says so while a kept original cannot be read", { timeout: 60000 }, async t => {
  const f = await fixture(t, { suffix: `
import { fillSkillReadIndex } from "./src/activity/skill-read-fill.ts";
fixtureActions.fill=async env=>{await fillSkillReadIndex({...env,ACTIVITY_INGEST_ENABLED:"true"});return {};};` }), now = Date.now();
  const begin = await publish(f, [{ schemaVersion: 2, rows: [] }], { backfill: null });
  await ingest(f, begin, [event("l1", "mixed", now - 5000, "load", 2)]);
  // 이전 버전에서 올라온 출처처럼 다시 채워야 하는 상태로 둔다.
  await f.db.prepare("UPDATE skill_read_sources SET completed_at=NULL").run();
  await f.db.prepare("DELETE FROM skill_read_events").run();
  const kept = await f.db.prepare("SELECT object_key FROM content_uploads WHERE source_domain=? AND revision>0")
    .bind(begin.sourceDomain).all();
  for (const { object_key } of kept.results) await f.bucket.delete(object_key);
  assert.equal((await f.send("fill", {})).status, 200);
  assert.deepEqual((await f.db.prepare("SELECT completed_at FROM skill_read_sources").all()).results, [{ completed_at: null }]);
  assert.equal((await read(f, "/v1/activity/sessions", begin)).skillsPending, true);
  assert.equal((await read(f, "/v1/activity/skills/reads", begin, { skillId: "11111111-1111-4111-8111-111111111111" })).skillsPending, true);
  assert.equal((await read(f, "/v1/activity/skill-usage", begin)).skillsPending, true);
});

test("a connection with no earlier originals starts filled and shows no notice", { timeout: 60000 }, async t => {
  const f = await fixture(t), now = Date.now();
  const begin = await publish(f, [{ schemaVersion: 2, rows: [] }], { backfill: null });
  // 이벤트가 없는 첫 스냅샷 뒤에 수집을 시작하는 새 연결.
  await ingest(f, begin, [event("l1", "mixed", now - 5000, "load", 2)]);
  const list = await read(f, "/v1/activity/sessions", begin);
  assert.equal(list.skillsPending, undefined);
  assert.deepEqual(list.sessions[0].skills.map(s => s.reads), [1]);
});

test("an event uploaded again at a higher revision counts once, as the report does", { timeout: 60000 }, async t => {
  const f = await fixture(t, { suffix: `
import { fillSkillReadIndex } from "./src/activity/skill-read-fill.ts";
fixtureActions.fill=async env=>{await fillSkillReadIndex({...env,ACTIVITY_INGEST_ENABLED:"true"});return {};};` }), now = Date.now();
  const begin = await publish(f, [{ schemaVersion: 2, rows: [] }], { backfill: null });
  const skillId = "11111111-1111-4111-8111-111111111111";
  await ingest(f, begin, [event("l1", "mixed", now - 5000, "load", 2)]);
  await ingest(f, begin, [event("l1", "mixed", now - 5000, "load", 3)], { sequence: 2, from: 2, through: 3 });
  await f.db.prepare("UPDATE skill_read_sources SET completed_at=NULL").run();
  const reads = async () => {
    const list = await read(f, "/v1/activity/sessions", begin);
    const usage = await read(f, "/v1/activity/skill-usage", begin);
    assert.equal(list.expired, undefined);
    return [list.sessions[0].skills.map(s => s.reads), usage.rows.filter(r => r.reads > 0).map(r => r.reads)];
  };
  assert.deepEqual(await reads(), [[2], [2]]);
  assert.equal((await f.send("fill", {})).status, 200);
  assert.deepEqual(await reads(), [[1], [1]]);
  assert.equal((await read(f, "/v1/activity/skills/reads", begin, { skillId })).totalSessions, 1);

  await runtime(f, { ...begin, cut: 3 }, {});
  const request = query(begin, { kind: "sessions", filter: {} }), finished = f.finished(request.requestId);
  assert.equal((await f.api("/v1/activity/query", request)).status, 202);
  assert.equal((await finished).state, "complete");
  const [report] = (await result(f, request)).value.payload;
  assert.equal(report.requests.load.total, 1);
  assert.equal(report.skills.length, 1);
});

test("a past snapshot that completes during a fill keeps the source unfilled until it is read", { timeout: 60000 }, async t => {
  const f = await fixture(t, { suffix: `
import { fillSkillReadIndex } from "./src/activity/skill-read-fill.ts";
fixtureActions.fill=async env=>{
  let paused=false;
  const bucket=new Proxy(env.ACTIVITY_RAW,{get(target,key){
    const value=Reflect.get(target,key,target);
    if(key!=="get")return typeof value==="function"?value.bind(target):value;
    return async(...args)=>{
      if(!paused){paused=true;await fetch(env.TEST_REPORT_URL+"/part",{method:"POST",body:JSON.stringify({jobId:"fill"})});}
      return target.get(...args);
    };
  }});
  await fillSkillReadIndex({...env,ACTIVITY_RAW:bucket,ACTIVITY_INGEST_ENABLED:"true"});
  return {};
};` }), now = Date.now();
  const begin = await publish(f, [{ schemaVersion: 2, rows: [] }], { backfill: null });
  const ids = { live: "11111111-1111-4111-8111-111111111111", past: "22222222-2222-4222-8222-222222222222" };
  const load = (id, which, revision) => { const made = event(id, "mixed", now - 5000, "load", revision);
    return { ...made, values: { ...made.values, skill_uri: `skill://private/${ids[which]}/SKILL.md` } }; };
  await ingest(f, begin, [load("l1", "live", 2)]);
  await f.db.prepare("UPDATE skill_read_sources SET completed_at=NULL").run();
  let past;
  f.onPart("fill", async () => {
    past ??= await publish(f, [{ schemaVersion: 2, rows: [load("p1", "past", 3)] }], { cut: 3, purpose: "backfill" });
  });
  assert.equal((await f.send("fill", {})).status, 200);
  assert.ok(past, "the past snapshot completed during the fill");
  assert.deepEqual((await f.db.prepare("SELECT completed_at FROM skill_read_sources").all()).results, [{ completed_at: null }]);
  assert.equal((await read(f, "/v1/activity/skill-usage", past)).skillsPending, true);
  assert.equal((await f.send("fill", {})).status, 200);
  assert.equal((await read(f, "/v1/activity/skill-usage", past)).skillsPending, undefined);
  assert.equal((await read(f, "/v1/activity/skills/reads", past, { skillId: ids.past })).totalSessions, 1);
});

test("a fill tick reads at most 20 units, and the next tick continues from what an interrupted one saved", { timeout: 60000 }, async t => {
  const f = await fixture(t, { suffix: `
import { fillSkillReadIndex } from "./src/activity/skill-read-fill.ts";
fixtureActions.fill=async(env,_principal,input)=>{
  let reads=0;
  const bucket=new Proxy(env.ACTIVITY_RAW,{get(target,key){
    const value=Reflect.get(target,key,target);
    if(key!=="get")return typeof value==="function"?value.bind(target):value;
    return async(...args)=>{if(++reads>input.stopAfter)throw new Error("stopped");return target.get(...args);};
  }});
  await fillSkillReadIndex({...env,ACTIVITY_RAW:bucket,ACTIVITY_INGEST_ENABLED:"true"});
  return {reads};
};` }), now = Date.now();
  const begin = await publish(f, [{ schemaVersion: 2, rows: [] }], { backfill: null });
  for (let n = 0; n < 25; n++) {
    await ingest(f, begin, [event(`s${n}`, "mixed", now - 5000, "search", n + 2)],
      { sequence: n + 1, from: n + 1, through: n + 2 });
  }
  await f.db.prepare("DELETE FROM skill_read_units").run();
  await f.db.prepare("UPDATE skill_read_sources SET completed_at=NULL").run();
  const state = async () => [(await f.db.prepare("SELECT COUNT(*) AS n FROM skill_read_units").first()).n,
    (await f.db.prepare("SELECT completed_at FROM skill_read_sources").first()).completed_at !== null];
  const tick = async stopAfter => assert.equal((await f.send("fill", { stopAfter })).status, 200);
  await tick(3);
  assert.deepEqual(await state(), [3, false]);
  await tick(100);
  assert.deepEqual(await state(), [23, false]);
  await tick(100);
  // 배치 25개와 스냅샷 페이지 1개를 모두 읽었다.
  assert.deepEqual(await state(), [26, true]);
});

const FILL = `
import { fillSkillReadIndex } from "./src/activity/skill-read-fill.ts";
fixtureActions.fill=async env=>{await fillSkillReadIndex({...env,ACTIVITY_INGEST_ENABLED:"true"});return {};};`;
const unfill = async f => {
  await f.db.prepare("DELETE FROM skill_read_units").run();
  await f.db.prepare("DELETE FROM skill_read_events").run();
  await f.db.prepare("UPDATE skill_read_sources SET completed_at=NULL").run();
};
const progress = async f => ({
  units: (await f.db.prepare("SELECT unit FROM skill_read_units ORDER BY unit").all()).results
    .map(r => r.unit.replace(/^(failed:)?(batch|snapshot):.*/, "$1$2")),
  completed: (await f.db.prepare("SELECT completed_at FROM skill_read_sources").first()).completed_at !== null,
});

test("a purged past snapshot page is left out like any expired original and does not stop the fill", { timeout: 60000 }, async t => {
  const f = await fixture(t, { suffix: FILL }), now = Date.now();
  const begin = await publish(f, [{ schemaVersion: 2, rows: [event("p1", "past", now - 5000, "load", 1)] }]);
  await ingest(f, begin, [event("l1", "mixed", now - 4000, "load", 2)]);
  await unfill(f);
  await f.db.prepare(`UPDATE content_uploads SET state='purged'
    WHERE batch_id IN (SELECT batch_id FROM migration_pages)`).run();
  assert.equal((await f.send("fill", {})).status, 200);
  assert.deepEqual(await progress(f), { units: ["batch", "snapshot"], completed: true });
});

test("an unreadable unit is marked, the rest is filled, and the source completes only after it can be read", { timeout: 60000 }, async t => {
  const f = await fixture(t, { suffix: FILL }), now = Date.now();
  const begin = await publish(f, [{ schemaVersion: 2, rows: [] }], { backfill: null });
  await ingest(f, begin, [event("l1", "mixed", now - 5000, "load", 2)]);
  const first = await f.db.prepare("SELECT object_key FROM content_uploads WHERE revision=2").first();
  await ingest(f, begin, [event("l2", "other", now - 4000, "load", 3)], { sequence: 2, from: 2, through: 3 });
  await unfill(f);
  const saved = await (await f.bucket.get(first.object_key)).arrayBuffer();
  const object = await f.bucket.head(first.object_key);
  await f.bucket.delete(first.object_key);
  for (let tick = 0; tick < 2; tick++) {
    assert.equal((await f.send("fill", {})).status, 200);
    assert.deepEqual(await progress(f), { units: ["batch", "snapshot", "failed:batch"].sort(), completed: false });
    assert.equal((await read(f, "/v1/activity/skill-usage", begin)).skillsPending, true);
  }
  await f.bucket.put(first.object_key, saved, { customMetadata: object.customMetadata, httpMetadata: object.httpMetadata });
  assert.equal((await f.send("fill", {})).status, 200);
  assert.deepEqual(await progress(f), { units: ["batch", "batch", "snapshot"], completed: true });
  assert.equal((await read(f, "/v1/activity/skill-usage", begin)).skillsPending, undefined);
});

test("a revoked device fills its batches, leaves the snapshot page marked and stays unfilled", { timeout: 60000 }, async t => {
  const f = await fixture(t, { suffix: FILL }), now = Date.now();
  const begin = await publish(f, [{ schemaVersion: 2, rows: [] }], { backfill: null });
  await ingest(f, begin, [event("l1", "mixed", now - 5000, "load", 2)]);
  await unfill(f);
  await f.accounts.prepare("UPDATE devices SET revoked_at=1").run();
  assert.equal((await f.send("fill", {})).status, 200);
  assert.deepEqual(await progress(f), { units: ["batch", "failed:snapshot"], completed: false });
});

test("a report made before a record reached the read window is not shown again", { timeout: 60000 }, async t => {
  const f = await fixture(t), now = Date.now();
  const begin = await publish(f, [{ schemaVersion: 2, rows: [] }], { backfill: null });
  await ingest(f, begin, [event("s1", "leaving", now - 9000, "search", 2)]);
  // The first batch leaves the 30 day retention 31 minutes from now.
  await f.db.prepare("UPDATE content_uploads SET created_at=? WHERE source_domain=? AND batch_id IN " +
    "(SELECT batch_id FROM ingest_receipts WHERE sequence=1)").bind(now - 30 * DAY + 31 * 60_000, begin.sourceDomain).run();
  await ingest(f, begin, [event("s2", "staying", now - 5000, "search", 3)], { sequence: 2, from: 2, through: 3 });
  await runtime(f, { ...begin, cut: 3 }, {});

  const listed = async () => (await read(f, "/v1/activity/sessions", begin)).sessions.map(s => s.sessionId).sort();
  const reported = async () => {
    const request = query(begin, { kind: "sessions", filter: {} }), reply = await f.api("/v1/activity/query", request);
    assert.equal(reply.status, 202, JSON.stringify(reply.body));
    let status = reply.body;
    for (let polls = 0; status.pending; polls++) {
      assert.ok(polls < 300, "the report never ended");
      await new Promise(resolve => setTimeout(resolve, 100));
      status = (await f.api("/v1/activity/reports/status", { deviceId: request.deviceId,
        sourceDomain: request.sourceDomain, generation: request.generation, jobId: status.jobId })).body;
    }
    assert.equal(status.state, "complete");
    const { payload } = (await result(f, { ...request, requestId: status.jobId })).value;
    return { jobId: status.jobId, sessions: payload.map(s => s.id).sort() };
  };

  assert.deepEqual(await listed(), ["leaving", "staying"]);
  const first = await reported();
  assert.deepEqual(first.sessions, ["leaving", "staying"]);
  assert.equal((await reported()).jobId, first.jobId);

  // Two minutes later the first batch is 29 minutes from its expiry.
  assert.equal((await f.send("setClock", { now: now + 2 * 60_000 })).status, 200);
  assert.deepEqual(await listed(), ["staying"]);
  const next = await reported();
  assert.deepEqual(next.sessions, ["staying"]);
  assert.notEqual(next.jobId, first.jobId);
  assert.equal((await reported()).jobId, next.jobId);
});
