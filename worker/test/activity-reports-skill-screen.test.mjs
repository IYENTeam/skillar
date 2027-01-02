// IYEN-427: 스킬 화면 보고서 하나가 세션마다 trace를 읽던 계산과 같은 값을 내는지 본다.
import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { fixture, ingest, publish, query, result, runtime } from "./helpers/activity-reports.mjs";

const bundle = await build({ entryPoints: [fileURLToPath(new URL("../../shared/skill-screen.ts", import.meta.url))],
  bundle: true, write: false, format: "esm", platform: "neutral", logLevel: "silent" });
const { observeSession, summarizeSkillScreen } = await import(
  `data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`);

const MINUTE = 60_000, DAY = 86_400_000;
const document = rows => ({ schemaVersion: 2, rows });
const row = (table, key, values, revision = 2) => ({
  table, key: JSON.stringify([key]), revision, operation: "upsert", sourceOrder: revision, values });
const clock = row("recording_clock", 1, { singleton: 1, domain: "original-domain", position: 0 }, 1);
const uri = "skill://private/11111111-1111-4111-8111-111111111111/SKILL.md";
const other = "skill://private/22222222-2222-4222-8222-222222222222/SKILL.md";
const skill = row("skills", uri, { uri, root_id: "root", name: "named skill", description: "d", tags_json: "[]",
  when_to_use: null, examples_json: "[]", aliases_ko_json: "[]", group_id: null, group_stage: null,
  invocation: "automatic", body_head: "", digest: "sha256:skill", manifest_digest: "sha256:skill",
  resources_json: "[]", mtime_ms: 0, removed_at: null });
const session = (id, startedAt, changes = {}) => row("sessions", id, {
  id, runtime: "codex", runtime_session_id: id, conversation_id: null, client_name: null, cwd: null,
  started_at: startedAt, ended_at: null, first_prompt: "asked", end_orders_json: "{}", ...changes });
const event = (id, sessionId, ts, kind, data = {}, changes = {}) => row("events", id, {
  id, ts, kind, source: "mcp", session_id: sessionId, attribution_method: "runtime_id",
  attribution_reason: null, runtime: "codex", trace_id: null, load_id: null, skill_uri: null,
  text: null, text_length: null, text_digest: null, data_json: JSON.stringify(data),
  tool_use_id: null, turn_key: null, call_id: null, span_id: null, source_key: null,
  recording_orders_json: "{}", ...changes });

// 같은 질의는 끝난 보고서를 다시 쓰므로 한 번만 요청한다.
const asked = new WeakMap();
async function value(f, begin, selection) {
  const memo = asked.get(f) ?? new Map(), key = JSON.stringify(selection);
  asked.set(f, memo);
  if (memo.has(key)) return memo.get(key);
  const request = query(begin, selection), finished = f.finished(request.requestId);
  const accepted = await f.api("/v1/activity/query", request);
  assert.equal(accepted.status, 202, JSON.stringify(accepted.body));
  const outcome = await finished;
  assert.equal(outcome.state, "complete", JSON.stringify(outcome));
  memo.set(key, (await result(f, request)).value);
  return memo.get(key);
}
/** 바꾸기 전 화면의 순서: 세션 목록, 스킬 목록, 세션마다 trace. */
async function perSession(f, begin, filter) {
  const sessions = (await value(f, begin, { kind: "sessions", filter })).payload;
  const names = new Map((await value(f, begin, { kind: "skills" })).payload.map(item => [item.uri, item.name]));
  const observed = [];
  for (const { id } of sessions) observed.push(observeSession(id, (await value(f, begin, { kind: "trace", sessionId: id })).payload));
  return summarizeSkillScreen({ sessions: sessions.length, observed, partial: false }, filter, names);
}
const sorted = summary => ({ ...summary, skills: summary.skills.map(item => ({ ...item, weeks: [...item.weeks].sort() }))
  .sort((a, b) => a.uri.localeCompare(b.uri)) });

