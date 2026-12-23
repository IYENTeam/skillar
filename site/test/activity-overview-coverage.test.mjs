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
