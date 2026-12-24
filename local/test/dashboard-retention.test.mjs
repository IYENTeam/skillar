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
  export { retentionCopy } from "./shared/report-retention.ts";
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
