import assert from "node:assert/strict";
import test from "node:test";
import { contentKinds } from "../../shared/dist/activity-schema.js";
import { act, byTag, loadViews, mount, waitFor } from "./helpers/t10-dom.mjs";

const { ActivityOverview, ApiError } = await loadViews('export { ActivityOverview } from "./site/src/dashboard/activity-overview.tsx"; export { ApiError } from "./local/dashboard/api";', { cloud: true });

// Several sources read together arrive as one request; each body is answered as if it came alone.
function batched(answer) {
  const respond = async (path, options) => {
    if (path !== "/api/dashboard/batch") return answer(path, options);
    const batch = JSON.parse(options.body);
    return Response.json({ answers: await Promise.all(batch.bodies.map(async body => {
      const response = await respond(batch.path, { body: JSON.stringify(body) });
      return { status: response.status, body: await response.json().catch(() => null) };
    })) });
  };
  return respond;
}

for (const full of [false, true]) {
  for (const hasCoverage of [false, true]) {
    test(`overview renders ${hasCoverage ? "confirmed zero" : "unavailable counts"} (${full ? "full" : "partial"} consent)`, async t => {
      const deviceId = "device-a", sourceDomain = "source-a";
      const consent = {
        mode: "managed-content", version: 2, grantedAtMs: Date.now(), serverProcessingAcknowledged: true,
        scope: { deviceId, projectIds: [`device:${deviceId}`], rootIds: [] },
        contentKinds: full ? contentKinds : ["query"], ...(full ? {} : { countingKinds: ["search"] }),
      };
      const omitted = !hasCoverage;
      globalThis.__t10Cloud = () => ({
        overview: async () => ({ sessions: 0, searches: 0, reads: 0, searchWithoutRead: 0, trend: [] }),
        sessionIndex: { list: async () => ({ sessions: [] }) }, dispose() {},
      });
      t.after(() => { delete globalThis.__t10Cloud; });
      t.mock.method(globalThis, "fetch", async path => {
        if (path.startsWith("/api/dashboard/profiles?")) return Response.json({
          schemaVersion: 1, ingestEnabled: true,
          devices: [{ deviceId, createdAt: 1, revokedAt: null, consentVersion: 2, consent }],
          profiles: [{ deviceId, sourceDomain, availability: full ? "ready" : "partial", sourceSequence: 1,
            journalThrough: 1, runtimeSequence: null, capturedAtMs: null, receivedAtMs: null }],
        });
        if (path === "/api/dashboard/activity-counts") return Response.json({
          searches: 0, reads: 0, omitted, hasCoverage, sessions: [], moreSessions: false,
        });
        return new Response(null, { status: 403 });
      });
      const { container, dom } = await mount(t, ActivityOverview, {
        signal: new AbortController().signal, onUnauthorized() {},
      });
      const values = () => byTag(container, "dd").map(node => node.textContent);
      const expected = Array(full ? 4 : 2).fill(hasCoverage ? "0" : "\u2014");
      await waitFor(dom, () => JSON.stringify(values()) === JSON.stringify(expected) &&
        !container.textContent.includes("불러오는 중"), "settled activity counters");
      assert.deepEqual(values(), expected);
      assert.equal(container.textContent.includes("확인할 수 없는 기록은 집계에서 빠져 있습니다."), omitted);
    });
  }
}


for (const [pendingHistoricalActivity, searches] of [[true, 0], [true, 3], [undefined, 0]]) {
  test(`overview pending historical activity=${pendingHistoricalActivity} searches=${searches}`, async t => {
    const deviceId = "device-a", sourceDomain = "source-a";
    const consent = {
      mode: "managed-content", version: 2, grantedAtMs: Date.now(), serverProcessingAcknowledged: true,
      scope: { deviceId, projectIds: [`device:${deviceId}`], rootIds: [] },
      contentKinds,
    };
    globalThis.__t10Cloud = () => ({
      overview: async () => ({ sessions: 0, searches, reads: 0, searchWithoutRead: 0, trend: [],
        ...(pendingHistoricalActivity ? { pendingHistoricalActivity } : {}) }),
      sessionIndex: { list: async () => ({ sessions: [] }) }, dispose() {},
    });
    t.after(() => { delete globalThis.__t10Cloud; });
    t.mock.method(globalThis, "fetch", async path => {
      if (path.startsWith("/api/dashboard/profiles?")) return Response.json({
        schemaVersion: 1, ingestEnabled: true,
        devices: [{ deviceId, createdAt: 1, revokedAt: null, consentVersion: 2, consent }],
        profiles: [{ deviceId, sourceDomain, availability: "ready", sourceSequence: 1,
          journalThrough: 1, runtimeSequence: null, capturedAtMs: null, receivedAtMs: null }],
      });
      if (path === "/api/dashboard/activity-counts") return Response.json({
        searches: 0, reads: 0, omitted: false, hasCoverage: true, sessions: [], moreSessions: false,
      });
      return new Response(null, { status: 403 });
    });
    const { container, dom } = await mount(t, ActivityOverview, {
      signal: new AbortController().signal, onUnauthorized() {},
    });
    const values = () => byTag(container, "dd").map(node => node.textContent);
    const pending = pendingHistoricalActivity === true;
    const counts = [pending && searches === 0 ? "집계 중" : String(searches), pending ? "집계 중" : "0"];
    const expected = [pending ? "집계 중" : "0", ...counts, pending ? "집계 중" : "0"];
    await waitFor(dom, () => JSON.stringify(values()) === JSON.stringify(expected) &&
      !container.textContent.includes("불러오는 중"), "settled activity counters");
    assert.deepEqual(values(), expected);
    assert.equal(container.textContent.includes("이전 활동을 집계하는 중"), pending);
  });
}

