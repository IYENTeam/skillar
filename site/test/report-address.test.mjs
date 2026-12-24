import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { retentionCopy } from "../../shared/dist/report-retention.js";
import { act, all, byTag, buttonNamed, h, loadViews, mount, waitFor } from "./helpers/t10-dom.mjs";
import { loginReturnPathSchema } from "../lib/return-path.ts";
import { routes } from "../src/dashboard/api.ts";

const { Dashboard } = await loadViews('export { Dashboard } from "./site/src/dashboard/app.tsx";');
globalThis.ResizeObserver ??= class { observe() {} disconnect() {} };
globalThis.innerWidth ??= 1448;
globalThis.innerHeight ??= 900;
// The local views use the window's own listener functions.
for (const name of ["addEventListener", "removeEventListener"]) globalThis[name] = (...args) => window[name](...args);
const user = { sub: "fixture", email: "fixture@example.test", name: "fixture", picture: "", createdAt: 1, lastLogin: 1 };
const inputRevision = { sequence: 1, journalThrough: 1, runtimeSequence: 1 };
const profile = (deviceId, availability = "ready") => ({ deviceId, sourceDomain: "mcp", sourceSequence: 1, journalThrough: 1,
  runtimeSequence: 1, capturedAtMs: 1, receivedAtMs: 1, availability });
const settle = (ms = 60) => act(async () => { await new Promise(resolve => setTimeout(resolve, ms)); });
const go = hash => act(async () => { location.hash = hash; await new Promise(resolve => setTimeout(resolve, 60)); });
const link = (container, text) => byTag(container, "a").find(node => node.textContent.trim() === text);

/** Device `first` comes first and has only expired records; `holders` have the session "s1". */
async function open(t, hash, { profiles = [profile("first"), profile("second")], holders = ["second"], events } = {}) {
  const asked = [], looked = [], parts = new Map();
  let placed = false;
  // mount() makes a new window, so the address is set right before the first render.
  function Page(props) {
    if (!placed) { placed = true; history.replaceState(null, "", `/sessions/${hash}`); }
    return h(Dashboard, props);
  }
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const body = init?.body === undefined ? undefined : JSON.parse(init.body);
    const deviceId = body?.profile?.deviceId;
    switch (String(url)) {
      case routes.session: return Response.json({ user });
      case routes.profiles: return Response.json({ schemaVersion: 1, devices: [], profiles, ingestEnabled: false });
      case routes.devices: return Response.json({ devices: [] });
      case "/api/skills": return Response.json({ skills: [] });
      case "/api/dashboard/sessions": return Response.json({ schemaVersion: 1, sessions: holders.includes(deviceId)
        ? [{ sessionId: "s1", startedMs: null, firstEventMs: 1, lastEventMs: 1, events: 1, reads: 0, searches: 1, runtime: "codex", skills: [] }] : [],
        nextCursor: null, rowsRead: 0 });
      case "/api/dashboard/sessions/events":
        looked.push(deviceId);
        if (events) return events(deviceId);
        return Response.json({ schemaVersion: 1, nextCursor: null, rowsRead: 0,
          events: holders.includes(deviceId) ? [{ entityKey: "e", kind: "tool_call", timestampMs: 1 }] : [] });
      case "/api/dashboard/reports/result": return Response.json(parts.get(body.jobId));
      case "/api/dashboard/query": {
        asked.push(deviceId);
        const status = { schemaVersion: 1, jobId: body.requestId, generatedAt: 1, sourceCapturedAt: 1, sourceReceivedAt: 1,
          inputRevision, analysisVersion: 1, stale: false, pending: false };
        if (!holders.includes(deviceId)) return Response.json({ ...status, state: "failed", error: "report_expired", result: null });
        if (!["trace", "sessions"].includes(body.query.kind)) return Response.json({ ...status, state: "failed", error: "not_in_fixture", result: null });
        const payload = body.query.kind === "trace" ? [{ ts: 1, kind: "prompt", detail: { text: `report of ${deviceId}` } }] : [];
        const bytes = Buffer.from(JSON.stringify({ generatedAt: 1, inputRevision, analysisVersion: 1, coverage: { complete: true },
          sourceCapturedAt: 1, sourceReceivedAt: 1, pending: false, payload }));
        const hash = createHash("sha256").update(bytes).digest("hex");
        parts.set(body.requestId, { index: 0, bytes: bytes.length, hash, body: bytes.toString("base64") });
        return Response.json({ ...status, state: "complete", error: null, result: { parts: 1, bytes: bytes.length, hash } });
      }
      default: return Response.json({ error: "not_found" }, { status: 404 });
    }
  });
  const { dom, container } = await mount(t, Page, { signal: new AbortController().signal, emptyView: "sessions" });
  const report = () => all(container, node => node.getAttribute("data-pe-screen") === "session-detail")[0];
  return { dom, container, asked, looked, report, text: () => container.textContent,
    never: () => assert.equal(container.textContent.includes(retentionCopy.all), false) };
}

