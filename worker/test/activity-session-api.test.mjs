// SPDX-License-Identifier: AGPL-3.0-only
import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import test from "node:test";
import { fixture as migrationFixture, snapshot, ref } from "./helpers/activity-migrations.mjs";
import { packet } from "./helpers/activity-content.mjs";

const row = (table, key, values, revision = 1) => ({ table, key: JSON.stringify([key]), revision,
  operation: "upsert", sourceOrder: 1, values });
// 수집 배치의 행은 journal (from, through] 범위의 revision이어야 한다(from=1, through=2 → 2).
const row2 = (table, key, values) => row(table, key, values, 2);
const SKILL = "skill://private/00000000-0000-4000-8000-000000000001/aaaa/skill.md";
const SKILL2 = "skill://private/00000000-0000-4000-8000-000000000002/bbbb/skill.md";
const DAY = 86_400_000, START = 10000;
// worker skill-usage.ts kstDay와 같은 정의(KST=UTC+9 고정).
const kstDay = ms => new Date(ms + 9 * 3_600_000).toISOString().slice(0, 10);
// 리드 결정(2026-11-20): 이벤트 단위 집계 — 이벤트의 ts(KST 일자)와 runtime(에이전트)을 쓴다.
const ev = (id, kind, ts, runtime, { uri = null, data = {}, revision, sessionId } = {}) =>
  (revision === undefined ? row2 : (t, k, v) => row(t, k, v, revision))("events", id,
    { id, session_id: sessionId ?? `sess-${id}`, kind, ts, runtime, skill_uri: uri,
      data_json: JSON.stringify(data) });
const sess = (id, clientName, revision) =>
  (revision === undefined ? row2 : (t, k, v) => row(t, k, v, revision))("sessions", id,
    { id, runtime: "unknown", client_name: clientName, started_at: 1000, ended_at: null });

async function fixture(t, { lifecycle = false, scheduled = false } = {}) {
  return migrationFixture(t, {
    ...(lifecycle ? { sourceSuffix: `
import { sweepSourceContent } from "./src/activity/content-retention.ts";
let nowMs=10000;
Date.now=()=>nowMs;
fixtureActions.clock=(_env,_principal,input)=>{nowMs=input.nowMs;return {nowMs};};
fixtureActions.sourceSweep=(env,_principal,input)=>sweepSourceContent(env,input);
` } : {}),
    ...(scheduled ? { sourceSuffix: `
import worker from "./src/activity/content-api.ts";
let pauseProjection=false, projectionReached=false, releaseProjection=false;
let failDisconnectRead=false, failDisconnectWrite="";
fixtureActions.armDisconnectReadFailure=()=>{failDisconnectRead=true;return {armed:true};};
fixtureActions.armDisconnectWriteFailure=(_env,_principal,input)=>{failDisconnectWrite=input.mode;return {armed:true};};
fixtureActions.environment=env=>{
  if(failDisconnectWrite){
    const db=env.ACTIVITY,mode=failDisconnectWrite;
    env.ACTIVITY={prepare(sql){
      const statement=db.prepare(sql);
      if(sql.includes("INSERT OR IGNORE INTO historical_projection_blocks")){
        failDisconnectWrite="";
        return {bind(...args){return {async run(){
          if(mode==="answer lost")await statement.bind(...args).run();
          throw new Error("injected disconnect write failure");
        }}}};
      }
      if(mode==="database down"&&sql.includes("FROM historical_projection_blocks WHERE account_id=? AND generation=? AND device_id=?")){
        return {bind(){return {async first(){throw new Error("injected disconnect read failure");}}}};
      }
      return statement;
    },batch(statements){return db.batch(statements);}};
    return;
  }
  if(!failDisconnectRead)return;
  const db=env.ACTIVITY;
  env.ACTIVITY={prepare(sql){
    const statement=db.prepare(sql);
    if(!sql.includes("FROM historical_projection_blocks WHERE account_id=? AND generation=? AND device_id=?"))return statement;
    return {bind(){return {async first(){
      failDisconnectRead=false;
      throw new Error("injected disconnect read failure");
    }}}};
  },batch(statements){return db.batch(statements);}};
};
fixtureActions.armProjectionWrite=()=>{pauseProjection=true;return {armed:true};};
fixtureActions.projectionWriteReached=()=>({reached:projectionReached});
fixtureActions.resumeProjectionWrite=()=>{releaseProjection=true;return {resumed:true};};
fixtureActions.tick=async(env)=>{
  if(pauseProjection){
    const db=env.ACTIVITY;
    const receipts=new WeakSet();
    env.ACTIVITY={prepare(sql){
      const statement=db.prepare(sql);
      if(!sql.includes("INSERT OR IGNORE INTO session_index_batches"))return statement;
      return {bind(...args){const bound=statement.bind(...args);receipts.add(bound);return bound;}};
    },async batch(statements){
      if(pauseProjection && statements.some(s=>receipts.has(s))){
        pauseProjection=false;
        projectionReached=true;
        while(!releaseProjection) await new Promise(resolve=>setTimeout(resolve,10));
      }
      return db.batch(statements);
    }};
  }
  const tasks=[];
  worker.scheduled({cron:"*/2 * * * *"}, {...env,ACTIVITY_INGEST_ENABLED:"true"}, {waitUntil(task){tasks.push(task);}});
  await Promise.all(tasks);
  return {scheduled:tasks.length};
};
` } : {}),
    migrations: ["0004_reports.sql", "0005_runtime.sql", "0006_dashboard_eval.sql"],
  });
}
async function publish(f, documents, range = { fromMs: -8_640_000_000_000_000, toMs: 8_640_000_000_000_000 }, options = {}) {
  const migration = await snapshot(f, documents, {
    cut: 1, snapshotId: randomUUID(), projectId: "device:device-a",
    range, ...options,
  });
  await f.consent(migration.begin, { scope: {
    deviceId: "device-a", projectIds: ["device:device-a"], rootIds: [],
  } });
  assert.equal((await f.send("begin", migration.begin)).status, 200);
  for (let page = 0; page < documents.length; page++) { const staged = await migration.stage(page); assert.equal(staged.status, 200, JSON.stringify(staged.body)); }
  assert.equal((await f.send("complete", ref(migration.begin))).status, 200);
  return migration.begin;
}
async function ingest(f, begin, rows, options = {}) {
  const p = await packet({ schemaVersion: 2, rows }, {
    batchId: options.batchId ?? randomUUID(), sequence: options.sequence ?? 1,
    from: options.from ?? 1, through: options.through ?? 2,
    metadataMutations: options.metadataMutations ?? [],
  });
  const scope = scopeOf(begin);
  for (const upload of p.uploads) {
    assert.equal((await f.api("/v1/activity/chunks", { ...upload, ...scope })).status, 201);
  }
  const accepted = await f.api("/v1/activity/batches", { ...p.batch, ...scope });
  return { status: accepted.status, body: await accepted.json() };
}
const scopeOf = begin => ({ deviceId: begin.deviceId, sourceDomain: begin.sourceDomain,
  generation: begin.generation, consentVersion: begin.consentVersion,
  projectId: begin.projectId, rootId: begin.rootId, range: begin.range, backfill: begin.backfill });
