// IYEN-452: a history larger than one run could read page by page still gets its reports.
import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { ingest, publish, runtime } from "./helpers/activity-reports.mjs";
import { EVENTS, history, LOADS, PAGES, paginate, PARTS, publishParts, SESSIONS, SKILL } from "./helpers/report-backfill.mjs";
import { fixture, measured } from "./helpers/report-scale.mjs";

const ALL = { fromMs: -8_640_000_000_000_000, toMs: 8_640_000_000_000_000 };
const complete = report => assert.equal(report.outcome.state, "complete", JSON.stringify(report.outcome));
const withinPlatform = report => assert.ok(report.calls.calls <= 10_000 && report.calls.queries <= 10_000, JSON.stringify(report.calls));
const sum = values => values.reduce((a, b) => a + b, 0);

async function source(t, parts) {
  const f = await fixture(t);
  await publish(f, [{ schemaVersion: 2, rows: [] }], { cut: 5, snapshotId: "initial", projectId: "device:device-a", range: ALL, backfill: null });
  const begin = await publishParts(f, parts);
  await runtime(f, begin, {});
  return { f, begin };
}

test("every report kind of the 479 page history completes, and new records are counted", { timeout: 900_000 }, async t => {
  const now = Date.now(), rows = history(now);
  const parts = paginate(rows, PAGES, PARTS);
  assert.equal(sum(parts.map(part => part.length)), PAGES);
  assert.ok(sum(rows.map(row => row.values.data_json?.length ?? 0)) > 110_000_000);
  const { f, begin } = await source(t, parts);
  const filter = { automated: "include" };
  const run = async (selection, changes) => {
    const report = await measured(f, begin, selection, changes);
    complete(report);
    withinPlatform(report);
    t.diagnostic(`${selection.kind}: ${JSON.stringify(report.calls)}`);
    return report.value.payload;
  };

  const stats = await run({ kind: "stats", filter: {} });
  assert.equal(stats.unattributed.loads, 0);
  // The other kinds are asked at once, as a dashboard does: the ones that arrive together share one pass.
  const [sessions, flow, heatmap, week, trace, sessionTree] = await Promise.all([
    run({ kind: "sessions", filter }),
    run({ kind: "flow", filter, unit: "load_requests" }),
    run({ kind: "heatmap", filter, tz: "UTC", weekStart: 1, bucketHours: 1 }),
    run({ kind: "skill-week", filter: {} }),
    run({ kind: "trace", sessionId: "session-7" }),
    run({ kind: "session-report", sessionId: "session-7", automated: "include" }),
  ]);
  assert.equal(new Set(sessions.map(item => item.id)).size, SESSIONS);
  assert.equal(sessions.length, SESSIONS);
  assert.equal(flow.requestCount, LOADS);
  assert.equal(sum(heatmap.cells.map(cell => cell.count)), SESSIONS);
  assert.deepEqual(week.rows.map(item => [item.uri, sum(item.counts)]), [[SKILL, LOADS]]);
  const own = rows.filter(row => row.table === "events" && row.values.session_id === "session-7");
  assert.deepEqual(trace.map(step => step.ts), own.map(row => row.values.ts).sort((a, b) => a - b));
  const { tree } = sessionTree;
  assert.deepEqual([...tree.turns.flatMap(turn => turn.events), ...tree.unassignedEvents].map(event => event.id).sort(),
    own.map(row => row.values.id).sort());

  // Records added after the backfill: a report over their time alone counts exactly them.
  const added = now - 60_000;
  const newRows = [
    { table: "sessions", key: JSON.stringify(["new"]), revision: 6, operation: "upsert", sourceOrder: 6, values: {
      ...rows.find(row => row.table === "sessions").values, id: "new", runtime_session_id: "new", conversation_id: "new", started_at: added, first_prompt: "new" } },
    { table: "events", key: JSON.stringify(["new-load"]), revision: 6, operation: "upsert", sourceOrder: 6, values: {
      ...rows.find(row => row.values.kind === "load").values, id: "new-load", session_id: "new", ts: added + 1 } },
  ];
  await ingest(f, begin, newRows);
  await runtime(f, { ...begin, cut: 6 }, {}, 2);
  const recent = { from: now - 3_600_000, to: now + 3_600_000, automated: "include" };
  const request = { kind: "sessions", filter: recent };
  assert.deepEqual((await run(request)).map(item => [item.id, item.skills]), [["new", [SKILL]]]);
  const recentStats = await run({ kind: "stats", filter: recent });
  assert.equal(recentStats.lastEventTs, added + 1);
});

