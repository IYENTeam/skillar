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
const profile = (deviceId, availability = "ready") => ({ deviceId, sourceDomain: "domain/a", sourceSequence: 1, journalThrough: 1,
  runtimeSequence: 1, capturedAtMs: 1, receivedAtMs: 1, availability });
const cursor = seq => `${"a".repeat(64)}.1.${seq}`;
/** What one opened report asks for. */
const REPORT_KINDS = ["session-report", "sessions", "trace"];
/** Updates are drawn when the wait ends, so a chain of them needs several short waits. */
const settle = (ms = 60) => act(async () => { await new Promise(resolve => setTimeout(resolve, ms)); });
const go = hash => act(async () => { location.hash = hash; await new Promise(resolve => setTimeout(resolve, 60)); });
const link = (container, text) => byTag(container, "a").find(node => node.textContent.trim() === text);

/** Device `first` comes first and has only expired records; `holders` have the session "s1". */
async function open(t, hash, { profiles = [profile("first"), profile("second")], holders = ["second"], events, lateHead = false, pending = false } = {}) {
  const asked = [], kinds = [], looked = [], parts = new Map(), sockets = [];
  const head = Promise.withResolvers();
  const gate = Promise.withResolvers();
  if (!pending) gate.resolve();
  if (!lateHead) head.resolve();
  const socket = globalThis.WebSocket;
  globalThis.WebSocket = class {
    constructor(url) {
      sockets.push(this);
      const connectionId = new URL(url).searchParams.get("connectionId");
      setTimeout(() => this.onmessage?.({ data: JSON.stringify({ type: "ready", connectionId, cursor: cursor(4), expiresAtMs: Date.now() + 300_000 }) }));
    }
    close() {}
  };
  t.after(() => { globalThis.WebSocket = socket; });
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
      case "/api/changes": await head.promise; return Response.json({ state: "ok", head: 4, cursor: cursor(4), changes: [], hasMore: false });
      case "/api/dashboard/reports/result": return Response.json(parts.get(body.jobId));
      case "/api/dashboard/query": {
        asked.push(deviceId);
        kinds.push(body.query.kind);
        await gate.promise;
        const status = { schemaVersion: 1, jobId: body.requestId, generatedAt: 1, sourceCapturedAt: 1, sourceReceivedAt: 1,
          inputRevision, analysisVersion: 1, stale: false, pending: false };
        if (!holders.includes(deviceId)) return Response.json({ ...status, state: "failed", error: "report_expired", result: null });
        if (!["trace", "sessions"].includes(body.query.kind)) return Response.json({ ...status, state: "failed", error: "report_pressure", result: null });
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
  return { dom, container, asked, kinds, looked, head, gate,
    change: seq => act(() => sockets.at(-1).onmessage({ data: JSON.stringify({ generation: 1, seq, invalidationKind: "activity" }) })), report, text: () => container.textContent,
    never: () => assert.equal(container.textContent.includes(retentionCopy.all), false) };
}

test("the report button puts its device in the address, and the address alone opens that device", async t => {
  const f = await open(t, "#/sessions?src=second%3Adomain_a&peek=second%3Adomain_a%2Fs1");
  await waitFor(f.dom, () => link(f.container, "세션 보고서 열기"), "report button");
  const href = link(f.container, "세션 보고서 열기").getAttribute("href");
  assert.equal(href, "#/sessions/s1?source=second%3Adomain_a");
  assert.equal(loginReturnPathSchema.safeParse(`/sessions/${href}`).success, true);
  // A new tab and a reload start from the address only.
  const g = await open(t, href);
  await waitFor(g.dom, g.report, "report");
  await settle(400);
  assert.deepEqual([g.kinds.sort(), [...new Set(g.asked)], g.looked], [REPORT_KINDS, ["second"], []]);
  g.never();
  // The way back does not filter the list by the device of the report.
  assert.equal(link(g.container, "← 세션으로 돌아가기").getAttribute("href"), "#/sessions");
});

test("an old address finds the one device that has the session and keeps it in the address", async t => {
  const f = await open(t, "#/sessions/s1");
  await waitFor(f.dom, f.report, "report");
  await settle(400);
  assert.deepEqual([f.kinds.sort(), [...new Set(f.asked)], location.hash], [REPORT_KINDS, ["second"], "#/sessions/s1?source=second%3Adomain_a"]);
  f.never();
});

for (const [name, hash, options, copy] of [
  ["no device has the session", "#/sessions/s1", { holders: [] }, "어느 기기의 보고서인지 알 수 없습니다"],
  ["two devices have the session", "#/sessions/s1", { holders: ["first", "second"] }, "어느 기기의 보고서인지 알 수 없습니다"],
  ["the address names an unknown device", "#/sessions/s1?source=gone%3Adomain_a", {}, "어느 기기의 보고서인지 알 수 없습니다"],
  ["the address names a revoked device", "#/sessions/s1?source=old%3Adomain_a",
    { profiles: [profile("first"), profile("old", "revoked")] }, "이 기기의 보고서를 볼 수 없습니다"],
  ["the only device is revoked", "#/sessions/s1?source=old%3Adomain_a", { profiles: [profile("old", "revoked")] }, "이 기기의 보고서를 볼 수 없습니다"],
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

test("the only device of the account opens an old address, also when its index does not have the session", async t => {
  const f = await open(t, "#/sessions/s1", { profiles: [profile("second")],
    events: () => Response.json({ schemaVersion: 1, nextCursor: null, rowsRead: 0, events: [] }) });
  await waitFor(f.dom, f.report, "report");
  assert.deepEqual([[...new Set(f.asked)], f.looked], [["second"], []]);
});

for (const availability of ["revoked", "local-only"]) {
  const profiles = [profile("other", availability), profile("second")];
  test(`one viewable device beside a ${availability} one opens an old address when its index has the session`, async t => {
    const f = await open(t, "#/sessions/s1", { profiles });
    await waitFor(f.dom, f.report, "report");
    assert.deepEqual([[...new Set(f.asked)], f.looked, location.hash], [["second"], ["second"], "#/sessions/s1?source=second%3Adomain_a"]);
  });
  test(`one viewable device beside a ${availability} one does not stand in for it`, async t => {
    const f = await open(t, "#/sessions/s1", { profiles, holders: [] });
    await waitFor(f.dom, () => f.text().includes("어느 기기의 보고서인지 알 수 없습니다") || f.asked.length > 0, "notice or report");
    await settle();
    assert.deepEqual([f.asked, f.looked], [[], ["second"]]);
    f.never();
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

test("a click on the report button asks its three questions, all of the device of the session", async t => {
  const f = await open(t, "#/sessions?peek=second%3Adomain_a%2Fs1");
  await waitFor(f.dom, () => link(f.container, "세션 보고서 열기"), "report button");
  await settle();
  assert.deepEqual(f.asked, []);
  await act(() => link(f.container, "세션 보고서 열기").click());
  await waitFor(f.dom, f.report, "report");
  await settle(400);
  assert.deepEqual([f.kinds.sort(), [...new Set(f.asked)]], [REPORT_KINDS, ["second"]]);
});

test("a live connection that comes up after the report does not ask again", async t => {
  const f = await open(t, "#/sessions/s1?source=second%3Adomain_a", { lateHead: true });
  await waitFor(f.dom, f.report, "report");
  await settle();
  await act(() => f.head.resolve());
  await settle(400);
  assert.deepEqual(f.kinds.sort(), REPORT_KINDS);
});

test("a new record during a pending report keeps the device", async t => {
  const f = await open(t, "#/sessions/s1?source=second%3Adomain_a", { pending: true });
  await settle(200);
  await f.change(5);
  await settle(200);
  assert.deepEqual([...f.kinds].sort(), REPORT_KINDS);
  await act(() => f.gate.resolve());
  await waitFor(f.dom, f.report, "report");
  // The list beside the report waits a moment before it asks again.
  for (let n = 0; n < 8; n++) await settle(100);
  assert.deepEqual([...new Set(f.kinds.slice(REPORT_KINDS.length))].sort(), REPORT_KINDS);
  assert.deepEqual([[...new Set(f.asked)], location.hash, f.looked], [["second"], "#/sessions/s1?source=second%3Adomain_a", []]);
  assert.ok(f.report());
  f.never();
});

test("moving between the reports of two devices never asks the wrong one, and the list keeps every device", async t => {
  const f = await open(t, "#/sessions/s1?source=second%3Adomain_a", { holders: ["first", "second"] });
  await waitFor(f.dom, f.report, "second report");
  f.asked.length = 0;
  await go("#/sessions/s1?source=first%3Adomain_a");
  await waitFor(f.dom, f.report, "first report");
  assert.deepEqual([...new Set(f.asked)], ["first"]);
  f.asked.length = 0;
  await act(async () => { history.back(); await new Promise(resolve => setTimeout(resolve, 100)); });
  await waitFor(f.dom, f.report, "second report again");
  assert.deepEqual([...new Set(f.asked)], ["second"]);
  await go("#/sessions");
  await waitFor(f.dom, () => all(f.container, node => node.hasAttribute("data-hosted-session")).length === 2, "list of both devices");
});

test("the records address opens its device, keeps it on the way to a report and refuses an unknown one", async t => {
  const f = await open(t, "#/dashboard?src=second%3Adomain_a");
  await waitFor(f.dom, () => f.text().includes("출처: 기기"), "records page");
  await settle(400);
  assert.deepEqual([...new Set(f.asked)], ["second"]);
  assert.equal(all(f.container, node => node.getAttribute("role") === "tab")[0].getAttribute("href"), "#/sessions?src=second%3Adomain_a");
  const g = await open(t, "#/sessions/s1?source=second%3Adomain_a");
  await waitFor(g.dom, g.report, "report");
  assert.equal(link(g.container, "스킬 읽기 표와 요청문 목록 보기").getAttribute("href"), "#/dashboard?src=second%3Adomain_a");
  const h = await open(t, "#/dashboard?src=gone%3Adomain_a");
  await waitFor(h.dom, () => h.text().includes("어느 기기의 보고서인지 알 수 없습니다"), "notice");
  assert.deepEqual(h.asked, []);
});

test("the session list address of a device shows only that device, also for old sessions", async t => {
  const f = await open(t, "#/sessions?period=all&src=second%3Adomain_a", { holders: ["first", "second"] });
  await waitFor(f.dom, () => all(f.container, node => node.getAttribute("data-hosted-session") !== null)[0], "session");
  // The session is from 1970, so only the whole period shows it.
  assert.deepEqual(all(f.container, node => node.getAttribute("data-hosted-session") !== null).map(node => node.getAttribute("data-hosted-session")), ["second:domain_a/s1"]);
  const select = all(f.container, node => node.localName === "select" && node.getAttribute("aria-label") === "출처")[0];
  assert.equal(select.value, "second:domain_a");
});

test("the records address keeps the session preview with its device", async t => {
  globalThis.CSS ??= { escape: value => value };
  const f = await open(t, "#/dashboard?src=second%3Adomain_a&peek=second%3Adomain_a%2Fs1", { holders: ["first", "second"] });
  await waitFor(f.dom, () => all(f.container, node => node.getAttribute("data-pe-screen") === "sessions-peek")[0], "preview");
  assert.ok(all(f.container, node => node.getAttribute("aria-label") === "다음 세션")[0]);
  assert.match(link(f.container, "전체 화면").getAttribute("href"), /source=second%3Adomain_a/);
});