async function readUsage(f, begin) {
  const response = await f.api("/v1/activity/skill-usage", scopeOf(begin));
  return { status: response.status, body: await response.json() };
}


const read = async (f, path, begin, extra = {}) => {
  const r = await f.api(path, { ...scopeOf(begin), ...extra });
  return { status: r.status, body: await r.json() };
};
const plan = async (f, q) => (await f.rows(`EXPLAIN QUERY PLAN ${q}`)).map(r => r.detail).join("|");

test("session metrics and events: counts, keyset pages, rowsRead, scope and consent", async t => {
  const f = await fixture(t);
  const begin = await publish(f, [{ schemaVersion: 2, rows: [
    ev("e1", "search", 10, "codex", { sessionId: "s1", revision: 0 }),
    ev("e2", "load", 20, "codex", { sessionId: "s1", uri: SKILL, revision: 0 }),
    ev("e3", "load", 20, "codex", { sessionId: "s1", uri: SKILL, revision: 0 }),
    ev("e4", "search", 5, "codex", { sessionId: "s2", revision: 0 }),
  ] }]);
  assert.equal((await f.api("/v1/activity/skill-usage/backfill", scopeOf(begin))).status, 200);
  const m = await read(f, "/v1/activity/sessions/metrics", begin, { sessionIds: ["s1", "s2", "nope"] });
  assert.equal(m.status, 200, JSON.stringify(m.body));
  const by = Object.fromEntries(m.body.rows.map(r => [r.sessionId, r]));
  assert.deepEqual(by.s1, { sessionId: "s1", events: 3, reads: 2, searches: 1, firstEventMs: 10, lastEventMs: 20 });
  assert.deepEqual(by.s2, { sessionId: "s2", events: 1, reads: 0, searches: 1, firstEventMs: 5, lastEventMs: 5 });
  assert.equal(by.nope, undefined);
  assert.equal(typeof m.body.rowsRead === "number" || m.body.rowsRead === null, true);
  const p1 = await read(f, "/v1/activity/sessions/events", begin, { sessionId: "s1", limit: 2 });
  assert.deepEqual(p1.body.events.map(e => e.entityKey), ["e1", "e2"]);
  assert.ok(p1.body.nextCursor);
  const p2 = await read(f, "/v1/activity/sessions/events", begin, { sessionId: "s1", limit: 2, cursor: p1.body.nextCursor });
  assert.deepEqual(p2.body.events.map(e => e.entityKey), ["e3"]);
  assert.equal(p2.body.nextCursor, null);
  const other = await f.api("/v1/activity/sessions/metrics", { ...scopeOf(begin), deviceId: "device-b", sessionIds: ["s1"] });
  assert.equal(other.status, 403);
  await f.accounts.prepare("DELETE FROM device_consents").run();
  assert.equal((await read(f, "/v1/activity/sessions/events", begin, { sessionId: "s1" })).status, 403);
});

test("session read queries use event_facts_session, never a table scan", async t => {
  const f = await fixture(t);
  const { metricsSql, eventsSql } = await import("../src/activity/session-sql.ts");
  for (const [q] of [[metricsSql(2)], [eventsSql(true)], [eventsSql(false)]]) {
    const p = await plan(f, q.replace(/\?/g, "'x'"));
    assert.match(p, /event_facts_session/, p);
    assert.doesNotMatch(p, /SCAN event_facts(?! USING)/, p);
  }
});

test("deleted full-session metrics use the scoped session index", async t => {
  const f = await fixture(t);
  const { deletedSessionMetricsSql } = await import("../src/activity/session-sql.ts");
  const p = await plan(f, deletedSessionMetricsSql(2).replace(/\?/g, "'x'"));
  assert.match(p, /SEARCH activity_count_events USING INDEX activity_count_deleted_full_sessions/, p);
});