test("open overview recovers from a first-load 503, then follows zero through pending, another 503, and completion", async t => {
  const { ActivityOverview } = await loadViews('export { ActivityOverview } from "./site/src/dashboard/activity-overview.tsx";');
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const deviceId = "device-a", sourceDomain = "source-a";
  let overviewRequests = 0;
  t.mock.method(globalThis, "fetch", async path => {
    if (path.startsWith("/api/dashboard/profiles?")) return Response.json({
      schemaVersion: 1, ingestEnabled: true,
      devices: [{ deviceId, createdAt: 1, revokedAt: null, consentVersion: 2, consent: {
        mode: "managed-content", version: 2, grantedAtMs: Date.now(), serverProcessingAcknowledged: true,
        scope: { deviceId, projectIds: [`device:${deviceId}`], rootIds: [] }, contentKinds,
      } }],
      profiles: [{ deviceId, sourceDomain, availability: "ready", sourceSequence: 1,
        journalThrough: 1, runtimeSequence: null, capturedAtMs: null, receivedAtMs: null }],
    });
    if (path === "/api/dashboard/activity-counts") return Response.json({
      searches: 0, reads: 0, omitted: false, hasCoverage: true, sessions: [], moreSessions: false,
    });
    if (path === "/api/dashboard/sessions") return Response.json({
      schemaVersion: 1, sessions: [], nextCursor: null, rowsRead: 0,
    });
    if (path === "/api/dashboard/overview") {
      overviewRequests++;
      if (overviewRequests === 1 || overviewRequests === 4) return new Response(null, { status: 503 });
      const pending = overviewRequests === 3;
      const complete = overviewRequests === 5;
      return Response.json({ schemaVersion: 1, sessions: complete ? 1 : 0, searches: complete ? 3 : 0,
        reads: 0, searchWithoutRead: 0, trend: [], ...(pending ? { pendingHistoricalActivity: true } : {}) });
    }
    return new Response(null, { status: 403 });
  });
  const { container } = await mount(t, ActivityOverview, {
    signal: new AbortController().signal, onUnauthorized() { assert.fail("unexpected unauthorized callback"); },
  });
  const values = () => byTag(container, "dd").map(node => node.textContent);
  const poll = ms => act(async () => { t.mock.timers.tick(ms); });
  assert.equal(overviewRequests, 1);
  assert.deepEqual(values(), Array(4).fill("—"));
  assert.match(container.textContent, /활동 지표를 불러오지 못했습니다/);

  await poll(30_000);
  assert.equal(overviewRequests, 2);
  assert.deepEqual(values(), Array(4).fill("0"));

  await poll(60_000);
  assert.equal(overviewRequests, 3);
  assert.deepEqual(values(), Array(4).fill("집계 중"));

  await poll(30_000);
  assert.equal(overviewRequests, 4);
  assert.deepEqual(values(), Array(4).fill("집계 중"));
  assert.doesNotMatch(container.textContent, /다시 시도/);

  await poll(30_000);
  assert.equal(overviewRequests, 5);
  assert.deepEqual(values(), ["1", "3", "0", "0"]);
  assert.doesNotMatch(container.textContent, /이전 활동을 집계하는 중/);
});

