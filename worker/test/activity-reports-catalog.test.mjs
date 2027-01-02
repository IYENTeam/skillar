// IYEN-464: the skill list and the workflow list of a history too large to hold row by row.
import assert from "node:assert/strict";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { publish, runtime } from "./helpers/activity-reports.mjs";
import {
  catalog, FLOWS, history, listedSkills, paginate, PAGES, PARTS, PLAIN_SESSION, publishParts, SESSIONS,
} from "./helpers/report-backfill.mjs";
import { fixture, measured } from "./helpers/report-scale.mjs";

const ALL = { fromMs: -8_640_000_000_000_000, toMs: 8_640_000_000_000_000 };
const DAY = 86_400_000;

test("skills and flows of the 479 page history complete, also beside stats and sessions", { timeout: 1_200_000 }, async t => {
  const now = Date.now(), rows = [...history(now), ...catalog(now)];
  const f = await fixture(t);
  await publish(f, [{ schemaVersion: 2, rows: [] }], { cut: 5, snapshotId: "initial", projectId: "device:device-a", range: ALL, backfill: null });
  const begin = await publishParts(f, paginate(rows, PAGES, PARTS));
  await runtime(f, begin, {});
  const run = async selection => {
    const report = await measured(f, begin, selection);
    assert.equal(report.outcome.state, "complete", JSON.stringify([selection.kind, report.outcome]));
    assert.ok(report.calls.calls <= 10_000 && report.calls.queries <= 10_000, JSON.stringify(report.calls));
    t.diagnostic(`${selection.kind}: ${JSON.stringify(report.calls)}`);
    return report.value.payload;
  };
  const checkSkills = skills => assert.deepEqual(skills.map(item => item.uri), listedSkills());
  const registered = [
    ...Array.from({ length: FLOWS }, (_, k) => [`flow-${FLOWS - 1 - k}`, [`session-${FLOWS - 1 - k}`]]),
    ["ws:ws-plain", [`session-${PLAIN_SESSION}`]],
  ];
  const items = report => report.flows.map(item => [item.id, item.sessionIds]);
  // The default window of the sessions outside a workspace is seven days; the synthetic ones are twenty days old.
  const checkFlows = report => assert.deepEqual(items(report), registered);
  const checkRecent = report => {
    const linked = new Set([...Array.from({ length: FLOWS }, (_, k) => k), PLAIN_SESSION]);
    const outside = Array.from({ length: SESSIONS }, (_, n) => SESSIONS - 1 - n).filter(n => !linked.has(n))
      .slice(0, 100).map(n => `session-${n}`);
    assert.deepEqual(items(report), [["outside", outside], ...registered]);
  };
  const flows = { kind: "flows", limit: 100 }, recent = { ...flows, from: now - 30 * DAY };

  // As a dashboard asks them. A query is asked once: a repeated one is answered from the kept report, without a run.
  const [stats, sessions, together, skills] = await Promise.all([
    run({ kind: "stats", filter: {} }), run({ kind: "sessions", filter: { automated: "include" } }), run(recent), run({ kind: "skills" }),
  ]);
  assert.ok(stats.lastEventTs > 0);
  assert.equal(sessions.length, SESSIONS);
  checkRecent(together);
  checkSkills(skills);
  checkFlows(await run(flows));

  // Reports that failed before are answered from the same uploads.
  await f.db.prepare("UPDATE report_jobs SET state='failed',error_code='report_pressure'").run();
  checkSkills(await run({ kind: "skills" }));
  checkFlows(await run(flows));
  checkRecent(await run(recent));
});