test("session list/count/filter-options use the observed runtime without inventing a start time", async t => {
  const f = await fixture(t);
  const begin = await publish(f, [{ schemaVersion: 2, rows: [
    ev("e1", "search", 10, "codex", { sessionId: "s1", revision: 0 }),
    ev("e2", "load", 20, "codex", { sessionId: "s1", uri: SKILL, revision: 0 }),
    ev("e4", "search", 5, "codex", { sessionId: "s2", revision: 0 }),
  ] }]);
  assert.equal((await f.api("/v1/activity/skill-usage/backfill", scopeOf(begin))).status, 200);
  const list = await read(f, "/v1/activity/sessions", begin, { limit: 1 });
  assert.equal(list.status, 200, JSON.stringify(list.body));
  assert.deepEqual(list.body.sessions, [{ sessionId: "s1", startedMs: null, firstEventMs: 10, lastEventMs: 20,
    events: 2, reads: 1, searches: 1, runtime: "codex",
    skills: [{ skillId: SKILL, digest: null, firstReadMs: 20, reads: 1 }] }]);
  assert.deepEqual(list.body.nextCursor, { lastEventMs: 20, sessionId: "s1" });
  const next = await read(f, "/v1/activity/sessions", begin, { limit: 1, cursor: list.body.nextCursor });
  assert.deepEqual(next.body.sessions.map(s => s.sessionId), ["s2"]);
  const facet = await read(f, "/v1/activity/sessions", begin, { searchWithoutRead: true });
  assert.deepEqual(facet.body.sessions.map(s => s.sessionId), ["s2"]);
  assert.equal((await read(f, "/v1/activity/sessions/count", begin, { searchWithoutRead: true })).body.total, 1);
  assert.equal((await read(f, "/v1/activity/sessions/count", begin, {})).body.total, 2);
  assert.deepEqual((await read(f, "/v1/activity/sessions/filter-options", begin)).body.runtimes, [{ runtime: "codex", sessions: 2 }]);
  assert.equal((await f.api("/v1/activity/sessions", { ...scopeOf(begin), deviceId: "device-b" })).status, 403);
  console.log("rowsRead list/count:", list.body.rowsRead, (await read(f, "/v1/activity/sessions/count", begin, {})).body.rowsRead);
});

test("overview counts events in the window and agrees with the no-read list and count", async t => {
  const f = await fixture(t);
  const begin = await publish(f, [{ schemaVersion: 2, rows: [
    ev("a1", "search", 10, "codex", { sessionId: "a", revision: 0 }),
    ev("a2", "search", 20, "codex", { sessionId: "a", revision: 0 }),
    ev("b1", "search", 10, "codex", { sessionId: "b", revision: 0 }),
    ev("b2", "load", 11, "codex", { sessionId: "b", uri: SKILL, revision: 0 }),
    ev("b3", "load", 12, "codex", { sessionId: "b", uri: SKILL, revision: 0 }),
    ev("c1", "load", 13, "codex", { sessionId: "c", uri: SKILL, revision: 0 }),
    ev("d1", "search", 9, "codex", { sessionId: "d", revision: 0 }),
    ev("d2", "prompt", 15, "codex", { sessionId: "d", revision: 0 }),
  ] }], { fromMs: 0, toMs: 25 });
  assert.equal((await f.api("/v1/activity/skill-usage/backfill", scopeOf(begin))).status, 200);
  const overview = "/v1/activity/overview", sessions = "/v1/activity/sessions";
  const window = { activityWindow: { fromMs: 10, toMs: 20 } };
  const facet = { ...window, searchWithoutRead: true };
  const expected = { schemaVersion: 1, sessions: 4, searches: 3, reads: 3, searchWithoutRead: 1,
    historicalRevision: 1, trend: [{ day: 0, searches: 3, reads: 3 }] };
  assert.deepEqual(await read(f, overview, begin, window), { status: 200, body: expected });
  assert.deepEqual((await read(f, sessions, begin, facet)).body.sessions.map(s => s.sessionId), ["a"]);
  assert.equal((await read(f, `${sessions}/count`, begin, facet)).body.total, 1);
  const readLater = ev("a3", "load", 21, "codex", { sessionId: "a", uri: SKILL });
  assert.equal((await ingest(f, begin, [readLater])).status, 200);
  assert.deepEqual((await read(f, overview, begin, window)).body, { ...expected, searchWithoutRead: 0 });
  assert.equal((await read(f, `${sessions}/count`, begin, facet)).body.total, 0);
  assert.deepEqual((await read(f, sessions, begin, facet)).body.sessions, []);
  assert.deepEqual((await read(f, overview, begin, { activityWindow: { fromMs: 30, toMs: 35 } })).body,
    { schemaVersion: 1, sessions: 0, searches: 0, reads: 0, searchWithoutRead: 0, trend: [] });
  await f.accounts.prepare("DELETE FROM device_consents").run();
  assert.equal((await read(f, overview, begin, window)).status, 403);
});

test("a full 100-row list page returns every session's skill chips (D1 allows 100 bound variables per query)", async t => {
  const f = await fixture(t);
  const rows = [];
  for (let i = 0; i < 100; i++) rows.push(ev(`e${i}`, "load", 1000 + i, "codex", { sessionId: `s${String(i).padStart(3, "0")}`, uri: SKILL, revision: 0 }));
  const begin = await publish(f, [{ schemaVersion: 2, rows }]);
  assert.equal((await f.api("/v1/activity/skill-usage/backfill", scopeOf(begin))).status, 200);
  for (const limit of [50, 100]) {
    const list = await read(f, "/v1/activity/sessions", begin, { limit });
    assert.equal(list.status, 200, JSON.stringify(list.body));
    assert.equal(list.body.sessions.length, limit);
    assert.ok(list.body.sessions.every(s => s.skills.length === 1 && s.skills[0].reads === 1));
  }
});