test("overview dates its zero and reports history that finishes entirely between polls", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.UTC(2026, 11, 23, 5, 0) });
  const deviceId = "device-a", sourceDomain = "source-a";
  let complete = false, requests = 0;
  globalThis.__t10Cloud = () => ({
    overview: async () => {
      requests++;
      return { sessions: complete ? 1 : 0, searches: complete ? 3 : 0, reads: 0,
        searchWithoutRead: 0, trend: [], ...(complete ? { historicalRevision: 12 } : {}) };
    },
    sessionIndex: { list: async () => ({ sessions: [] }) }, dispose() {},
  });
  t.after(() => { delete globalThis.__t10Cloud; });
  t.mock.method(globalThis, "fetch", async path => {
    if (path.startsWith("/api/dashboard/profiles?")) return Response.json({
      schemaVersion: 1, ingestEnabled: true,
      devices: [{ deviceId, createdAt: 1, revokedAt: null, consentVersion: 2, consent: {
        mode: "managed-content", version: 2, grantedAtMs: Date.now(), serverProcessingAcknowledged: true,
        scope: { deviceId, projectIds: [`device:${deviceId}`], rootIds: [] }, contentKinds,
      } }],
      profiles: [{ deviceId, sourceDomain, availability: "ready", sourceSequence: 1,
        journalThrough: 1, runtimeSequence: null, capturedAtMs: null, receivedAtMs: null }],
    });
    if (path === "/api/dashboard/activity-counts") return Response.json({
      searches: 0, reads: 0, omitted: false, hasCoverage: true, sessions: [], moreSessions: false,
    });
    return new Response(null, { status: 403 });
  });
  const { container } = await mount(t, ActivityOverview, {
    signal: new AbortController().signal, onUnauthorized() {},
  });
  const values = () => byTag(container, "dd").map(node => node.textContent);
  assert.deepEqual(values(), Array(4).fill("0"));
  assert.match(container.textContent, /KST 조회 기준이에요/);
  assert.doesNotMatch(container.textContent, /집계가 반영됐어요/);
  await act(async () => { t.mock.timers.tick(20_000); });
  complete = true;
  await act(async () => { t.mock.timers.tick(39_999); });
  assert.equal(requests, 1);
  assert.match(container.textContent, /이후 수신한 기록은 다음 조회에 반영돼요/);
  await act(async () => { t.mock.timers.tick(1); });
  assert.equal(requests, 2);
  assert.deepEqual(values(), ["1", "3", "0", "0"]);
  assert.match(container.textContent, /이전 활동 집계가 반영됐어요/);
  assert.doesNotMatch(container.textContent, /이전 활동을 집계하는 중/);
});

test("overview leaves an actual chart gap and distinguishes missing, zero, and measured dates in the same table", async t => {
  const deviceId = "device-a", sourceDomain = "source-a";
  globalThis.__t10Cloud = () => ({
    overview: async () => ({ sessions: 1, searches: 2, reads: 1, searchWithoutRead: 0,
      trend: [{ day: 4, searches: 2, reads: 1 }] }),
    sessionIndex: { list: async () => ({ sessions: [] }) }, dispose() {},
  });
  t.after(() => { delete globalThis.__t10Cloud; });
  let countsRequest;
  t.mock.method(globalThis, "fetch", async (path, options) => {
    if (path.startsWith("/api/dashboard/profiles?")) return Response.json({
      schemaVersion: 1, ingestEnabled: true,
      devices: [{ deviceId, createdAt: 1, revokedAt: null, consentVersion: 2, consent: {
        mode: "managed-content", version: 2, grantedAtMs: Date.now(), serverProcessingAcknowledged: true,
        scope: { deviceId, projectIds: [`device:${deviceId}`], rootIds: [] }, contentKinds,
      } }],
      profiles: [{ deviceId, sourceDomain, availability: "ready", sourceSequence: 1,
        journalThrough: 1, runtimeSequence: null, capturedAtMs: null, receivedAtMs: null }],
    });
    if (path === "/api/dashboard/activity-counts") {
      countsRequest = JSON.parse(options.body);
      return Response.json({ searches: 0, reads: 0, omitted: true, hasCoverage: true, incompleteDays: [2, 3],
        sessions: [], moreSessions: false });
    }
    return new Response(null, { status: 403 });
  });
  const { container, dom } = await mount(t, ActivityOverview, {
    signal: new AbortController().signal, onUnauthorized() {},
  });
  await waitFor(dom, () => byTag(container, "tbody").length > 0, "daily activity table");
  assert.equal(countsRequest.includeDailyCoverage, true);
  const rows = byTag(byTag(container, "tbody")[0], "tr");
  assert.deepEqual(rows.map(row => byTag(row, "td").map(cell => cell.textContent)),
    [["0", "0"], ["0", "0"], ["—", "—"], ["—", "—"], ["2", "1"], ["0", "0"], ["0", "0"]]);
  const paths = byTag(container, "path").filter(node => node.getAttribute("class") === "trend-line trend-searches");
  assert.equal(paths.length, 2);
  assert.match(paths[0].getAttribute("d"), /^M [\d.]+ 100 C /);
  assert.match(paths[1].getAttribute("d"), /^M [\d.]+ 4 C /);
  assert.match(container.textContent, /그래프의 빈 구간과 표의 —/);
});