test("snapshots of 360 and 361 pages complete, and a report that failed before can be asked again", { timeout: 600_000 }, async t => {
  for (const pages of [360, 361]) {
    const rows = history(Date.now()).slice(0, pages);
    const { f, begin } = await source(t, paginate(rows, pages, 3));
    const first = await measured(f, begin, { kind: "stats", filter: {} });
    complete(first);
    withinPlatform(first);
    if (pages === 360) continue;
    await f.db.prepare("UPDATE report_jobs SET state='failed',error_code='report_pressure'").run();
    const again = await measured(f, begin, { kind: "stats", filter: {} });
    complete(again);
  }
});

test("a part whose content does not match its declared hash fails", { timeout: 60_000 }, async t => {
  const { f, begin } = await source(t, paginate(history(Date.now()).slice(0, 10), 2, 2));
  await f.db.prepare(`UPDATE migration_runs SET begin_json=json_set(begin_json,'$.snapshotHash',?)
    WHERE snapshot_id='history.1'`).bind("0".repeat(64)).run();
  const report = await measured(f, begin, { kind: "stats", filter: {} });
  assert.deepEqual([report.outcome.state, report.outcome.error], ["failed", "report_integrity"]);
});

test("a list report holds only what it reads, and still fails when that is too much", async () => {
  const bundle = await build({
    stdin: { contents: `export { factSet } from "./src/activity/report-facts.ts"; export { executeReport } from "./src/activity/report-execute.ts";`,
      resolveDir: fileURLToPath(new URL("..", import.meta.url)), loader: "ts" },
    bundle: true, write: false, format: "esm", platform: "node",
  });
  const { factSet, executeReport } = await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`);
  const now = Date.now(), rows = history(now), list = factSet({ kind: "stats", filter: {} }), all = factSet({ kind: "skill-usage" });
  for (const row of rows) list.apply(row);
  assert.equal(list.rows().filter(row => row.table === "sessions").length, SESSIONS);
  assert.equal(list.rows().filter(row => row.table === "events").length, EVENTS);
  assert.equal(list.rows().filter(row => row.values.kind === "load").length, LOADS);
  assert.throws(() => { for (const row of rows) all.apply(row); }, { code: "report_pressure" });
  const huge = factSet({ kind: "stats", filter: {} }), prompt = rows.find(row => row.values.kind === "prompt");
  assert.throws(() => {
    for (let n = 0; n < 80; n++) huge.apply({ ...prompt, key: `${n}`, values: { ...prompt.values, text: "x".repeat(1_000_000) } });
  }, { code: "report_pressure" });

  // The same list reports from the reduced rows as from every row, with each field the facts read from data_json.
  const data = [
    { candidates: [{ uri: SKILL, name: "a", rank: 1 }], query: "q", output: "long" }, { abstained: { reason: "no_overlap" }, query: "none" },
    { requestId: "r1", operation: "search", status: "succeeded", total: 2, startedAt: 1, firstCandidateUri: SKILL },
    { requestId: "r2", operation: "load", status: "failed", errorCode: "E", uri: SKILL },
    { tool: "load_skill", code: "E2", uri: SKILL }, { tool: "resources/read", resourceKind: "supporting_file", uri: SKILL },
  ];
  const kinds = ["search", "search", "skill_request", "skill_request", "error", "error"];
  const sample = rows.slice(0, 1200).map((row, n) => row.table !== "events" ? row : {
    ...row, values: { ...row.values, kind: kinds[n % 6], source: "mcp", data_json: JSON.stringify(data[n % 6]) } });
  const context = { capturedAtMs: now, activeRequests: [], tz: "UTC", ingest: { accepted: 0, rejected: 0, dropped: 0 } };
  const filter = { automated: "include" };
  for (const query of [{ kind: "stats", filter }, { kind: "sessions", filter: { ...filter, q: "none" } }, { kind: "sessions", filter },
    { kind: "flow", filter, unit: "search_requests" }, { kind: "flow", filter, unit: "load_requests" },
    { kind: "heatmap", filter, tz: "UTC", weekStart: 0, bucketHours: 4 }, { kind: "skill-week", filter: {} }]) {
    const full = factSet({ kind: "skill-usage" }), reduced = factSet(query);
    for (const row of sample) { full.apply(row); reduced.apply(row); }
    const report = set => executeReport({ query, tz: "UTC" }, set.rows(), context, now);
    assert.deepEqual(report(reduced), report(full), query.kind);
  }
});