test("skill reads by digest: a session in both read tables counts once, the period is the first read, other skills and scopes stay out", async t => {
  const f = await fixture(t);
  const ID = "00000000-0000-4000-8000-000000000001";
  const begin = await publish(f, [{ schemaVersion: 2, rows: [
    ev("e1", "load", 20, "codex", { sessionId: "s1", uri: SKILL, revision: 0 }),
    ev("e2", "load", 25, "codex", { sessionId: "s3", uri: SKILL2, revision: 0 }),
  ] }]);
  assert.equal((await f.api("/v1/activity/skill-usage/backfill", scopeOf(begin))).status, 200);
  // 백필 뒤에 수집된 증분: s1은 두 표 모두에, s2는 수집 표에만 있다.
  await ingest(f, begin, [
    ev("e3", "load", 50, "codex", { sessionId: "s1", uri: SKILL }),
    ev("e4", "load", 60, "codex", { sessionId: "s2", uri: SKILL }),
  ]);
  const all = await read(f, "/v1/activity/skills/reads", begin, { skillId: ID });
  assert.equal(all.status, 200, JSON.stringify(all.body));
  assert.equal(all.body.totalSessions, 2, "s1은 두 표에 있어도 한 세션");
  assert.deepEqual(all.body.rows.map(r => [r.digest, r.sessions, r.reads, r.firstReadMs, r.lastFirstReadMs]), [[null, 2, 3, 20, 60]]);
  const recent = await read(f, "/v1/activity/skills/reads", begin, { skillId: ID, firstReadFromMs: 30 });
  assert.equal(recent.body.totalSessions, 1, "s1은 처음 읽은 시각이 기간 밖");
  assert.deepEqual(recent.body.rows.map(r => [r.sessions, r.reads]), [[1, 1]]);
  const other = await read(f, "/v1/activity/skills/reads", begin, { skillId: "00000000-0000-4000-8000-000000000002" });
  assert.deepEqual([other.body.totalSessions, other.body.rows.length], [1, 1]);
  assert.equal((await read(f, "/v1/activity/skills/reads", begin, { skillId: "not-a-uuid" })).status >= 400, true);
  assert.equal((await f.api("/v1/activity/skills/reads", { ...scopeOf(begin), deviceId: "device-b", skillId: ID })).status, 403);
  assert.match(await plan(f, "SELECT 1 FROM session_skill_reads WHERE account_id='a' AND generation=1 AND device_id='d' AND source_domain='s' AND skill_id>='skill://private/x/' AND skill_id<'skill://private/x0'"), /session_skill_reads_skill/);
});

test("session list/count can filter by skill: either read table, both URI forms, never another skill", async t => {
  const f = await fixture(t);
  const begin = await publish(f, [{ schemaVersion: 2, rows: [
    ev("e1", "load", 20, "codex", { sessionId: "s1", uri: SKILL, revision: 0 }),
    ev("e2", "load", 30, "codex", { sessionId: "s2", uri: SKILL2, revision: 0 }),
    ev("e3", "search", 40, "codex", { sessionId: "s3", revision: 0 }),
  ] }]);
  assert.equal((await f.api("/v1/activity/skill-usage/backfill", scopeOf(begin))).status, 200);
  await ingest(f, begin, [ev("e4", "load", 50, "codex", { sessionId: "s4", uri: SKILL })]);
  const ID = "00000000-0000-4000-8000-000000000001";
  const list = await read(f, "/v1/activity/sessions", begin, { skillId: ID });
  assert.equal(list.status, 200, JSON.stringify(list.body));
  assert.deepEqual(list.body.sessions.map(r => r.sessionId), ["s4", "s1"]);
  assert.equal((await read(f, "/v1/activity/sessions/count", begin, { skillId: ID })).body.total, 2);
  assert.equal((await read(f, "/v1/activity/sessions/count", begin, { skillId: "00000000-0000-4000-8000-000000000002" })).body.total, 1);
  assert.equal((await read(f, "/v1/activity/sessions/count", begin, { skillId: "00000000-0000-4000-8000-0000000000ff" })).body.total, 0);
  assert.equal((await read(f, "/v1/activity/sessions/count", begin, { skillId: ID, activeFromMs: 25 })).body.total, 1);
  assert.equal((await read(f, "/v1/activity/sessions", begin, { skillId: "nope" })).status >= 400, true);
});

test("the unclassified-error log line carries only an event tag, the route and the error name", async () => {
  // 정적 계약 검사: 로컬 워커 로그는 Miniflare 안에서 나므로 소스의 console.error 호출 형태를 고정한다.
  const { readFile } = await import("node:fs/promises");
  const source = await readFile(new URL("../src/activity/content-api.ts", import.meta.url), "utf8");
  const calls = [...source.matchAll(/console\.(error|warn|log)\(([^;]*)\);/g)];
  assert.equal(calls.length, 1);
  assert.equal(calls[0][2].replace(/\s+/g, " "),
    'JSON.stringify({ event: "activity_unclassified_error", route: url.pathname, name: error.name })');
});