test("overview shows an exclusion without fetching any revoked source contents", async t => {
  const deviceId = "device-a", sourceDomain = "source-a";
  const requests = [];
  t.mock.method(globalThis, "fetch", async path => {
    requests.push(path);
    return Response.json({ schemaVersion: 1, ingestEnabled: true, revokedHistoricalActivity: true,
      devices: [{ deviceId, createdAt: 1, revokedAt: 2, consentVersion: 0, consent: { mode: "local-only" } }],
      profiles: [{ deviceId, sourceDomain, availability: "revoked", sourceSequence: 1,
        journalThrough: 1, runtimeSequence: null, capturedAtMs: null, receivedAtMs: null }],
    });
  });
  const { container, dom } = await mount(t, ActivityOverview, {
    signal: new AbortController().signal, onUnauthorized() {},
  });
  await waitFor(dom, () => container.textContent.includes("집계 제외"), "excluded historical activity");
  assert.equal(byTag(container, "dd").length, 0);
  assert.match(container.textContent, /쓰는 에이전트를 연결해 보세요/);
  assert.doesNotMatch(container.textContent, /집계 중/);
  assert.equal(requests.length, 1);
  assert.match(requests[0], /^\/api\/dashboard\/profiles\?fromMs=\d+&toMs=\d+$/);
});

test("an open overview turns from pending to excluded to a confirmed zero as the devices change, without a reload", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const sourceDomain = "source-a";
  // pending: one device with history. processing: its disconnect was accepted. replaced: gone, and another device has nothing.
  let step = "pending";
  const device = (deviceId, revokedAt = null, disconnect) => ({ deviceId, createdAt: 1, revokedAt, consentVersion: 2, consent: {
    mode: "managed-content", version: 2, grantedAtMs: 1, serverProcessingAcknowledged: true,
    scope: { deviceId, projectIds: [`device:${deviceId}`], rootIds: [] }, contentKinds,
  }, ...(disconnect && { disconnect }) });
  const source = (deviceId, availability) => ({ deviceId, sourceDomain, availability, sourceSequence: 1,
    journalThrough: 1, runtimeSequence: null, capturedAtMs: null, receivedAtMs: null });
  let offline = false, refused = false;
  globalThis.__t10Cloud = () => ({
    overview: async () => {
      if (refused) throw new ApiError(403, "cloud_http_403", "");
      return { sessions: 0, searches: 0, reads: 0, searchWithoutRead: 0, trend: [],
        ...(step === "pending" ? { pendingHistoricalActivity: true } : {}) };
    },
    sessionIndex: { list: async () => ({ sessions: [] }) }, dispose() {},
  });
  t.after(() => { delete globalThis.__t10Cloud; });
  t.mock.method(globalThis, "fetch", async path => {
    if (offline) throw new TypeError("Failed to fetch");
    if (path.startsWith("/api/dashboard/profiles?")) return Response.json({ schemaVersion: 1, ingestEnabled: true,
      ...(step === "pending" ? {} : { revokedHistoricalActivity: true }),
      devices: step === "pending" ? [device("device-a")] : step === "processing" ? [device("device-a", null, "processing")]
        : [device("device-a", 2, "completed"), device("device-b")],
      profiles: step === "replaced" ? [source("device-a", "revoked"), source("device-b", "ready")] : [source("device-a", "ready")] });
    if (path === "/api/dashboard/activity-counts") return Response.json({ searches: 0, reads: 0, omitted: false,
      hasCoverage: true, incompleteDays: [], sessions: [], moreSessions: false });
    if (path === "/api/dashboard/skill-usage") return Response.json({ schemaVersion: 1, coverage: "current", rows: [] });
    if (path === "/api/skills") return Response.json({ revision: 1, skills: [] });
    return new Response(null, { status: 404 });
  });
  const { container } = await mount(t, ActivityOverview, { signal: new AbortController().signal, onUnauthorized() {} });
  const values = () => byTag(container, "dd").map(node => node.textContent);
  const poll = ms => act(async () => { t.mock.timers.tick(ms); });
  assert.deepEqual(values(), Array(4).fill("집계 중"));
  assert.doesNotMatch(container.textContent, /집계 제외|조회 기준/);
  assert.doesNotMatch(container.textContent, /선택 기간에/, "no panel states an absence that is not confirmed yet");

  step = "processing";
  await poll(30_000);
  assert.match(container.textContent, /집계 제외/);
  assert.doesNotMatch(container.textContent, /집계 중/);

  // The device goes away between the device list and its counts: one refused read must not end the updates.
  refused = true;
  await poll(60_000);
  assert.match(container.textContent, /조회할 수 있는 활동 기록이 없습니다/);
  refused = false;
  await poll(60_000);
  assert.match(container.textContent, /집계 제외/);
  assert.deepEqual(values(), Array(4).fill("0"));

  // The overview stays open through a dropped connection: no zero is confirmed meanwhile, and it recovers alone.
  offline = true;
  await poll(60_000);
  assert.deepEqual(values(), Array(4).fill("—"));
  offline = false;
  step = "replaced";
  await poll(30_000);
  assert.deepEqual(values(), Array(4).fill("0"));
  assert.match(container.textContent, /집계 제외/);
  assert.match(container.textContent, /선택 기간에 세션이 없습니다/);
  assert.match(container.textContent, /KST 조회 기준이에요/);
  assert.doesNotMatch(container.textContent, /집계 중|불러오지 못했습니다/);
});

