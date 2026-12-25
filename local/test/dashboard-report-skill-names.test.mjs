import assert from "node:assert/strict";
import test from "node:test";
import { all, loadViews, mount, waitFor } from "../../site/test/helpers/t10-dom.mjs";

const views = await loadViews(`
  export { api, configureApi } from "./local/dashboard/api.ts";
  export { TraceView } from "./local/dashboard/views/trace.tsx";
`);
const id = n => `${String(n).repeat(8)}-1111-4111-8111-111111111111`;
const digest = "a".repeat(64);
const uri = (scheme, n) => `${scheme}://private/${id(n)}/${digest}/SKILL.md`;
const local = "skill://local/root/git-helper/SKILL.md";
const load = (ts, skill) => ({ ts, kind: "load", summary: `load ${digest} (${skill}) @aaaaaaaa`,
  detail: { kind: "load", eventId: `load-${ts}`, uri: skill, manifestDigest: `sha256:${digest}` } });

// 1: in the catalog (skill://), 2: in the catalog (skillar://), 3 and 4: removed from it (both schemes).
const skills = [uri("skill", 1), uri("skillar", 2), uri("skill", 3), uri("skillar", 4), local];
const steps = [
  ...skills.map((skill, at) => load(at + 1, skill)),
  { ts: 9, kind: "read_file", summary: `read ${uri("skill", 1)} (10 bytes)`,
    detail: { kind: "read_file", eventId: "read", skillUri: uri("skill", 1), uri: uri("skill", 1), bytes: 10 } },
];
const span = { id: "span", skill: skills[0], uri: skills[0], name: digest, startedAt: 1, endedAt: 2, activation: "load", events: [] };
const report = { tree: { turns: [{ id: "turn", skillSpans: [span] }] }, finding: { turns: [] },
  unattributedLoads: { count: 1, uris: [uri("skillar", 2)] } };
const expected = ["release-notes", "db-review", "비공개 스킬 33333333", "비공개 스킬 44444444", "git-helper"];

for (const presentation of ["page", "peek"]) {
  test(`session report (${presentation}) names private skills and never shows the digest as a name`, async t => {
    t.mock.method(globalThis, "fetch", async () => Response.json({ skills: [
      { skillId: id(1), name: "release-notes" }, { skillId: id(2), name: "db-review" }] }));
    views.configureApi({ ...views.api, trace: async () => steps, sessions: async () => [{ id: "s", startedAt: 1, runtime: "codex" }],
      skillReport: async () => report });
    const { dom, container } = await mount(t, views.TraceView, { route: { view: "trace", sessionId: "s", filter: {} },
      live: { state: "paused", seq: 0 }, navigate() {}, presentation });
    const byClass = name => all(container, node => node.getAttribute("class")?.split(" ").includes(name));
    const texts = name => byClass(name).map(node => node.textContent);
    await waitFor(dom, () => texts("trace-event-row__summary").includes("load release-notes @aaaaaaaa"), "named event rows");

    const chips = all(byClass("trace-summary__reads")[0], node => node.localName === "code" && !node.getAttribute("class"));
    assert.deepEqual(chips.map(node => node.textContent), expected);
    for (const name of expected.slice(0, 4)) assert.ok(texts("trace-event-row__summary").includes(`load ${name} @aaaaaaaa`), name);
    assert.ok(texts("trace-event-row__summary").includes("read release-notes/SKILL.md (10 bytes)"));
    for (const text of texts("trace-event-row__summary")) if (!text.includes(local)) assert.ok(!text.includes(digest), text);
    if (presentation === "peek") return;
    assert.ok(texts("trace-event-row__summary").includes("release-notes"), "span row");
    assert.deepEqual(texts("trace-event-row__skill"), [...expected, "release-notes"]);
    for (const name of texts("tl__name")) assert.ok(!name.includes(digest), name);
    assert.ok(texts("tl__meta").includes("출처 release-notes"));
    const unresolved = all(container, node => node.getAttribute("data-unattributed-uri") !== null)[0];
    assert.equal(unresolved.textContent, "db-review");
  });
}