test("retained events distinguish a repeat read from first-read aggregates, but a receipt head does not close a time window", async t => {
  const f = await fixture(t);
  const fromMs = 20, toMs = 40;
  const rows = [
    ev("first", "load", 10, "codex", { revision: 1, sessionId: "repeat", uri: SKILL }),
    ev("start", "load", fromMs, "codex", { revision: 1, sessionId: "repeat", uri: SKILL }),
    ev("duplicate", "load", 35, "codex", { revision: 1, sessionId: "repeat", uri: SKILL }),
    ev("end", "load", toMs, "codex", { revision: 1, sessionId: "excluded", uri: SKILL }),
    ev("other", "load", 30, "codex", { revision: 1, sessionId: "other", uri: SKILL2 }),
  ];
  const begin = await publish(f, [{ schemaVersion: 2, rows }]);
  const exported = await f.send("export", { ...ref(begin), page: 0 });
  assert.equal(exported.status, 200);
  const eligible = exported.body.document.rows.filter(({ values }) =>
    values.kind === "load" && values.skill_uri === SKILL && fromMs <= values.ts && values.ts < toMs);
  assert.deepEqual(eligible.map(({ values }) => values.ts).sort((a, b) => a - b), [20, 35]);
  assert.deepEqual([...new Set(eligible.map(({ values }) => values.session_id))], ["repeat"]);
  assert.equal((await f.api("/v1/activity/skill-usage/backfill", scopeOf(begin))).status, 200);
  const firstReadQuery = { skillId: "00000000-0000-4000-8000-000000000001", firstReadFromMs: fromMs };
  const firstReads = await read(f, "/v1/activity/skills/reads", begin, firstReadQuery);
  assert.equal(firstReads.status, 200);
  assert.equal(firstReads.body.totalSessions, 1, "only the end-boundary session first read after the lower bound");
  const late = await ingest(f, begin, [ev("late", "load", 30, "codex", { sessionId: "arrived-later", uri: SKILL })]);
  assert.equal(late.status, 200);
  const updated = await read(f, "/v1/activity/skills/reads", begin, firstReadQuery);
  assert.equal(updated.body.totalSessions, 2);
});

test("selected event detail releases only the matching retained snapshot or CDC field", async t => {
  const f = await fixture(t, { lifecycle: true });
  const begin = await publish(f, [{ schemaVersion: 2, rows: [
    ev("snapshot-search", "search", START, "codex", { revision: 1, sessionId: "target", data: { query: "snapshot-only" } }),
    ev("snapshot-file", "read_file", START, "codex", { revision: 0, sessionId: "target", data: { uri: "synthetic-snapshot-file" } }),
  ] }]);
  const search = { sessionId: "target", entityKey: "selected-search", timestampMs: START + 1, kind: "search" };
  const file = { ...search, entityKey: "selected-file", timestampMs: START + 2, kind: "read_file" };
  const load = { ...search, entityKey: "selected-load", timestampMs: START + 3, kind: "load" };
  const query = "synthetic-query", path = "skill://fixtures/synthetic.md";
  const skillId = "00000000-0000-4000-8000-000000000001";
  const accepted = await ingest(f, begin, [
    ev(search.entityKey, search.kind, search.timestampMs, "codex", { sessionId: search.sessionId, data: { query, other: "not exported" } }),
    ev(file.entityKey, file.kind, file.timestampMs, "codex", { sessionId: file.sessionId, uri: SKILL, data: { uri: path } }),
    ev(load.entityKey, load.kind, load.timestampMs, "codex", { sessionId: load.sessionId, uri: SKILL.replace("skill:", "skillar:") }),
  ]);
  assert.equal(accepted.status, 200);
  const detail = selection => read(f, "/v1/activity/sessions/event-detail", begin, { includeSkillId: true, ...selection });
  assert.deepEqual(await detail(search), { status: 200, body: { detail: { kind: "search", value: query } } });
  assert.deepEqual(await detail(file), { status: 200, body: { detail: { kind: "read_file", value: path }, skillId } });
  assert.deepEqual(await detail({ ...file, includeSkillId: undefined }), { status: 200, body: { detail: { kind: "read_file", value: path } } });
  assert.deepEqual(await detail(load), { status: 200, body: { detail: { kind: "load", value: null }, skillId } });
  const snapshotSearch = { ...search, entityKey: "snapshot-search", timestampMs: START };
  const snapshotFile = { ...file, entityKey: "snapshot-file", timestampMs: START };
  await f.api("/v1/activity/skill-usage/backfill", scopeOf(begin)).then(r => assert.equal(r.status, 200));
  assert.deepEqual(await detail(snapshotSearch), { status: 200, body: { detail: { kind: "search", value: "snapshot-only" } } });
  assert.deepEqual(await detail(snapshotFile), { status: 200, body: { detail: { kind: "read_file", value: "synthetic-snapshot-file" } } });
  for (const selection of [{ ...search, sessionId: "another-session" }, { ...search, timestampMs: file.timestampMs },
    { ...search, kind: file.kind }, { ...snapshotSearch, sessionId: "another-session" }]) {
    assert.deepEqual(await detail(selection), { status: 200, body: { detail: null } });
  }
  assert.equal((await f.send("clock", { nowMs: START + 100 * DAY })).status, 200);
  const expired = await detail(file);
  assert.equal(expired.status, 409);
  assert.equal(expired.body.error, "content_expired");
  assert.deepEqual(await detail(snapshotSearch), { status: 200, body: { detail: null } });
  assert.deepEqual(await detail(snapshotFile), { status: 200, body: { detail: null } });
  assert.equal((await f.send("clock", { nowMs: START })).status, 200);
  await f.consent(begin, { scope: { deviceId: "device-a", projectIds: [begin.projectId], rootIds: [] }, contentKinds: ["query"] });
  assert.deepEqual(await detail(file), { status: 403, body: { error: "content_not_allowed" } });
  await f.accounts.prepare("UPDATE device_consents SET consent_json=? WHERE device_id='device-a'")
    .bind(JSON.stringify({ mode: "local-only" })).run();
  assert.deepEqual(await detail(search), { status: 403, body: { error: "consent_required" } });
  assert.deepEqual(await detail(snapshotSearch), { status: 403, body: { error: "consent_required" } });
});