for (const [omitted, skillsPending] of [[false, false], [true, false], [false, true], [true, true]]) {
  test(`popular skills without rows ${omitted ? "do not claim there were no reads" : "say there were no reads"} (omitted=${omitted}, skillsPending=${skillsPending})`, async t => {
    const deviceId = "device-a", sourceDomain = "source-a";
    globalThis.__t10Cloud = () => ({
      overview: async () => ({ sessions: 1, searches: 0, reads: 0, searchWithoutRead: 0, trend: [] }),
      sessionIndex: { list: async () => ({ sessions: [] }) }, dispose() {},
    });
    t.after(() => { delete globalThis.__t10Cloud; });
    t.mock.method(globalThis, "fetch", async path => {
      if (path.startsWith("/api/dashboard/profiles?")) return Response.json({
        schemaVersion: 1, ingestEnabled: true,
        devices: [{ deviceId, createdAt: 1, revokedAt: null, consentVersion: 2, consent: {
          mode: "managed-content", version: 2, grantedAtMs: 1, serverProcessingAcknowledged: true,
          scope: { deviceId, projectIds: [`device:${deviceId}`], rootIds: [] }, contentKinds,
        } }],
        profiles: [{ deviceId, sourceDomain, availability: "ready", sourceSequence: 1,
          journalThrough: 1, runtimeSequence: null, capturedAtMs: null, receivedAtMs: null }],
      });
      if (path === "/api/dashboard/activity-counts") return Response.json({ searches: 0, reads: 0, omitted: false,
        hasCoverage: true, incompleteDays: [], sessions: [], moreSessions: false });
      if (path === "/api/dashboard/skill-usage") return Response.json({ schemaVersion: 1, coverage: "expired", omitted, ...(skillsPending ? { skillsPending } : {}), rows: [] });
      if (path === "/api/skills") return Response.json({ revision: 1, skills: [] });
      return new Response(null, { status: 404 });
    });
    const { container, dom } = await mount(t, ActivityOverview, {
      signal: new AbortController().signal, onUnauthorized() {},
    });
    await waitFor(dom, () => container.textContent.includes("많이 읽힌 스킬"), "popular skills panel");
    const text = container.textContent;
    assert.equal(text.includes("선택 기간에 확인할 수 있는 기록이 없습니다."), omitted);
    assert.equal(text.includes("선택 기간에 스킬 읽기 기록이 없습니다."), !omitted);
    assert.equal(text.includes("확인할 수 없는 기록은 집계에서 빠져 있습니다."), omitted);
    assert.equal(text.includes("스킬 기록을 다시 정리하는 중"), skillsPending);
  });
}

test("the counting panel uses the same omission notice", async t => {
  const { CountingSessions } = await loadViews('export { CountingSessions } from "./site/src/dashboard/counting-activity.tsx";', { cloud: true });
  const deviceId = "device-a", sourceDomain = "source-a";
  t.mock.method(globalThis, "fetch", async () => Response.json({
    searches: 0, reads: 0, omitted: true, hasCoverage: true, sessions: [], moreSessions: false,
  }));
  const { container, dom } = await mount(t, CountingSessions, {
    signal: new AbortController().signal, onUnauthorized() {}, showWhileLoading: true,
    profiles: {
      devices: [{ deviceId, createdAt: 1, revokedAt: null, consentVersion: 2, consent: {
        mode: "managed-content", version: 2, grantedAtMs: 1, serverProcessingAcknowledged: true,
        scope: { deviceId, projectIds: [`device:${deviceId}`], rootIds: [] }, contentKinds: ["query"], countingKinds: ["search"],
      } }],
      profiles: [{ deviceId, sourceDomain, availability: "partial" }],
    },
  });
  await waitFor(dom, () => !container.textContent.includes("불러오는 중"), "settled counting panel");
  assert.ok(container.textContent.includes("확인할 수 없는 기록은 집계에서 빠져 있습니다."));
});