test("skills and flows are the same from the reduced rows as from every row", async () => {
  const bundle = await build({
    stdin: { contents: `export { factSets } from "./src/activity/report-facts.ts"; export { executeReport } from "./src/activity/report-execute.ts";
      export { withEventSessions } from "./src/activity/report-event-sessions.ts";`,
      resolveDir: fileURLToPath(new URL("..", import.meta.url)), loader: "ts" },
    bundle: true, write: false, format: "esm", platform: "node",
  });
  const { factSets, executeReport, withEventSessions } =
    await import(`data:text/javascript;base64,${Buffer.from(bundle.outputFiles[0].text).toString("base64")}`);
  let state = 11;
  const next = size => (state = (state * 48271) % 2147483647) % size, any = list => list[next(list.length)];
  const maybe = value => next(2) ? value : null;
  const row = (table, id, revision, values) =>
    ({ table, key: JSON.stringify([id]), revision, operation: values === null ? "delete" : "upsert", sourceOrder: revision, values });
  const sessionId = () => any(["a", "b", "c", "d", "e"]);
  const ws = () => `w${next(3)}`, pane = () => `p${next(6)}`, flow = () => `f${next(4)}`, uri = () => `skill://team/s${next(4)}/SKILL.md`;
  const order = () => JSON.stringify(maybe({ d: next(100) }) ?? {});
  const change = revision => {
    const put = (table, id, values) => row(table, id, revision, next(10) === 0 ? null : values);
    switch (next(16)) {
      case 0: { const id = sessionId(); return put("sessions", id, { id, runtime: "codex", runtime_session_id: id, conversation_id: null,
        client_name: null, cwd: null, started_at: next(100), ended_at: maybe(next(500)), first_prompt: any([null, "ask", "[cron:00000000-0000-0000-0000-000000000000 x]"]),
        end_orders_json: order() }); }
      case 1: { const id = uri(); return put("skills", id, { uri: id, root_id: "r", name: `n${next(9)}`, description: "d", tags_json: "[]",
        when_to_use: maybe("w"), examples_json: "[]", aliases_ko_json: "[]", group_id: maybe("g"), group_stage: maybe("s"),
        invocation: "automatic", body_head: "b", digest: "h", manifest_digest: "m", resources_json: "[]", mtime_ms: 1, removed_at: next(4) ? null : 1 }); }
      case 2: { const id = ws(); return put("herdr_workspaces", id, { id, label: id, created_ms: next(300), closed_ms: maybe(next(500)) }); }
      case 3: { const id = `t${next(3)}`; return put("herdr_tabs", id, { id, workspace_id: ws(), label: id, created_ms: next(300), closed_ms: null }); }
      case 4: { const id = pane(); return put("herdr_panes", id, { id, workspace_id: ws(), tab_id: maybe(`t${next(3)}`), label: id, cwd: null,
        agent: "codex", created_ms: next(300), closed_ms: maybe(next(500)), last_seen_ms: next(500) }); }
      case 5: { const p = pane(), s = sessionId(); return put("pane_sessions", `${p}${s}`, { pane_id: p, agent: "codex",
        source: any(["reported", "unlinked", "inferred:cwd_time"]), agent_session_value: s, session_id: maybe(s),
        first_seen_ms: maybe(next(500)), last_seen_ms: maybe(next(500)) }); }
      case 6: { const id = flow(); return put("flows", id, { id, workspace_id: ws(), tab_id: maybe(`t${next(3)}`), spec_id: "spec", label: maybe("l"),
        registered_ms: next(300), ended_ms: maybe(200 + next(300)), start_event_ids_json: null, end_event_ids_json: maybe(`["${next(20)}"]`),
        end_sessions_json: null, end_spans_json: null, start_order_domain: maybe("d"), start_order: maybe(next(50)),
        end_order_domain: maybe("d"), end_order: maybe(50 + next(50)) }); }
      case 7: { const id = flow(), p = pane(); return put("flow_steps", `${id}${p}`, { flow_id: id, pane_id: p, step_id: "build", registered_ms: next(300) }); }
      case 8: return put("workflow_specs", "spec", { id: "spec", name: "build", version: 1, body_json: "{\"name\":\"build\",\"steps\":[]}", digest: "h", created_ms: 1 });
      case 9: { const id = String(next(20)), s = sessionId(); return put("load_candidates", `${id}${s}`, { load_id: id, session_id: s, ts: next(500) }); }
      case 10: return put("loads", `l${next(5)}`, { load_id: "l", trace_id: null, uri: uri(), manifest_digest: "m", resources_json: "[]", created_at: 1 });
      case 11: return put("otel_spans", `o${next(5)}`, { trace_id: "x", span_id: "o", parent_span_id: null, name: "tool", runtime: "codex",
        conversation_id: sessionId(), turn_key: null, call_id: null, start_ms: 1, end_ms: 2, received_at: 2, recording_orders_json: "{}" });
      case 12: return put("eval_cases", `c${next(5)}`, { id: "c", query: "q", expected_uri: null, from_trace_id: null, created_at: 1 });
      default: { const id = String(next(20)), kind = any(["prompt", "load", "search", "tool_call", "llm_call", "read_file", "native_skill"]);
        return put("events", id, { id, ts: next(500), kind, source: any(["mcp", "otel"]), session_id: any([sessionId(), "unattributed"]),
          attribution_method: "session_id", attribution_reason: maybe("ambiguous"), runtime: "codex", trace_id: null, load_id: null,
          skill_uri: maybe(uri()), text: "text", text_length: 4, text_digest: null,
          data_json: any(["{}", "{\"candidates\":[]}", "{\"candidates\":[{\"uri\":\"skill://team/s0/SKILL.md\",\"rank\":1}]}",
            "{\"uri\":\"skill://team/s1/SKILL.md\",\"output\":\"long\"}", "not json"]),
          tool_use_id: null, turn_key: null, call_id: null, span_id: null, source_key: null, recording_orders_json: order() }); }
    }
  };
  const context = { capturedAtMs: 1000, activeRequests: [], tz: "UTC", ingest: { accepted: 0, rejected: 0, dropped: 0 } };
  const queries = [{ kind: "skills" }, ...["exclude", "include", "only"].flatMap(automated => [
    { kind: "flows", limit: 100, automated }, { kind: "flows", limit: 2, automated, from: 100, to: 400 }])];
  let skills = 0, flows = 0, linked = 0;
  for (let round = 0; round < 200; round++) {
    const changes = Array.from({ length: 50 + next(300) }, (_, index) => change(index + 1));
    const latest = new Map();
    for (const item of changes) {
      if (item.operation === "delete") latest.delete(item.table + item.key); else latest.set(item.table + item.key, item);
    }
    const every = [...latest.values()], reduced = factSets(queries);
    for (const item of changes) reduced.apply(item);
    for (const query of queries) for (const history of [true, false]) {
      const report = rows => executeReport({ query, tz: "UTC" }, history ? rows : withEventSessions(query, rows), context, 1000);
      const expected = report(every);
      assert.deepEqual(report(reduced.rows(query)), expected, JSON.stringify(query));
      if (query.kind === "skills") skills += expected.length;
      else { flows += expected.flows.length; linked += expected.flows.reduce((sum, item) => sum + item.sessionIds.length, 0); }
    }
  }
  // The comparison is only worth something when the reports had content.
  assert.ok(skills > 100 && flows > 1000 && linked > 1000, JSON.stringify({ skills, flows, linked }));

  // A catalog that alone is too large still ends with the reason.
  const many = factSets([{ kind: "skills" }]);
  assert.throws(() => {
    for (let n = 0; n < 80; n++) many.apply(row("skills", `big-${n}`, n + 1, { body_head: "x".repeat(1024 * 1024) }));
  }, { code: "report_pressure" });
});