for (const [name, kinds, pages] of [
  ["existing search-only snapshot", ["search"], 1],
  ["new search and read snapshot", ["search", "load"], 1],
  ["multi-page historical snapshot", ["load", "search", "search"], 5],
]) {
  test(`scheduled overview projection: ${name}`, async t => {
    const f = await fixture(t, { scheduled: true });
    if (name.startsWith("new")) assert.equal((await f.send("tick", {})).body.scheduled, 1);
    const rows = [sess("history", "codex", 1), ...kinds.map((kind, i) =>
      ev(`history-${i}`, kind, 1100 + i, "codex", { revision: 1, sessionId: "history", uri: kind === "load" ? SKILL : null }))];
    const docs = Array.from({length: pages}, (_, index) => ({schemaVersion: 2, rows: index === pages - 1 ? rows : []}));
    const begin = await publish(f, docs);
    const overview = "/v1/activity/overview";
    const window = { activityWindow: { fromMs: 1000, toMs: 1200 } };
    const pending = await read(f, overview, begin, window);
    assert.equal(pending.status, 200);
    assert.equal(pending.body.searches, 0);
    assert.equal(pending.body.pendingHistoricalActivity, true);
    assert.equal(pending.body.historicalRevision, undefined);
    assert.equal((await f.send("status", ref(begin))).body.state, "complete");
    assert.equal((await f.send("tick", {})).body.scheduled, 1);
    if (pages > 4) {
      assert.equal((await read(f, overview, begin, window)).body.pendingHistoricalActivity, true);
      assert.equal((await f.send("tick", {})).body.scheduled, 1);
    }
    const projected = await read(f, overview, begin, window);
    assert.equal(projected.status, 200);
    assert.equal(projected.body.pendingHistoricalActivity, undefined);
    assert.ok(projected.body.historicalRevision > 0);
    assert.equal(projected.body.sessions, 1);
    assert.equal(projected.body.searches, kinds.filter(kind => kind === "search").length);
    assert.equal(projected.body.reads, kinds.filter(kind => kind === "load").length);
    assert.equal((await f.rows("SELECT COUNT(*) n FROM session_index_batches WHERE batch_id LIKE 'snapshot:%'"))[0].n, pages);
    await f.send("tick", {});
    assert.deepEqual(await read(f, overview, begin, window), projected);
  });
}


test("revoked historical activity is excluded for the owning browser and never projected", async t => {
  const f = await fixture(t, { scheduled: true });
  const begin = await publish(f, [{ schemaVersion: 2, rows: [sess("history", "codex", 1),
    ev("search", "search", 1100, "codex", { revision: 1, sessionId: "history" })] }], { fromMs: 1000, toMs: 1200 });
  const sessionId = randomUUID();
  await f.accounts.prepare("INSERT INTO sessions(id,user_sub,expires_at) VALUES (?,'account-a',?)")
    .bind(sessionId, Math.floor(Date.now() / 1000) + 3600).run();
  const browser = { kind: "browser", accountId: "account-a", generation: 1, deviceId: null,
    shardId: "activity-00", issuer: "https://skillar.sh", sessionId, scopes: ["activity:read"] };
  const activityWindow = { fromMs: 1000, toMs: 1200 };
  const profiles = (input, who = browser) => f.api("/v1/activity/dashboard/profiles", input, who);
  const before = await profiles({ activityWindow });
  assert.equal(before.status, 200);
  assert.equal((await before.json()).revokedHistoricalActivity, undefined);
  await f.accounts.prepare("UPDATE devices SET revoked_at=1201 WHERE device_id='device-a'").run();
  assert.equal((await f.send("tick", {})).body.scheduled, 1);
  assert.equal((await read(f, "/v1/activity/overview", begin, { activityWindow })).status, 403);
  assert.equal((await f.rows("SELECT COUNT(*) n FROM session_index_batches WHERE batch_id LIKE 'snapshot:%'"))[0].n, 0);
  assert.equal((await f.rows("SELECT COUNT(*) n FROM event_facts"))[0].n, 0);
  assert.ok((await f.rows("SELECT 1 FROM content_uploads WHERE state='committed'")).length > 0);
  const excluded = await profiles({ activityWindow });
  assert.equal(excluded.status, 200);
  const status = await excluded.json();
  assert.equal(status.revokedHistoricalActivity, true);
  assert.equal(status.profiles[0].availability, "revoked");
  assert.equal((await (await profiles({})).json()).revokedHistoricalActivity, undefined);
  assert.equal((await (await profiles({ activityWindow: { fromMs: 1200, toMs: 1300 } })).json()).revokedHistoricalActivity, undefined);
  assert.equal((await profiles({ activityWindow }, { ...browser, sessionId: randomUUID() })).status, 403);
});