for (const catalog of [true, false]) {
  test(`recent sessions name their skill as the session list does (catalog ${catalog ? "readable" : "unreadable"})`, async t => {
    const deviceId = "device-a", sourceDomain = "source-a";
    const known = "12345678-1234-4123-8123-123456789abc", gone = "87654321-1234-4123-8123-123456789abc";
    const uri = id => `skill://private/${id}/${"a".repeat(64)}/SKILL.md`;
    const session = (n, ...uris) => ({ sessionId: `session-${n}`, lastEventMs: Date.now() - n * 60_000, runtime: "codex",
      skills: uris.map(skillId => ({ skillId, digest: null, firstReadMs: 1, reads: 1 })) });
    globalThis.__t10Cloud = () => ({
      overview: async () => ({ sessions: 3, searches: 0, reads: 2, searchWithoutRead: 0, trend: [] }),
      sessionIndex: { list: async () => ({ sessions: [session(1, uri(known), uri(gone)), session(2, uri(gone)), session(3)] }) }, dispose() {},
    });
    t.after(() => { delete globalThis.__t10Cloud; });
    t.mock.method(globalThis, "fetch", async path => {
      if (path.startsWith("/api/dashboard/profiles?")) return Response.json({
        schemaVersion: 1, ingestEnabled: true,
        devices: [{ deviceId, createdAt: 1, revokedAt: null, consentVersion: 2, consent: {
          mode: "managed-content", version: 2, grantedAtMs: 1, serverProcessingAcknowledged: true,
          scope: { deviceId, projectIds: [`device:${deviceId}`], rootIds: [] }, contentKinds,
        } }],
        profiles: [{ deviceId, sourceDomain, availability: "ready", sourceSequence: 1,
          journalThrough: 1, runtimeSequence: null, capturedAtMs: null, receivedAtMs: null }],
      });
      if (path === "/api/dashboard/activity-counts") return Response.json({ searches: 0, reads: 0, omitted: false,
        hasCoverage: true, incompleteDays: [], sessions: [], moreSessions: false });
      // No usage rows: the name must not depend on the ranking beside it.
      if (path === "/api/dashboard/skill-usage") return Response.json({ schemaVersion: 1, coverage: "current", omitted: false, rows: [] });
      if (path === "/api/skills" && catalog) return Response.json({ revision: 1, skills: [{ skillId: known, name: "릴리스 노트",
        description: "설명", head: { digest: "a".repeat(64), revision: 1 }, updatedAt: 1 }] });
      return new Response(null, { status: 503 });
    });
    const { container, dom } = await mount(t, ActivityOverview, { signal: new AbortController().signal, onUnauthorized() {} });
    const names = () => container.querySelectorAll(".activity-overview__session-skill").map(node => node.textContent);
    await waitFor(dom, () => container.textContent.includes("최근 세션"), "recent sessions panel");
    assert.deepEqual(names(), [catalog ? "릴리스 노트" : "비공개 스킬 12345678", "비공개 스킬 87654321", "—"]);
    assert.doesNotMatch(container.textContent, /session-\d/);
  });
}

test("popular skills add up a history-only device and a live device and keep the omission notice", async t => {
  const sourceDomain = "source-a";
  const ids = ["device-a", "device-b"];
  const skill = n => `skill://private/00000000-0000-4000-8000-00000000000${n}/aaaa/skill.md`;
  globalThis.__t10Cloud = () => ({
    overview: async () => ({ sessions: 0, searches: 0, reads: 0, searchWithoutRead: 0, trend: [] }),
    sessionIndex: { list: async () => ({ sessions: [] }) }, dispose() {},
  });
  t.after(() => { delete globalThis.__t10Cloud; });
  t.mock.method(globalThis, "fetch", batched(async (path, options) => {
    if (path.startsWith("/api/dashboard/profiles?")) return Response.json({
      schemaVersion: 1, ingestEnabled: true,
      devices: ids.map(deviceId => ({ deviceId, createdAt: 1, revokedAt: null, consentVersion: 2, consent: {
        mode: "managed-content", version: 2, grantedAtMs: Date.now(), serverProcessingAcknowledged: true,
        scope: { deviceId, projectIds: [`device:${deviceId}`], rootIds: [] }, contentKinds,
      } })),
      profiles: ids.map(deviceId => ({ deviceId, sourceDomain, availability: "ready", sourceSequence: 1,
        journalThrough: 1, runtimeSequence: null, capturedAtMs: null, receivedAtMs: null })),
    });
    if (path === "/api/dashboard/activity-counts") return Response.json({
      searches: 0, reads: 0, omitted: false, hasCoverage: true, sessions: [], moreSessions: false,
    });
    if (path === "/api/dashboard/skill-usage") {
      const history = JSON.parse(options.body).profile.deviceId === "device-a";
      const rows = (history ? [[1, 2], [2, 3]] : [[1, 4]])
        .map(([n, reads]) => ({ skillUri: skill(n), agent: "codex", reads, exposures: 0 }));
      return Response.json({ schemaVersion: 1, coverage: "current", ...(history ? { omitted: true } : {}), rows });
    }
    if (path === "/api/skills") return Response.json({ revision: 1, skills: [] });
    return new Response(null, { status: 403 });
  }));
  const { container, dom } = await mount(t, ActivityOverview, {
    signal: new AbortController().signal, onUnauthorized() {},
  });
  await waitFor(dom, () => byTag(container, "li").length === 2, "merged ranking");
  assert.deepEqual(byTag(container, "li").map(node => byTag(node, "span").at(-1).textContent), ["6", "3"]);
  assert.match(container.textContent, /확인할 수 없는 기록은 집계에서 빠져 있습니다\./);
});

