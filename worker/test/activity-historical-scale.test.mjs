// SPDX-License-Identifier: AGPL-3.0-only
// IYEN-465: 큰 backfill의 과거 스킬 사용 집계.
import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { fixture, publish, ref, snapshot } from "./helpers/activity-reports.mjs";
import { LOADS, PAGES, PARTS, history, paginate, publishParts } from "./helpers/report-backfill.mjs";

const RANGE = { fromMs: -8_640_000_000_000_000, toMs: 8_640_000_000_000_000 };
const small = { table: "events", key: JSON.stringify(["small"]), revision: 1, operation: "upsert", sourceOrder: 1,
  values: { id: "small", session_id: "s1", kind: "load", ts: Date.now() - 1000, runtime: "codex",
    skill_uri: "skill://team/synthetic/SKILL.md", data_json: "{}" } };

// IYEN-465: 기준 자료 479페이지. 겹친 실행, 중간 실패, 뒤의 작은 출처.
test("a large backfill is counted whole or not at all, once under overlapping runs, without starving a small source",
  { timeout: 900000 }, async t => {
    const f = await fixture(t, { suffix: `
import { projectPendingHistoricalSkillUsage } from "./src/activity/historical-skill-usage.ts";
fixtureActions.usage=async env=>{await projectPendingHistoricalSkillUsage({...env,ACTIVITY_INGEST_ENABLED:"true"});return {};};
// 겹친 실행은 요청 하나 안에서 만든다. 두 요청으로 보내면 느린 기계에서 뒤의 연결이 응답 없이 끊긴다.
fixtureActions.overlap=async env=>{await Promise.all([fixtureActions.usage(env),fixtureActions.usage(env)]);return {};};
` }), now = Date.now();
    const empty = [{ schemaVersion: 2, rows: [] }];
    await publish(f, empty, { cut: 5, snapshotId: "initial", range: RANGE, backfill: null });
    await publish(f, empty, { cut: 5, snapshotId: "initial", batchPrefix: "initial-other", sourceDomain: "other", range: RANGE, backfill: null });
    const begin = await publishParts(f, paginate(history(now), PAGES, PARTS));
    const other = await snapshot(f, [{ schemaVersion: 2, rows: [small] }], {
      // 같은 이력 동의 아래의 다른 출처.
      cut: 5, purpose: "backfill", snapshotId: "history", batchPrefix: "small", sourceDomain: "other", projectId: "device:device-a",
      backfill: { version: 1, snapshotId: "history", journalCut: 5 }, range: RANGE,
    });
    await f.consent(other.begin, { scope: { deviceId: "device-a", projectIds: ["device:device-a"], rootIds: [] } });
    const opened = await f.send("begin", other.begin);
    assert.equal(opened.status, 200, JSON.stringify(opened.body));
    assert.equal((await other.stage(0)).status, 200);
    assert.equal((await f.send("complete", ref(other.begin))).status, 200);
    const totals = async domain => (await f.db.prepare(`SELECT COALESCE(SUM(reads),0) AS reads,
      COALESCE(SUM(exposures),0) AS exposures FROM skill_daily_usage_backfill WHERE source_domain=?`).bind(domain).first());
    const marked = async domain => (await f.db.prepare(
      "SELECT COUNT(*) AS n FROM session_index_batches WHERE source_domain=?").bind(domain).first()).n;

    // 큰 출처의 한 원본이 없으면 합계도 완료 표식도 남지 않는다.
    const object = (await f.db.prepare(`SELECT object_key FROM content_uploads WHERE source_domain=?
      AND batch_id LIKE 'history.7-%' LIMIT 1`).bind(begin.sourceDomain).first()).object_key;
    const bytes = await (await f.bucket.get(object)).arrayBuffer();
    await f.bucket.delete(object);
    await f.send("usage", {});
    assert.deepEqual(await totals(begin.sourceDomain), { reads: 0, exposures: 0 });
    assert.equal(await marked(begin.sourceDomain), 0);
    await f.bucket.put(object, bytes);

    assert.equal((await f.send("overlap", {})).status, 200);
    await f.send("usage", {});
    assert.deepEqual(await totals(begin.sourceDomain), { reads: LOADS, exposures: 0 });
    assert.equal(await marked(begin.sourceDomain), 1);
    // 처음 실패한 실행을 빼고 세 번 안에 작은 출처도 끝난다.
    assert.equal((await totals("other")).reads, 1);
    assert.equal(await marked("other"), 1);
  });

const bundle = await build({ entryPoints: [fileURLToPath(new URL("../src/activity/historical-skill-usage.ts", import.meta.url))],
  bundle: true, write: false, format: "esm", platform: "neutral", mainFields: ["module", "main"], logLevel: "silent" });
const { usageRow } = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`);

test("what a run keeps of the 479 page history is a small part of it", () => {
  const rows = history(Date.now()), size = list => list.reduce((sum, row) => sum + JSON.stringify(row).length, 0);
  const kept = rows.map(usageRow).filter(row => row !== null);
  assert.equal(kept.length, rows.length);
  assert.ok(size(rows) > 110_000_000);
  assert.ok(size(kept) < 12_000_000, String(size(kept)));
  assert.equal(kept.filter(row => row.values.kind === "load").length, LOADS);
});

test("a kept row still names the skills it counts", () => {
  const event = (kind, data) => usageRow({ ...small, values: { ...small.values, kind, data_json: JSON.stringify(data) } });
  assert.deepEqual(JSON.parse(event("load", { uri: "skill://a", output: "x" }).values.data_json), { uri: "skill://a" });
  assert.deepEqual(JSON.parse(event("search", { candidates: [{ uri: "skill://a", score: 1 }, null], output: "x" }).values.data_json),
    { candidates: [{ uri: "skill://a" }, {}] });
  assert.equal(event("tool_call", { uri: "skill://a" }).values.data_json, "{}");
});