test("disconnect fences an in-flight historical page after its last consent read", async t => {
  const f = await fixture(t, { scheduled: true });
  const begin = await publish(f, [{ schemaVersion: 2, rows: [sess("history", "codex", 1),
    ev("search", "search", 1100, "codex", { revision: 1, sessionId: "history" }),
    ev("read", "load", 1101, "codex", { revision: 1, sessionId: "history", uri: SKILL })] }]);
  const sessionId = randomUUID();
  await f.accounts.prepare("INSERT INTO sessions(id,user_sub,expires_at) VALUES (?,'account-a',?)")
    .bind(sessionId, Math.floor(Date.now() / 1000) + 3600).run();
  const browser = { kind: "browser", accountId: "account-a", generation: 1, deviceId: null,
    shardId: "activity-00", issuer: "https://skillar.sh", sessionId, scopes: ["activity:read", "device:manage"] };
  const block = (deviceId, principal = browser) => f.api("/v1/activity/historical-projection/disconnect", { deviceId }, principal);
  assert.equal((await block("device-a", { ...browser, scopes: ["activity:read"] })).status, 403);
  assert.equal((await block("foreign-device")).status, 404);
  const activityWindow = { fromMs: 1000, toMs: 1200 };
  assert.equal((await read(f, "/v1/activity/overview", begin, { activityWindow })).body.pendingHistoricalActivity, true);
  await f.send("armProjectionWrite", {});
  const tick = f.send("tick", {});
  try {
    for (let i = 0; ; i++) {
      if ((await f.send("projectionWriteReached", {})).body.reached) break;
      assert.ok(i < 100, "projection must reach its write batch");
    }
    assert.equal((await block("device-a")).status, 200);
    assert.equal((await block("device-a")).status, 200, "disconnect fence is idempotent");
    assert.notEqual((await f.accounts.prepare("SELECT revoked_at FROM devices WHERE device_id='device-a'").first()).revoked_at, null);
  } finally {
    await f.send("resumeProjectionWrite", {});
    await tick;
  }
  for (const table of ["event_facts", "session_facts", "session_activity", "session_skill_reads_backfill", "session_index_batches"]) {
    assert.equal((await f.rows(`SELECT COUNT(*) n FROM ${table}`))[0].n, 0, table);
  }
  assert.equal((await read(f, "/v1/activity/overview", begin, { activityWindow })).status, 403);
  assert.equal((await (await f.api("/v1/activity/dashboard/profiles", { activityWindow }, browser)).json()).revokedHistoricalActivity, true);
});


test("a failed activity read after storing the disconnect returns accepted and recovers without another POST", async t => {
  const f = await fixture(t, { scheduled: true });
  await publish(f, [{ schemaVersion: 2, rows: [sess("history", "codex", 1),
    ev("search", "search", 1100, "codex", { revision: 1, sessionId: "history" })] }]);
  const sessionId = randomUUID();
  await f.accounts.prepare("INSERT INTO sessions(id,user_sub,expires_at) VALUES (?,'account-a',?)")
    .bind(sessionId, Math.floor(Date.now() / 1000) + 3600).run();
  const browser = { kind: "browser", accountId: "account-a", generation: 1, deviceId: null,
    shardId: "activity-00", issuer: "https://skillar.sh", sessionId, scopes: ["device:manage"] };
  const readDevice = () => f.accounts.prepare("SELECT revoked_at FROM devices WHERE device_id='device-a'").first();
  await f.send("armDisconnectReadFailure", {});
  const accepted = await f.api("/v1/activity/historical-projection/disconnect", { deviceId: "device-a" }, browser);
  assert.equal(accepted.status, 202);
  assert.deepEqual(await accepted.json(), { revoked: false, disconnect: "processing" });
  assert.equal((await readDevice()).revoked_at, null);
  assert.equal((await f.rows("SELECT disconnect_completed_at FROM historical_projection_blocks"))[0].disconnect_completed_at, null);
  await f.send("tick", {});
  assert.notEqual((await readDevice()).revoked_at, null);
  assert.notEqual((await f.rows("SELECT disconnect_completed_at FROM historical_projection_blocks"))[0].disconnect_completed_at, null);
  assert.equal((await f.rows("SELECT COUNT(*) n FROM event_facts"))[0].n, 0);
  assert.equal((await f.rows("SELECT COUNT(*) n FROM session_index_batches"))[0].n, 0);
});

for (const [mode, status, answer] of [
  ["nothing written", 503, { error: "disconnect_not_accepted" }],
  ["answer lost", 202, { revoked: false, disconnect: "processing" }],
  // Neither the write nor the check answered: the server must not claim that nothing was accepted.
  ["database down", 503, { error: "content_unavailable" }],
]) {
  test(`a disconnect whose first write fails is reported as it was stored: ${mode}`, async t => {
    const f = await fixture(t, { scheduled: true });
    await publish(f, [{ schemaVersion: 2, rows: [sess("history", "codex", 1)] }]);
    const sessionId = randomUUID();
    await f.accounts.prepare("INSERT INTO sessions(id,user_sub,expires_at) VALUES (?,'account-a',?)")
      .bind(sessionId, Math.floor(Date.now() / 1000) + 3600).run();
    const browser = { kind: "browser", accountId: "account-a", generation: 1, deviceId: null,
      shardId: "activity-00", issuer: "https://skillar.sh", sessionId, scopes: ["activity:read", "device:manage"] };
    await f.send("armDisconnectWriteFailure", { mode });
    const response = await f.api("/v1/activity/historical-projection/disconnect", { deviceId: "device-a" }, browser);
    assert.deepEqual([response.status, await response.json()], [status, answer]);
    const stored = (await f.rows("SELECT COUNT(*) n FROM historical_projection_blocks"))[0].n;
    assert.equal(stored, mode === "answer lost" ? 1 : 0);
    const profiles = await (await f.api("/v1/activity/dashboard/profiles", { disconnects: true }, browser)).json();
    assert.equal(profiles.devices[0].disconnect, stored === 1 ? "processing" : undefined);
  });
}