const rankedSkill = n => `skill://private/00000000-0000-4000-8000-00000000000${n}/aaaa/skill.md`;
/** Mounts the overview for device-a and device-b; usage(deviceId) answers each skill-usage read. */
async function mountRanking(t, usage) {
  const sourceDomain = "source-a", ids = ["device-a", "device-b"];
  globalThis.__t10Cloud = () => ({
    overview: async () => ({ sessions: 1, searches: 0, reads: 0, searchWithoutRead: 0, trend: [] }),
    sessionIndex: { list: async () => ({ sessions: [] }) }, dispose() {},
  });
  t.after(() => { delete globalThis.__t10Cloud; });
  t.mock.method(globalThis, "fetch", batched(async (path, options) => {
    if (path.startsWith("/api/dashboard/profiles?")) return Response.json({
      schemaVersion: 1, ingestEnabled: true,
      devices: ids.map(deviceId => ({ deviceId, createdAt: 1, revokedAt: null, consentVersion: 2, consent: {
        mode: "managed-content", version: 2, grantedAtMs: 1, serverProcessingAcknowledged: true,
        scope: { deviceId, projectIds: [`device:${deviceId}`], rootIds: [] }, contentKinds,
      } })),
      profiles: ids.map(deviceId => ({ deviceId, sourceDomain, availability: "ready", sourceSequence: 1,
        journalThrough: 1, runtimeSequence: null, capturedAtMs: null, receivedAtMs: null })),
    });
    if (path === "/api/dashboard/activity-counts") return Response.json({ searches: 0, reads: 0, omitted: false,
      hasCoverage: true, incompleteDays: [], sessions: [], moreSessions: false });
    if (path === "/api/dashboard/skill-usage") return usage(JSON.parse(options.body).profile.deviceId);
    if (path === "/api/skills") return Response.json({ revision: 1, skills: [] });
    return new Response(null, { status: 404 });
  }));
  const { container } = await mount(t, ActivityOverview, { signal: new AbortController().signal, onUnauthorized() {} });
  return container;
}
const usageBody = (coverage, reads = {}) => Response.json({ schemaVersion: 1, coverage,
  rows: Object.entries(reads).map(([n, count]) => ({ skillUri: rankedSkill(n), agent: "codex", reads: count, exposures: 0 })) });
const rankedReads = container => byTag(container, "li").map(node => byTag(node, "span").at(-1).textContent);
const changingNotice = "새 기록을 집계하는 중이라 순위가 바뀔 수 있습니다.";

test("popular skills stay ranked while another device is still being counted, then settle without a reload", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let complete = false, requests = 0;
  const container = await mountRanking(t, deviceId => {
    requests++;
    if (deviceId === "device-a") return usageBody("current", { 1: 5, 2: 3 });
    return complete ? usageBody("current", { 2: 4 }) : usageBody("pending_backfill");
  });
  assert.deepEqual(rankedReads(container), ["5", "3"]);
  assert.ok(container.textContent.includes(changingNotice));
  complete = true;
  await act(async () => { t.mock.timers.tick(29_999); });
  assert.equal(requests, 2);
  await act(async () => { t.mock.timers.tick(1); });
  assert.deepEqual(rankedReads(container), ["7", "5"]);
  assert.ok(!container.textContent.includes(changingNotice));
});

test("popular skills add the rows a pending device already has and keep the top three", async t => {
  const container = await mountRanking(t, deviceId => deviceId === "device-a"
    ? usageBody("current", { 1: 5, 2: 3, 3: 2 }) : usageBody("pending_backfill", { 3: 6, 4: 4 }));
  assert.deepEqual(rankedReads(container), ["8", "5", "4"]);
  assert.ok(container.textContent.includes(changingNotice));
});

test("popular skills stay in preparation while a pending device leaves no counted read", async t => {
  const container = await mountRanking(t, deviceId => deviceId === "device-a"
    ? usageBody("current", { 1: 0 }) : usageBody("pending_backfill"));
  assert.ok(container.textContent.includes("스킬 읽기 집계 준비 중입니다."));
  assert.ok(!container.textContent.includes("스킬 읽기 기록이 없습니다"));
  assert.ok(!container.textContent.includes(changingNotice));
});

for (const [status, message] of [[403, "스킬 읽기 집계를 조회할 수 없습니다."], [500, "스킬 읽기 집계를 불러오지 못했습니다."]]) {
  test(`popular skills report a ${status} skill-usage read as before`, async t => {
    const container = await mountRanking(t, () => new Response(null, { status }));
    assert.ok(container.textContent.includes(message));
    assert.ok(!container.textContent.includes(changingNotice));
  });
}

test("popular skills read two sources with one request", async t => {
  const container = await mountRanking(t, () => usageBody("current", { 1: 2 }));
  assert.deepEqual(rankedReads(container), ["4"]);
  const paths = globalThis.fetch.mock.calls.map(call => String(call.arguments[0]).split("?")[0]);
  assert.equal(paths.filter(path => path === "/api/dashboard/batch").length, 2);
  assert.equal(paths.filter(path => path === "/api/dashboard/skill-usage").length, 0);
});

