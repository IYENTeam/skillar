// SPDX-License-Identifier: AGPL-3.0-only
// IYEN-442: 나눠 올린 과거 기록은 한 번에 올린 것과 같은 수로 읽히고, 다 올라오기 전에는 읽히지 않는다.
import assert from "node:assert/strict";
import test from "node:test";
import { fixture, publish, query, result, runtime, snapshot, ref } from "./helpers/activity-reports.mjs";

const SKILL = "skill://private/00000000-0000-4000-8000-000000000001/aaaa/skill.md";
const OTHER = "skill://private/00000000-0000-4000-8000-000000000002/bbbb/skill.md";
const ALL = { fromMs: 0, toMs: 8_640_000_000_000_000 };
const row = (table, id, values) => ({ table, key: JSON.stringify([id]), revision: 5,
  operation: "upsert", sourceOrder: 1, values });
const session = id => row("sessions", id, { id, runtime: "codex", runtime_session_id: id, conversation_id: null,
  client_name: null, cwd: "/p", started_at: NOW - 5000, ended_at: null, first_prompt: id,
  end_orders_json: "{}" });
const load = (id, sessionId, uri) => row("events", id, { id, session_id: sessionId, kind: "load",
  ts: NOW - 1000, runtime: "codex", skill_uri: uri, data_json: "{}" });
const clock = { table: "recording_clock", key: "[1]", revision: 5, operation: "upsert", sourceOrder: 1,
  values: { singleton: 1, domain: "original-domain", position: 0 } };
const NOW = Date.now();
const page = rows => ({ schemaVersion: 2, rows });

const suffix = `
import { projectPendingHistoricalOverviews } from "./src/activity/historical-overview.ts";
import { projectPendingHistoricalSkillUsage } from "./src/activity/historical-skill-usage.ts";
const on=env=>({...env,ACTIVITY_INGEST_ENABLED:"true"});
fixtureActions.project=async env=>{for(let i=0;i<3;i++)await projectPendingHistoricalOverviews(on(env));
  await projectPendingHistoricalSkillUsage(on(env));return {};};
`;

/** Publishes the rows as one snapshot or as parts; `upTo` stops before the later parts. */
async function backfill(f, parts, upTo = parts.length) {
  let first;
  for (const [index, rows] of parts.slice(0, upTo).entries()) {
    const documents = [page(rows)];
    const migration = await snapshot(f, documents, {
      cut: 5, purpose: "backfill", snapshotId: index === 0 ? "history" : `history.${index}`,
      backfill: { version: 1, snapshotId: "history", journalCut: 5 },
      projectId: "device:device-a", range: ALL,
      ...(parts.length > 1 ? { part: { index, count: parts.length } } : {}),
    });
    await f.consent(migration.begin, { scope: { deviceId: "device-a",
      projectIds: ["device:device-a"], rootIds: [] } });
    assert.equal((await f.send("begin", migration.begin)).status, 200);
    assert.equal((await migration.stage(0)).status, 200);
    assert.equal((await f.send("complete", ref(migration.begin))).status, 200);
    first ??= migration.begin;
  }
  await f.send("project", {});
  return first;
}
const scopeOf = begin => ({ deviceId: begin.deviceId, sourceDomain: begin.sourceDomain,
  generation: begin.generation, consentVersion: begin.consentVersion,
  projectId: begin.projectId, rootId: begin.rootId, range: begin.range, backfill: begin.backfill });
async function read(f, begin) {
  const usage = (await f.api("/v1/activity/skill-usage", scopeOf(begin))).body;
  const count = async table => (await f.rows(`SELECT COUNT(*) AS n FROM ${table}`))[0].n;
  // 대시보드 세션 목록이 부르는 경로다.
  const list = await f.api("/v1/activity/sessions", { ...scopeOf(begin), limit: 50, searchWithoutRead: false });
  assert.equal(list.status, 200, JSON.stringify(list.body));
  return { list: list.body.sessions ?? list.body.items, coverage: usage.coverage, usage: usage.rows, sessions: await count("session_facts"),
    events: await count("event_facts"), reads: await count("session_skill_reads_backfill") };
}
async function report(f, begin, kind) {
  const request = query(begin, { kind });
  const finished = f.finished(request.requestId);
  const accepted = await f.api("/v1/activity/query", request);
  assert.equal(accepted.status, 202, JSON.stringify(accepted.body));
  assert.equal((await finished).state, "complete");
  return (await result(f, request)).value.payload;
}
// 세션 s2는 첫 조각의 읽기를, 뒤 조각의 세션 행이 설명한다.
const history = () => [
  [session("s1"), load("a", "s1", SKILL), load("b", "s2", SKILL)],
  [session("s2"), load("c", "s2", OTHER)],
  [clock],
];

async function prepared(t) {
  const f = await fixture(t, { suffix });
  await publish(f, [page([])], { cut: 5, snapshotId: "initial", projectId: "device:device-a", range: ALL,
    backfill: null });
  return f;
}

test("a backfill sent in parts reads the same as one sent whole", { timeout: 60_000 }, async t => {
  const whole = await prepared(t), split = await prepared(t);
  const parts = history();
  const a = await backfill(whole, [parts.flat()]);
  const b = await backfill(split, parts);
  const expected = await read(whole, a);
  assert.equal(expected.sessions, 2);
  assert.equal(expected.events, 3);
  assert.equal(expected.list.length, 2);
  assert.deepEqual(await read(split, b), expected);
  await runtime(whole, a, {});
  await runtime(split, b, {});
  for (const kind of ["stats", "sessions"]) {
    assert.deepEqual(await report(split, b, kind), await report(whole, a, kind), kind);
  }
});

test("a backfill with a part still missing is not read", { timeout: 60_000 }, async t => {
  const f = await prepared(t);
  const begin = await backfill(f, history(), 2);
  const seen = await read(f, begin);
  assert.equal(seen.sessions, 0);
  assert.equal(seen.events, 0);
  assert.deepEqual(seen.usage, []);
  assert.deepEqual(seen.list, []);
});
