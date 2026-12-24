import assert from "node:assert/strict";
import test from "node:test";
import { loadViews } from "./helpers/t10-dom.mjs";

const { readLibraryActivity } = await loadViews('export { readLibraryActivity } from "./site/src/skills/activity-filters.ts";', { cloud: true });

const skillId = "00000000-0000-4000-8000-000000000001";
const uri = `skill://private/${skillId}/aaaa/skill.md`;
const current = { schemaVersion: 1, coverage: "current", rows: [{ skillUri: uri, agent: "codex", reads: 12, exposures: 0 }] };
const profiles = ["a", "b"].map(id => ({ deviceId: `device-${id}`, sourceDomain: `source-${id}`, availability: "ready" }));
async function read(t, other) {
  t.mock.method(globalThis, "fetch", async (_path, options) =>
    Response.json(JSON.parse(options.body).profile.deviceId === "device-a" ? current : other));
  return readLibraryActivity(profiles, [{ skillId }], new AbortController().signal, 7);
}

for (const omitted of [false, true]) {
  test(`expired source does not hide current sources (omitted=${omitted})`, async t => {
    const activity = await read(t, { schemaVersion: 1, coverage: "expired", omitted, rows: [] });
    assert.equal(activity.kind, "ready");
    assert.equal(activity.bySkill.get(skillId).reads, 12);
    assert.equal(activity.omitted, omitted);
  });
}

test("a source that can still be backfilled keeps the library pending", async t => {
  const activity = await read(t, { schemaVersion: 1, coverage: "pending_backfill", rows: [] });
  assert.deepEqual(activity, { kind: "unavailable", reason: "pending" });
});