// IYEN-342: one source that cannot be read in full must not hide the others.
for (const [availability, waits] of [["awaiting-runtime", true], ["local-only", false], ["metadata-only", false]]) {
  for (const other of ["ready", "alone"]) test(`overview with a ${availability} source ${other === "ready" ? "beside a ready one" : "alone"}`, async t => {
    const sourceDomain = "source-a", read = [];
    const ids = other === "ready" ? ["device-a", "device-b"] : ["device-b"];
    globalThis.__t10Cloud = source => ({
      overview: async () => { read.push(source.deviceId); return { sessions: 7, searches: 5, reads: 3, searchWithoutRead: 1, trend: [] }; },
      sessionIndex: { list: async () => ({ sessions: [] }) }, dispose() {},
    });
    t.after(() => { delete globalThis.__t10Cloud; });
    t.mock.method(globalThis, "fetch", batched(async path => {
      if (path.startsWith("/api/dashboard/profiles?")) return Response.json({
        schemaVersion: 1, ingestEnabled: true,
        devices: ids.map(deviceId => ({ deviceId, createdAt: 1, revokedAt: null, consentVersion: 2,
          consent: deviceId === "device-b" && !waits ? { mode: "local-only" } : {
            mode: "managed-content", version: 2, grantedAtMs: 1, serverProcessingAcknowledged: true,
            scope: { deviceId, projectIds: [`device:${deviceId}`], rootIds: [] }, contentKinds,
          } })),
        profiles: ids.map(deviceId => ({ deviceId, sourceDomain, sourceSequence: 1, journalThrough: 1,
          availability: deviceId === "device-b" ? availability : "ready",
          runtimeSequence: null, capturedAtMs: null, receivedAtMs: null })),
      });
      // The source that is still saving has its content but no runtime yet; count-only records are none.
      if (path === "/api/dashboard/activity-counts") return Response.json({ searches: 0, reads: 0, omitted: false,
        hasCoverage: true, incompleteDays: [], sessions: [], moreSessions: false });
      if (path === "/api/dashboard/skill-usage") return usageBody("current", { 1: 3 });
      if (path === "/api/skills") return Response.json({ revision: 1, skills: [] });
      return new Response(null, { status: 404 });
    }));
    const { container, dom } = await mount(t, ActivityOverview, { signal: new AbortController().signal, onUnauthorized() {} });
    await waitFor(dom, () => !container.textContent.includes("불러오는 중"), "overview");
    if (other === "alone") {
      assert.match(container.textContent, /조회할 수 있는 활동 기록이 없습니다/);
      assert.deepEqual(read, []);
      return;
    }
    assert.deepEqual(read, ["device-a"]);
    assert.match(container.textContent, /세션7/);
    assert.match(container.textContent, /스킬 검색5/);
    assert.equal(container.textContent.includes("아직 반영 전이에요"), waits);
  });
}

test("a catalog primed at boot goes out before the profiles answer and is not asked twice", async t => {
  const { ActivityOverview, primeCatalog } = await loadViews('export { ActivityOverview } from "./site/src/dashboard/activity-overview.tsx"; export { primeCatalog } from "./site/src/skills/api.ts";', { cloud: true });
  const deviceId = "device-a", sourceDomain = "source-a";
  globalThis.__t10Cloud = () => ({
    overview: async () => ({ sessions: 0, searches: 0, reads: 0, searchWithoutRead: 0, trend: [] }),
    sessionIndex: { list: async () => ({ sessions: [] }) }, dispose() {},
  });
  t.after(() => { delete globalThis.__t10Cloud; });
  const asked = [];
  let answerProfiles;
  const profiles = new Promise(resolve => { answerProfiles = resolve; });
  t.mock.method(globalThis, "fetch", async path => {
    asked.push(path);
    if (path.startsWith("/api/dashboard/profiles?")) return profiles;
    if (path === "/api/dashboard/activity-counts") return Response.json({
      searches: 0, reads: 0, omitted: false, hasCoverage: true, sessions: [], moreSessions: false,
    });
    return new Response(null, { status: 403 });
  });
  primeCatalog();
  assert.deepEqual(asked, ["/api/skills"]);
  const { container, dom } = await mount(t, ActivityOverview, { signal: new AbortController().signal, onUnauthorized() {} });
  answerProfiles(Response.json({
    schemaVersion: 1, ingestEnabled: true,
    devices: [{ deviceId, createdAt: 1, revokedAt: null, consentVersion: 2, consent: {
      mode: "managed-content", version: 2, grantedAtMs: Date.now(), serverProcessingAcknowledged: true,
      scope: { deviceId, projectIds: [`device:${deviceId}`], rootIds: [] }, contentKinds } }],
    profiles: [{ deviceId, sourceDomain, availability: "ready", sourceSequence: 1,
      journalThrough: 1, runtimeSequence: null, capturedAtMs: null, receivedAtMs: null }],
  }));
  await waitFor(dom, () => asked.some(path => path === "/api/dashboard/skill-usage") &&
    !container.textContent.includes("불러오는 중"), "settled overview");
  assert.equal(asked.filter(path => path === "/api/skills").length, 1);
});
