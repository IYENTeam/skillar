import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { all, loadViews, mount, waitFor } from "../../site/test/helpers/t10-dom.mjs";

const views = await loadViews(`
  export { api, configureApi, ApiError, markPartial } from "./local/dashboard/api.ts";
  export { createCloudApi } from "./local/dashboard/cloud.ts";
  export { TraceView } from "./local/dashboard/views/trace.tsx";
  export { SessionsView } from "./local/dashboard/views/sessions.tsx";
  export { DashboardView } from "./local/dashboard/views/dashboard.tsx";
  export { AutomatedToggle } from "./local/dashboard/main.tsx";
  export { retentionCopy, reportPressureCopy } from "./shared/report-retention.ts";
`);
const { retentionCopy } = views;
const props = { route: { view: "trace", sessionId: "s", filter: {} }, live: { state: "paused", seq: 0 }, navigate() {}, embedded: true };
const prompt = { ts: Date.UTC(2026, 11, 20), kind: "prompt", summary: "request", detail: { kind: "prompt", text: "kept prompt" } };
const report = { unattributedLoads: { count: 0, uris: [] }, finding: { turns: [] }, usage: { spans: [] }, tree: { turns: [], unassignedEvents: [] } };
const expired = async () => { throw new views.ApiError(0, "report_expired", retentionCopy.all); };
const retry = container => all(container, node => node.localName === "button" && node.textContent.includes("다시 시도"));

function cloud(coverage, state = "complete") {
  const inputRevision = { sequence: 1, journalThrough: 1, runtimeSequence: 1 };
  const bytes = Buffer.from(JSON.stringify({ generatedAt: 1, inputRevision, analysisVersion: 1, coverage,
    sourceCapturedAt: 1, sourceReceivedAt: 1, pending: false, payload: [prompt] }));
  const hash = createHash("sha256").update(bytes).digest("hex"), requestIds = [];
  const api = views.createCloudApi({ deviceId: "d", sourceDomain: "x" }, { onUnauthorized() {}, fetch: async (path, init) => {
    const body = JSON.parse(init.body);
    if (path.endsWith("/result")) return Response.json({ index: 0, bytes: bytes.length, hash, body: bytes.toString("base64") });
    requestIds.push(body.requestId);
    return Response.json({ schemaVersion: 1, jobId: body.requestId, state, generatedAt: 1, sourceCapturedAt: 1, sourceReceivedAt: 1,
      inputRevision, analysisVersion: 1, stale: false, pending: false, error: state === "failed" ? "report_expired" : null,
      result: state === "failed" ? null : { parts: 1, bytes: bytes.length, hash } });
  } });
  return { api, requestIds };
}

test("a session with left out records is shown with the notice", async t => {
  const { api } = cloud({ complete: false, fromMs: 0, toMs: 1, expired: true });
  views.configureApi({ ...views.api, trace: api.trace, sessions: async () => [], skillReport: async () => report });
  const { dom, container } = await mount(t, views.TraceView, props);
  await waitFor(dom, () => container.textContent.includes("kept prompt"), "kept event");
  assert.equal(container.textContent.split(retentionCopy.partial).length, 2);
  assert.equal(container.textContent.includes("skillar 검색 기록이 없습니다"), false);
  assert.equal(all(container, node => node.getAttribute("data-fact") === "started")[0].textContent.includes("미측정"), true);
});

test("a complete session shows no retention notice", async t => {
  const { api } = cloud({ complete: true, fromMs: 0, toMs: 1 });
  views.configureApi({ ...views.api, trace: api.trace, sessions: async () => [], skillReport: async () => report });
  const { dom, container } = await mount(t, views.TraceView, props);
  await waitFor(dom, () => container.textContent.includes("kept prompt"), "kept event");
  assert.equal(container.textContent.includes(retentionCopy.partial), false);
  assert.equal(container.textContent.includes("skillar 검색 기록이 없습니다"), true);
});

test("a fully expired session says so without a retry button and asks again with a new request", async t => {
  const { api, requestIds } = cloud({}, "failed");
  views.configureApi({ ...views.api, trace: api.trace, sessions: async () => [], skillReport: expired });
  const { dom, container } = await mount(t, views.TraceView, props);
  await waitFor(dom, () => container.textContent.includes(retentionCopy.all), "expired message");
  assert.equal(retry(container).length, 0);
  await assert.rejects(api.trace("s"), { code: "report_expired" });
  assert.equal(new Set(requestIds).size, 2);
});

