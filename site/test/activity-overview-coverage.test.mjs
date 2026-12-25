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
      assert.equal(container.textContent.includes("확인할 수 없는 기록은 집계에서 빠져 있습니다."), omitted);
    });
  }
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

for (const omitted of [false, true]) {
  test(`popular skills without rows ${omitted ? "do not claim there were no reads" : "say there were no reads"} (omitted=${omitted})`, async t => {
    const deviceId = "device-a", sourceDomain = "source-a";
    globalThis.__t10Cloud = () => ({
      overview: async () => ({ sessions: 1, searches: 0, reads: 0, searchWithoutRead: 0, trend: [] }),
      sessionIndex: { list: async () => ({ sessions: [] }) }, dispose() {},
    });
    t.after(() => { delete globalThis.__t10Cloud; });
    t.mock.method(globalThis, "fetch", async path => {
      if (path === "/api/dashboard/profiles") return Response.json({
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
      if (path === "/api/dashboard/skill-usage") return Response.json({ schemaVersion: 1, coverage: "expired", omitted, rows: [] });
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
      if (path === "/api/dashboard/profiles") return Response.json({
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
