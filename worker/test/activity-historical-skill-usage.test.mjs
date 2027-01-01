// SPDX-License-Identifier: AGPL-3.0-only
// IYEN-202: 승인한 과거 기록이 스킬 사용 순위에 반영된다.
import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import test from "node:test";
import { fixture as migrationFixture, snapshot, ref } from "./helpers/activity-migrations.mjs";
import { packet } from "./helpers/activity-content.mjs";

const SKILL = "skill://private/00000000-0000-4000-8000-000000000001/aaaa/skill.md";
const SKILL2 = "skill://private/00000000-0000-4000-8000-000000000002/bbbb/skill.md";
const row = (table, key, values, revision) => ({ table, key: JSON.stringify([key]), revision,
  operation: "upsert", sourceOrder: 1, values });
const load = (id, uri, revision, ts = Date.now() - 1000) => row("events", id,
  { id, session_id: "s1", kind: "load", ts, runtime: "codex", skill_uri: uri, data_json: "{}" }, revision);
const search = (id, revision) => row("events", id, { id, session_id: "s1", kind: "search", ts: Date.now() - 1000,
  runtime: "codex", skill_uri: null, data_json: "{}" }, revision);
const page = (...rows) => ({ schemaVersion: 2, rows });

async function fixture(t) {
  return migrationFixture(t, {
    migrations: ["0004_reports.sql", "0005_runtime.sql", "0006_dashboard_eval.sql"],
    sourceSuffix: `
import { projectPendingHistoricalOverviews } from "./src/activity/historical-overview.ts";
import { projectPendingHistoricalSkillUsage } from "./src/activity/historical-skill-usage.ts";
import { fillSkillReadIndex } from "./src/activity/skill-read-fill.ts";
const on=env=>({...env,ACTIVITY_INGEST_ENABLED:"true"});
fixtureActions.index=async env=>{await projectPendingHistoricalOverviews(on(env));return {};};
fixtureActions.usage=async env=>{await projectPendingHistoricalSkillUsage(on(env));return {};};
fixtureActions.fill=async env=>{await fillSkillReadIndex(on(env));return {};};
`,
  });
}
async function publish(f, documents, { cut = 1, purpose = "initial" } = {}) {
  const migration = await snapshot(f, documents, {
    cut, purpose, snapshotId: randomUUID(), projectId: "device:device-a",
    range: { fromMs: 0, toMs: 8_640_000_000_000_000 },
  });
  await f.consent(migration.begin, { scope: { deviceId: "device-a", projectIds: ["device:device-a"], rootIds: [] } });
  assert.equal((await f.send("begin", migration.begin)).status, 200);
  for (let index = 0; index < documents.length; index++) assert.equal((await migration.stage(index)).status, 200);
  assert.equal((await f.send("complete", ref(migration.begin))).status, 200);
  return migration.begin;
}
const scopeOf = begin => ({ deviceId: begin.deviceId, sourceDomain: begin.sourceDomain,
  generation: begin.generation, consentVersion: begin.consentVersion,
  projectId: begin.projectId, rootId: begin.rootId, range: begin.range, backfill: begin.backfill });
async function ingest(f, begin, rows, { sequence = 1, from = 1, through = 2 } = {}) {
  const p = await packet(page(...rows), { batchId: randomUUID(), sequence, from, through });
  for (const upload of p.uploads) {
    assert.equal((await f.api("/v1/activity/chunks", { ...upload, ...scopeOf(begin) })).status, 201);
  }
  const accepted = await f.api("/v1/activity/batches", { ...p.batch, ...scopeOf(begin) });
  assert.equal(accepted.status, 200, await accepted.clone().text());
}
async function usage(f, begin) {
  const response = await f.api("/v1/activity/skill-usage", scopeOf(begin));
  assert.equal(response.status, 200, await response.clone().text());
  const body = await response.json();
  return { ...body, reads: Object.fromEntries(body.rows.map(r => [r.skillUri, r.reads])) };
}

test("scheduled projection turns a historical snapshot into ranked skill reads, once", async t => {
  const f = await fixture(t);
  const begin = await publish(f, [page(load("a", SKILL, 1), load("b", SKILL, 1)), page(load("c", SKILL2, 1))]);
  assert.equal((await usage(f, begin)).coverage, "pending_backfill");
  // 수정 전 버전에서 건수 반영만 끝난 계정도 다음 실행에서 반영된다.
  await f.send("index", {});
  assert.equal((await usage(f, begin)).coverage, "pending_backfill");
  await f.send("usage", {});
  const first = await usage(f, begin);
  assert.equal(first.coverage, "current");
  assert.deepEqual(first.reads, { [SKILL]: 2, [SKILL2]: 1 });
  await f.send("index", {});
  await f.send("usage", {});
  assert.deepEqual(await usage(f, begin), first);
});