test("other failures keep the retry button", async t => {
  views.configureApi({ ...views.api, trace: async () => { throw new views.ApiError(0, "source_gap", "x"); },
    sessions: async () => [], skillReport: async () => report });
  const { dom, container } = await mount(t, views.TraceView, props);
  await waitFor(dom, () => retry(container).length === 1, "retry button");
  assert.equal(container.textContent.includes(retentionCopy.all), false);
});

test("lists and totals carry the same notices", async t => {
  const row = { id: "s", runtime: "codex", startedAt: prompt.ts, state: "not_used", attribution: "session_id", loaded: [], exposed: [] };
  for (const [View, view] of [[views.SessionsView, "sessions"], [views.DashboardView, "dashboard"]]) {
    const route = { view, filter: {} };
    views.configureApi({ ...views.api, sessions: async () => views.markPartial([row]), trace: async () => [prompt],
      skills: async () => [], stats: async () => ({ lastEventTs: 1 }), flows: async () => ({ flows: [] }) });
    const partial = await mount(t, View, { ...props, route });
    await waitFor(partial.dom, () => partial.container.textContent.includes(retentionCopy.partial), `${view} notice`);
    views.configureApi({ ...views.api, sessions: expired, stats: expired, skills: expired });
    const none = await mount(t, View, { ...props, route });
    await waitFor(none.dom, () => none.container.textContent.includes(retentionCopy.all), `${view} expired`);
    assert.equal(retry(none.container).length, 0);
  }
});

const row = (id, startedAt = prompt.ts) => ({ id, runtime: "codex", startedAt, state: "not_used", attribution: "session_id", loaded: [], exposed: [] });
const flowList = ids => ({ flows: [{ id: "ws:a", label: "team", workspaceId: "a", counts: { sessions: ids.length }, sessionIds: ids }] });
const sessionsProps = extra => ({ ...props, route: { view: "sessions", filter: {}, ...extra } });

test("a workspace list with left out records marks the sessions", async t => {
  views.configureApi({ ...views.api, sessions: async () => [row("s1")], stats: async () => ({ lastEventTs: 1 }),
    flows: async () => views.markPartial(flowList(["s1"])) });
  const { dom, container } = await mount(t, views.SessionsView, sessionsProps());
  await waitFor(dom, () => container.textContent.includes(retentionCopy.partial), "notice");
});

test("a chosen workspace that is not found never shows every session", async t => {
  for (const flows of [async () => flowList(["s1"]), async () => { throw new Error("flows"); }]) {
    views.configureApi({ ...views.api, sessions: async () => [row("s1"), row("s2")], stats: async () => ({ lastEventTs: 1 }), flows });
    const seen = [];
    const { dom, container } = await mount(t, views.SessionsView, { ...sessionsProps({ workspace: "ws:gone" }), onRows: rows => seen.push(rows.length) });
    await waitFor(dom, () => container.textContent.includes("선택한 작업 공간을 찾을 수 없습니다"), "missing workspace");
    assert.deepEqual([...new Set(seen)], [0]);
    const picker = await mount(t, views.SessionsView, { ...sessionsProps({ workspace: "ws:gone" }), detail: true });
    await waitFor(picker.dom, () => picker.container.textContent.includes("선택한 작업 공간을 찾을 수 없습니다"), "picker message");
    assert.equal(picker.container.textContent.includes("조건에 맞는 세션이 없습니다"), false);
  }
  let rows = [];
  views.configureApi({ ...views.api, flows: async () => flowList(["s1"]) });
  const { dom, show } = await mount(t, views.SessionsView, { ...sessionsProps(), onRows: next => { rows = next; } });
  await waitFor(dom, () => rows.length === 2, "every session");
  await show({ ...sessionsProps({ workspace: "ws:a" }), onRows: next => { rows = next; } });
  await waitFor(dom, () => rows.length === 1, "chosen workspace");
  assert.equal(rows[0].id, "s1");
});

test("the session picker says its list is not complete", async t => {
  views.configureApi({ ...views.api, sessions: async () => views.markPartial([row("s1")]), stats: async () => ({}), flows: async () => flowList([]) });
  const { dom, container } = await mount(t, views.SessionsView, { ...sessionsProps(), detail: true });
  await waitFor(dom, () => container.textContent.includes(retentionCopy.partial), "picker notice");
});

test("the hidden automated count says when it comes from kept records only", async t => {
  views.configureApi({ ...views.api, stats: async () => views.markPartial({ automatedSessions: 3 }) });
  const { dom, container } = await mount(t, views.AutomatedToggle, sessionsProps());
  await waitFor(dom, () => container.textContent.includes("자동 실행 세션 3개 숨김"), "toggle");
  assert.equal(container.textContent.includes(retentionCopy.partial), true);
});