test("one skill-screen report adds up to the same numbers as the per-session traces", { timeout: 120000 }, async t => {
  const f = await fixture(t), now = Date.now();
  const begin = await publish(f, [document([clock])]);
  const request = (id, sessionId, ts, data, changes) => event(id, sessionId, ts, "skill_request", data, changes);
  await ingest(f, begin, [
    skill,
    session("a", now - 20 * DAY),
    session("b", now - DAY, { runtime: "claude-code" }),
    session("auto", now - DAY, { first_prompt: null }),
    row("loads", "l1", { load_id: "l1", trace_id: null, uri, manifest_digest: "sha256:aaaa1111",
      resources_json: "[]", created_at: now - 20 * DAY }),
    // 요청 짝, 후보 중복, 추적되는 원시 검색, 예전 방식의 검색·읽기·실패
    request("a1", "a", now - 20 * DAY, { requestId: "r1", operation: "search", status: "in_progress" }),
    request("a2", "a", now - 20 * DAY + 1, { requestId: "r1", operation: "search", status: "succeeded", traceId: "t1",
      total: 2, candidates: [{ uri }, { uri: other }, { uri }] }),
    event("a3", "a", now - 20 * DAY + 2, "search", { requestId: "r1", candidates: [{ uri }] }),
    event("a4", "a", now - 20 * DAY + 3, "load", {}, { load_id: "l1" }),
    event("a5", "a", now - 20 * DAY + 4, "error", { tool: "load_skill", code: "not_found" }, { skill_uri: other }),
    request("b1", "b", now - DAY, { requestId: "r2", operation: "load", status: "succeeded", uri }),
    event("b2", "b", now - DAY + 1, "load", { requestId: "r2", uri, manifestDigest: "sha256:bbbb2222" }, { skill_uri: uri }),
    event("b3", "b", now - DAY + 2, "search", { traceId: "t2", candidates: [{ uri: other }] }),
    event("b4", "b", now - DAY + 3, "load", {}, { skill_uri: other }),
    event("c1", "auto", now - DAY + 4, "tool_call", { toolName: "x" }),
    event("u1", "unattributed", now - DAY, "load", {}, { skill_uri: other }),
  ]);
  await runtime(f, { ...begin, cut: 2 }, {});

  for (const filter of [{}, { from: now - 7 * DAY, to: now }, { to: now - 7 * DAY }, { runtime: ["claude-code"] },
    { automated: "include" }, { automated: "only" }]) {
    const report = await value(f, begin, { kind: "skill-screen", filter });
    assert.deepEqual(sorted(report.payload), sorted(await perSession(f, begin, filter)), JSON.stringify(filter));
  }
  const all = (await value(f, begin, { kind: "skill-screen", filter: {} })).payload;
  assert.deepEqual([all.sessions, all.searches, all.loads, all.partial], [2, 2, 4, false]);
  const first = all.skills.find(item => item.uri === uri);
  assert.deepEqual([first.name, first.digest, first.candidates, first.reads, first.sessions],
    ["named skill", "sha256:bbbb2222", 1, 2, 2]);
});

test("a skill-screen report over expired records says so and an empty one has no rows", { timeout: 60000 }, async t => {
  const f = await fixture(t), now = Date.now();
  const begin = await publish(f, [document([clock])]);
  const first = await ingest(f, begin, [session("s", now - 40 * DAY),
    event("old", "s", now - 40 * DAY, "load", {}, { skill_uri: uri })]);
  await ingest(f, begin, [{ ...event("kept", "t", now - MINUTE, "load", {}, { skill_uri: uri }), revision: 3, sourceOrder: 3 }],
    { from: 2, through: 3, sequence: 2 });
  await runtime(f, { ...begin, cut: 3 }, {});
  await f.db.prepare("UPDATE content_uploads SET created_at=? WHERE batch_id=?").bind(now - 31 * DAY, first.batchId).run();
  const report = await value(f, begin, { kind: "skill-screen", filter: {} });
  assert.equal(report.coverage.expired, true);
  assert.deepEqual([report.payload.sessions, report.payload.loads, report.payload.skills], [0, 0, []]);
});

test("a session whose trace fails makes the report partial and keeps the other sessions", { timeout: 60000 }, async t => {
  const f = await fixture(t), now = Date.now();
  const begin = await publish(f, [document([clock])]);
  await ingest(f, begin, [
    skill,
    session("kept-a", now - DAY), session("broken", now - DAY + 1), session("kept-b", now - DAY + 2),
    event("a1", "kept-a", now - DAY, "search", { traceId: "t1", candidates: [{ uri }] }),
    event("a2", "kept-a", now - DAY + 1, "load", { manifestDigest: "sha256:aaaa1111" }, { skill_uri: uri }),
    // 세션 목록은 이 세션을 읽지만, 문자열로 바꿀 수 없는 요청 번호 때문에 trace 계산이 던진다.
    event("x1", "broken", now - DAY, "load", {}, { skill_uri: other }),
    event("x2", "broken", now - DAY + 1, "skill_request", { requestId: { toString: null }, operation: "load", status: "succeeded" }),
    event("b1", "kept-b", now - DAY, "load", {}, { skill_uri: uri }),
  ]);
  await runtime(f, { ...begin, cut: 2 }, {});

  const { payload } = await value(f, begin, { kind: "skill-screen", filter: {} });
  assert.deepEqual([payload.partial, payload.measured, payload.sessions, payload.searches, payload.loads], [true, true, 3, 1, 2]);
  assert.deepEqual(payload.skills.map(({ weeks: _weeks, ...item }) => item),
    [{ uri, name: "named skill", digest: "sha256:aaaa1111", candidates: 1, reads: 2, sessions: 2 }]);
});