test("live reads and re-approved snapshots are not counted twice", async t => {
  const f = await fixture(t);
  const initial = await publish(f, [page()]);
  await ingest(f, initial, [load("live", SKILL, 2)]);
  const history = () => [load("live", SKILL, 5), load("old", SKILL, 5), load("late", SKILL2, 5)];
  const first = await publish(f, [page(...history())], { cut: 5, purpose: "backfill" });
  assert.equal((await usage(f, first)).coverage, "pending_backfill");
  await f.send("usage", {});
  assert.deepEqual((await usage(f, first)).reads, { [SKILL]: 2, [SKILL2]: 1 });
  // 스냅샷에 있던 이벤트가 밀린 커서로 뒤늦게 수집돼도 그대로이고, 새 읽기만 더해진다.
  await ingest(f, first, [load("late", SKILL2, 3), load("new", SKILL2, 6)], { sequence: 2, from: 2, through: 6 });
  assert.deepEqual((await usage(f, first)).reads, { [SKILL]: 2, [SKILL2]: 2 });
  const second = await publish(f, [page(...history(), load("new", SKILL2, 6))], { cut: 6, purpose: "backfill" });
  await f.send("usage", {});
  const after = await usage(f, second);
  assert.equal(after.coverage, "current");
  assert.deepEqual(after.reads, { [SKILL]: 2, [SKILL2]: 2 });
  assert.equal(after.skillsPending, true);
  // 새 색인이 스냅샷까지 채운 뒤에도 같은 수다.
  for (let tick = 0; tick < 3; tick++) await f.send("fill", {});
  const filled = await usage(f, second);
  assert.equal(filled.skillsPending, undefined);
  assert.deepEqual(filled.reads, after.reads);
});

test("a new snapshot awaiting projection keeps the reads already counted", async t => {
  const f = await fixture(t);
  await publish(f, [page(load("a", SKILL, 1))]);
  await f.send("usage", {});
  const next = await publish(f, [page(load("a", SKILL, 5), load("b", SKILL2, 5))], { cut: 5, purpose: "backfill" });
  const pending = await usage(f, next);
  assert.equal(pending.coverage, "pending_backfill");
  assert.deepEqual(pending.reads, { [SKILL]: 1 });
});

test("history without any skill read is current and empty", async t => {
  const f = await fixture(t);
  const begin = await publish(f, [page(search("q", 1))]);
  await f.send("usage", {});
  const result = await usage(f, begin);
  assert.equal(result.coverage, "current");
  assert.deepEqual(result.rows, []);
});

test("a purged page does not leave the ranking pending: the rest is shown and the omission is flagged", async t => {
  const f = await fixture(t);
  const begin = await publish(f, [page(load("a", SKILL, 1)), page(load("b", SKILL2, 1))]);
  await f.db.prepare("UPDATE content_uploads SET state='purged' WHERE batch_id LIKE '%-page-1'").run();
  await f.send("usage", {});
  const result = await usage(f, begin);
  assert.equal(result.coverage, "expired");
  assert.equal(result.omitted, true);
  assert.deepEqual(result.reads, { [SKILL]: 1 });
});

test("an accepted disconnect stops new historical counts", async t => {
  const f = await fixture(t);
  await publish(f, [page(load("a", SKILL, 1))]);
  await f.db.prepare("INSERT INTO historical_projection_blocks(account_id,generation,device_id,disconnect_requested_at) VALUES ('account-a',1,'device-a',1)").run();
  await f.send("usage", {});
  assert.deepEqual(await f.rows("SELECT * FROM skill_daily_usage_backfill"), []);
});

test("live reads collected before the count index (0017) are not counted twice", async t => {
  const f = await fixture(t);
  const initial = await publish(f, [page()]);
  await ingest(f, initial, [load("live", SKILL, 2)]);
  await f.db.prepare("DELETE FROM activity_count_events").run();
  const first = await publish(f, [page(load("live", SKILL, 5), load("old", SKILL2, 5))], { cut: 5, purpose: "backfill" });
  await f.send("usage", {});
  assert.deepEqual((await usage(f, first)).reads, { [SKILL]: 1, [SKILL2]: 1 });
  const second = await publish(f, [page(load("live", SKILL, 6), load("old", SKILL2, 6))], { cut: 6, purpose: "backfill" });
  await f.send("usage", {});
  assert.deepEqual((await usage(f, second)).reads, { [SKILL]: 1, [SKILL2]: 1 });
});

const tombstone = (f, type, key) => f.db.prepare(`INSERT INTO entity_tombstones
  (account_id,generation,device_id,source_domain,entity_type,entity_key,revision)
  SELECT account_id,generation,device_id,source_domain,?,?,9 FROM migration_runs LIMIT 1`).bind(type, key).run();

test("an event deleted before the historical projection leaves the rest ranked with an omission notice", async t => {
  const f = await fixture(t);
  const begin = await publish(f, [page(load("a", SKILL, 1), load("b", SKILL2, 1))]);
  await tombstone(f, "event", "b");
  await f.send("usage", {});
  const result = await usage(f, begin);
  assert.equal(result.coverage, "current");
  assert.equal(result.omitted, true);
  assert.deepEqual(result.reads, { [SKILL]: 1 });
});

test("a deleted session is left out, live reads wiped by that deletion are counted from history", async t => {
  const f = await fixture(t);
  const initial = await publish(f, [page()]);
  await ingest(f, initial, [load("live", SKILL, 2)]);
  const other = row("events", "gone", { id: "gone", session_id: "s2", kind: "load", ts: Date.now() - 1000,
    runtime: "codex", skill_uri: SKILL2, data_json: "{}" }, 5);
  const begin = await publish(f, [page(load("live", SKILL, 5), other)], { cut: 5, purpose: "backfill" });
  // 삭제 커밋이 하는 일: 툼스톤을 남기고 출처의 수집분 집계와 인덱스 영수증을 지운다.
  await tombstone(f, "session", "s2");
  for (const table of ["skill_daily_usage", "session_index_batches"]) await f.db.prepare(`DELETE FROM ${table}`).run();
  await f.send("usage", {});
  const result = await usage(f, begin);
  assert.equal(result.coverage, "current");
  assert.deepEqual(result.reads, { [SKILL]: 1 });
  // 집계가 끝난 뒤의 삭제는 지금처럼 '준비 중'으로 남는다.
  await f.db.prepare("DELETE FROM session_index_batches").run();
  assert.equal((await usage(f, begin)).coverage, "pending_backfill");
});