test("a source with too many records says so and offers no retry", async t => {
  const tooLarge = async () => { throw new views.ApiError(0, "report_pressure", views.reportPressureCopy); };
  views.configureApi({ ...views.api, trace: tooLarge, sessions: tooLarge, stats: tooLarge, skillReport: tooLarge, skills: tooLarge });
  for (const [View, next] of [[views.TraceView, props], [views.SessionsView, sessionsProps()], [views.SessionsView, { ...sessionsProps(), detail: true }],
    [views.DashboardView, { ...props, route: { view: "dashboard", filter: {} } }]]) {
    const { dom, container } = await mount(t, View, next);
    await waitFor(dom, () => container.textContent.includes(views.reportPressureCopy), "reason");
    assert.equal(retry(container).length, 0);
    assert.equal(container.textContent.includes("다시 불러올 수 있습니다"), false);
  }
});

test("a session keeps its trace when only the full session list has too many records", async t => {
  const tooLarge = async () => { throw new views.ApiError(0, "report_pressure", views.reportPressureCopy); };
  views.configureApi({ ...views.api, trace: async () => [prompt], sessions: tooLarge, skillReport: async () => report });
  for (const presentation of ["page", "peek"]) {
    const { dom, container } = await mount(t, views.TraceView, { ...props, presentation });
    await waitFor(dom, () => container.textContent.includes(presentation === "page" ? "kept prompt" : prompt.summary), "trace");
    assert.equal(container.textContent.includes(views.reportPressureCopy), false);
  }
  // Without the list an empty trace does not prove that the session is unknown.
  views.configureApi({ ...views.api, trace: async () => [] });
  const empty = await mount(t, views.TraceView, props);
  await waitFor(empty.dom, () => empty.container.textContent.includes(views.reportPressureCopy), "reason");
  assert.equal(empty.container.textContent.includes("이 세션을 찾을 수 없습니다"), false);
});

test("a later failure of the list keeps what the page knew about the session", async t => {
  const known = { ...row("s"), runtime: "claude-code" };
  views.configureApi({ ...views.api, trace: async () => [prompt], sessions: async () => [known], skillReport: async () => report });
  const { dom, container, show } = await mount(t, views.TraceView, props);
  const runtime = () => all(container, node => node.getAttribute("data-fact") === "runtime")[0]?.textContent;
  await waitFor(dom, () => runtime() !== undefined, "summary");
  const before = runtime();
  assert.equal(before.includes("미측정"), false);
  let lists = 0;
  views.configureApi({ ...views.api, trace: async () => [prompt, { ...prompt, ts: prompt.ts + 1, detail: { kind: "prompt", text: "newer prompt" } }],
    sessions: async () => { lists++; throw new views.ApiError(0, "report_pressure", views.reportPressureCopy); } });
  await show({ ...props, live: { state: "live", seq: 1 } });
  await waitFor(dom, () => container.textContent.includes("newer prompt"), "refreshed trace");
  assert.deepEqual([lists, runtime()], [1, before]);
});

test("a source whose originals were all deleted says so on the skill and session screens, without a retry", async t => {
  const removed = async () => { throw new views.ApiError(410, "report_removed", "report_removed"); };
  views.configureApi({ ...views.api, skillScreen: removed, sessions: removed, stats: removed });
  for (const [view, route] of [[views.DashboardView, "dashboard"], [views.SessionsView, "sessions"]]) {
    const { dom, container } = await mount(t, view, { ...props, route: { view: route, filter: {} }, embedded: false });
    await waitFor(dom, () => container.textContent.includes(retentionCopy.removed), `${route} message`);
    assert.equal(retry(container).length, 0);
    assert.equal(container.textContent.includes("집계 중"), false);
    assert.equal(container.textContent.includes(retentionCopy.all), false);
  }
});

for (const [code, copy] of [["report_removed", retentionCopy.removed], ["report_expired", retentionCopy.all]]) {
  test(`the skill screen reads ${code} from the 410 answer of the request itself`, async t => {
    const api = views.createCloudApi({ deviceId: "d", sourceDomain: "x" }, { onUnauthorized() {},
      fetch: async () => Response.json({ error: code }, { status: 410 }) });
    views.configureApi({ ...views.api, skillScreen: api.skillScreen });
    const { dom, container } = await mount(t, views.DashboardView, { ...props, route: { view: "dashboard", filter: {} }, embedded: false });
    await waitFor(dom, () => container.textContent.includes(copy), code);
    assert.equal(retry(container).length, 0);
  });
}