test("the report button puts its device in the address, and the address alone opens that device", async t => {
  const f = await open(t, "#/sessions?peek=second%3Amcp%2Fs1");
  await waitFor(f.dom, () => link(f.container, "세션 보고서 열기"), "report button");
  const href = link(f.container, "세션 보고서 열기").getAttribute("href");
  assert.equal(href, "#/sessions/s1?source=second%3Amcp");
  assert.equal(loginReturnPathSchema.safeParse(`/sessions/${href}`).success, true);
  // A new tab and a reload start from the address only.
  const g = await open(t, href);
  await waitFor(g.dom, g.report, "report");
  assert.deepEqual([[...new Set(g.asked)], g.looked], [["second"], []]);
  g.never();
});

test("an old address finds the one device that has the session and keeps it in the address", async t => {
  const f = await open(t, "#/sessions/s1");
  await waitFor(f.dom, f.report, "report");
  assert.deepEqual([[...new Set(f.asked)], location.hash], [["second"], "#/sessions/s1?source=second%3Amcp"]);
  f.never();
});

for (const [name, hash, options, copy] of [
  ["no device has the session", "#/sessions/s1", { holders: [] }, "어느 기기의 보고서인지 알 수 없습니다"],
  ["two devices have the session", "#/sessions/s1", { holders: ["first", "second"] }, "어느 기기의 보고서인지 알 수 없습니다"],
  ["the address names an unknown device", "#/sessions/s1?source=gone%3Amcp", {}, "어느 기기의 보고서인지 알 수 없습니다"],
  ["the address names a revoked device", "#/sessions/s1?source=old%3Amcp",
    { profiles: [profile("first"), profile("old", "revoked")] }, "이 기기의 보고서를 볼 수 없습니다"],
  ["the only device is revoked", "#/sessions/s1?source=old%3Amcp", { profiles: [profile("old", "revoked")] }, "이 기기의 보고서를 볼 수 없습니다"],
]) {
  test(`no report is asked for and no expiry is claimed when ${name}`, async t => {
    const f = await open(t, hash, options);
    await waitFor(f.dom, () => f.text().includes(copy), "notice");
    await settle();
    assert.deepEqual(f.asked, []);
    f.never();
    assert.equal(link(f.container, "세션 목록으로 가기").getAttribute("href"), "#/sessions");
  });
}

test("a failed device check can be tried again", async t => {
  let failing = true;
  const f = await open(t, "#/sessions/s1", { events: deviceId => failing ? Response.json({}, { status: 503 }) :
    Response.json({ schemaVersion: 1, nextCursor: null, rowsRead: 0, events: deviceId === "second" ? [{ entityKey: "e", kind: null, timestampMs: 1 }] : [] }) });
  await waitFor(f.dom, () => f.text().includes("어느 기기의 보고서인지 확인하지 못했습니다"), "failure");
  f.never();
  failing = false;
  await act(() => buttonNamed(f.container, "다시 시도")[0].click());
  await waitFor(f.dom, f.report, "report");
});

test("moving between the reports of two devices never asks the wrong one, and the list keeps every device", async t => {
  const f = await open(t, "#/sessions/s1?source=second%3Amcp", { holders: ["first", "second"] });
  await waitFor(f.dom, f.report, "second report");
  f.asked.length = 0;
  await go("#/sessions/s1?source=first%3Amcp");
  await waitFor(f.dom, f.report, "first report");
  assert.deepEqual([...new Set(f.asked)], ["first"]);
  f.asked.length = 0;
  await act(async () => { history.back(); await new Promise(resolve => setTimeout(resolve, 100)); });
  await waitFor(f.dom, f.report, "second report again");
  assert.deepEqual([...new Set(f.asked)], ["second"]);
  await go("#/sessions");
  await waitFor(f.dom, () => all(f.container, node => node.hasAttribute("data-hosted-session")).length === 2, "list of both devices");
});