test("while an accepted disconnect is still being processed its history is excluded, not pending", async t => {
  const f = await fixture(t, { scheduled: true });
  const begin = await publish(f, [{ schemaVersion: 2, rows: [sess("history", "codex", 1),
    ev("search", "search", 1100, "codex", { revision: 1, sessionId: "history" })] }]);
  const sessionId = randomUUID();
  await f.accounts.prepare("INSERT INTO sessions(id,user_sub,expires_at) VALUES (?,'account-a',?)")
    .bind(sessionId, Math.floor(Date.now() / 1000) + 3600).run();
  const browser = { kind: "browser", accountId: "account-a", generation: 1, deviceId: null,
    shardId: "activity-00", issuer: "https://skillar.sh", sessionId, scopes: ["activity:read", "device:manage"] };
  const activityWindow = { fromMs: 1000, toMs: 1200 };
  const profiles = async () => (await f.api("/v1/activity/dashboard/profiles", { activityWindow, disconnects: true }, browser)).json();
  assert.equal((await read(f, "/v1/activity/overview", begin, { activityWindow })).body.pendingHistoricalActivity, true);
  assert.equal((await profiles()).devices[0].disconnect, undefined);
  await f.accounts.prepare(`CREATE TRIGGER fail_account_write BEFORE UPDATE OF revoked_at ON devices
    BEGIN SELECT RAISE(ABORT,'injected failure'); END`).run();
  assert.equal((await f.api("/v1/activity/historical-projection/disconnect", { deviceId: "device-a" }, browser)).status, 202);
  const processing = await profiles();
  assert.equal(processing.devices[0].disconnect, "processing");
  assert.equal(processing.devices[0].revokedAt, null);
  assert.equal(processing.revokedHistoricalActivity, true);
  const overview = await read(f, "/v1/activity/overview", begin, { activityWindow });
  assert.equal(overview.status, 200);
  assert.equal(overview.body.pendingHistoricalActivity, undefined);
  assert.equal(overview.body.searches, 0);
  await f.accounts.prepare("DROP TRIGGER fail_account_write").run();
  await f.send("tick", {});
  const completed = await profiles();
  assert.equal(completed.devices[0].disconnect, "completed");
  assert.equal(completed.revokedHistoricalActivity, true);
  // A Pages deployment that does not ask for the field would reject it.
  assert.equal("disconnect" in (await (await f.api("/v1/activity/dashboard/profiles", {}, browser)).json()).devices[0], false);
});

test("a failed account write after the disconnect fence recovers without the browser", async t => {
  const f = await fixture(t, { scheduled: true });
  const begin = await publish(f, [{ schemaVersion: 2, rows: [sess("history", "codex", 1),
    ev("search", "search", 1100, "codex", { revision: 1, sessionId: "history" })] }]);
  const sessionId = randomUUID();
  await f.accounts.prepare("INSERT INTO sessions(id,user_sub,expires_at) VALUES (?,'account-a',?)")
    .bind(sessionId, Math.floor(Date.now() / 1000) + 3600).run();
  const browser = { kind: "browser", accountId: "account-a", generation: 1, deviceId: null,
    shardId: "activity-00", issuer: "https://skillar.sh", sessionId, scopes: ["activity:read", "device:manage"] };
  const revoke = () => f.api("/v1/activity/historical-projection/disconnect", { deviceId: "device-a" }, browser);
  const readDevice = () => f.accounts.prepare("SELECT revoked_at FROM devices WHERE device_id='device-a'").first();
  await f.accounts.prepare(`CREATE TRIGGER fail_account_write BEFORE UPDATE OF revoked_at ON devices
    BEGIN SELECT RAISE(ABORT,'injected failure'); END`).run();
  const accepted = await revoke();
  assert.equal(accepted.status, 202);
  assert.deepEqual(await accepted.json(), { revoked: false, disconnect: "processing" });
  assert.equal((await readDevice()).revoked_at, null);
  assert.equal((await f.rows("SELECT disconnect_completed_at FROM historical_projection_blocks"))[0].disconnect_completed_at, null);
  await f.send("tick", {});
  assert.equal((await readDevice()).revoked_at, null);
  assert.equal((await f.rows("SELECT COUNT(*) n FROM session_index_batches"))[0].n, 0);
  await f.accounts.prepare("DROP TRIGGER fail_account_write").run();
  await f.accounts.prepare("DELETE FROM sessions WHERE id=?").bind(sessionId).run();
  await f.send("tick", {});
  assert.notEqual((await readDevice()).revoked_at, null);
  assert.notEqual((await f.rows("SELECT disconnect_completed_at FROM historical_projection_blocks"))[0].disconnect_completed_at, null);
  assert.equal((await f.rows("SELECT COUNT(*) n FROM event_facts"))[0].n, 0);
  assert.equal((await f.rows("SELECT COUNT(*) n FROM session_index_batches"))[0].n, 0);
  assert.equal((await read(f, "/v1/activity/overview", begin, { activityWindow: { fromMs: 1000, toMs: 1200 } })).status, 403);
});


test("overview publication advances when the earlier receipt finishes after the later one", async t => {
  const f = await fixture(t, { scheduled: true });
  const doc = id => ({ schemaVersion: 2, rows: [sess(id, "codex", 1),
    ev(`search-${id}`, "search", 1100, "codex", { revision: 1, sessionId: id })] });
  const window = { fromMs: 1000, toMs: 1200 };
  const first = await publish(f, [...Array.from({ length: 4 }, () => ({ schemaVersion: 2, rows: [] })), doc("first")], window, { snapshotId: "first:history9" });
  await publish(f, [doc("second")], window, { purpose: "backfill" });
  const overview = () => read(f, "/v1/activity/overview", first, { activityWindow: window });
  await f.send("tick", {});
  const laterFirst = (await overview()).body;
  assert.equal(laterFirst.searches, 1);
  assert.equal(laterFirst.pendingHistoricalActivity, true);
  assert.equal(laterFirst.historicalRevision, 1);
  await f.send("tick", {});
  const both = (await overview()).body;
  assert.equal(both.searches, 2);
  assert.equal(both.pendingHistoricalActivity, undefined);
  assert.equal(both.historicalRevision, 2);
});
