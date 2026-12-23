import assert from "node:assert/strict";
import test from "node:test";
import { contentKinds } from "../../shared/dist/activity-schema.js";
import { byTag, loadViews, mount, waitFor } from "./helpers/t10-dom.mjs";

const { ActivityOverview } = await loadViews('export { ActivityOverview } from "./site/src/dashboard/activity-overview.tsx";', { cloud: true });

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
        if (path === "/api/dashboard/profiles") return Response.json({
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
      assert.equal(container.textContent.includes("집계에서 빠졌어요"), omitted);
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
      if (path === "/api/dashboard/profiles") return Response.json({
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
    if (path === "/api/dashboard/profiles") return Response.json({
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
  assert.match(paths[1].getAttribute("d"), /^M [\d.]+ 5 C /);
  assert.match(container.textContent, /그래프의 빈 구간과 표의 —/);
});
