import assert from "node:assert/strict";
import test from "node:test";
import { byTag, loadViews, mount, waitFor } from "./helpers/t10-dom.mjs";

const { SkillReadsTab, SkillReadsHelp, LibraryPanel, readLibraryActivity, readSkillsView, visibleSkills } = await loadViews(`
  export { SkillReadsTab, SkillReadsHelp } from "./site/src/skills/skill-reads-tab.ts";
  export { LibraryPanel, visibleSkills } from "./site/src/skills/library.ts";
  export { readSkillsView } from "./site/src/skills/view-state.ts";
  export { readLibraryActivity } from "./site/src/skills/activity-filters.ts";
`, { cloud: true });

const skillId = "00000000-0000-4000-8000-000000000001", digest = "a".repeat(64), older = "b".repeat(64);
const skill = { skillId, name: "deploy", description: "", head: { digest, revision: 3 }, updatedAt: Date.now() };
const detail = { skill, versions: [digest, older].map((value, index) => ({ digest: value, createdAt: index + 1, pinned: false })) };
const profile = (id, availability = "ready") => ({ deviceId: `device-${id}`, sourceDomain: `source-${id}`, sourceSequence: 1, journalThrough: 1,
  runtimeSequence: 1, capturedAtMs: null, receivedAtMs: null, availability });
const usage = (coverage, reads, omitted) => ({ schemaVersion: 1, coverage, ...(omitted === undefined ? {} : { omitted }),
  rows: reads === 0 ? [] : [{ skillUri: `skill://private/${skillId}/${digest}/skill.md`, agent: "codex", reads, exposures: 0 }] });
const row = (value, sessions) => ({ digest: value, sessions, reads: sessions, firstReadMs: 1, lastFirstReadMs: 1 });
const firstReads = (totalSessions, rows) => ({ schemaVersion: 1, totalSessions, rows, rowsRead: null });
const none = firstReads(0, []);

const NOTICE = "확인할 수 없는 기록은 집계에서 빠져 있습니다.";
const NO_KNOWN = "선택 기간에 확인할 수 있는 기록이 없습니다.";
const NO_FIRST = "최근 30일 안에 처음 읽힌 기록이 없습니다.";

function serve(t, sources) {
  const calls = [];
  t.mock.method(globalThis, "fetch", async (path, options) => {
    if (path === "/api/dashboard/profiles") return Response.json({ schemaVersion: 1, ingestEnabled: true, devices: [],
      profiles: sources.map((source, index) => profile(index, source.availability)) });
    const body = JSON.parse(options.body);
    const source = sources[Number(body.profile.deviceId.split("-")[1])];
    calls.push(path);
    const answer = path === "/api/dashboard/skill-usage" ? source.usage : source.first;
    return answer === undefined ? Response.json({ error: "unavailable" }, { status: 503 }) : Response.json(answer);
  });
  return calls;
}
async function tab(t, sources) {
  const calls = serve(t, sources);
  const { container, dom } = await mount(t, SkillReadsTab, {
    detail, signal: new AbortController().signal, onUnauthorized() {}, active: true, days: 30,
  });
  await waitFor(dom, () => !/불러오는 중|집계하는 중/.test(container.textContent), "settled reads tab");
  const stats = container.querySelectorAll(".skill-reads-stat").map(node => node.textContent);
  return { text: container.textContent, stats, calls };
}

test("first-read sessions are distinct across versions, summed over sources, and share the version table's request", async t => {
  const { text, stats, calls } = await tab(t, [
    { usage: usage("current", 5), first: firstReads(3, [row(digest, 3), row(older, 2)]) },
    { usage: usage("current", 1), first: firstReads(1, [row(digest, 1)]) },
  ]);
  assert.ok(stats.includes("4처음 읽은 세션"), stats.join("|"));
  assert.doesNotMatch(text, /미확인/);
  assert.equal(calls.filter(path => path !== "/api/dashboard/skill-usage").length, 2);
});

test("a fully known source shows zero first-read sessions as zero", async t => {
  const { text, stats } = await tab(t, [{ usage: usage("current", 2), first: none }]);
  assert.ok(stats.includes("0처음 읽은 세션"), stats.join("|"));
  assert.ok(text.includes(NO_FIRST));
});

test("an omitted source keeps the known first-read count and shows the shared notice", async t => {
  const { text, stats } = await tab(t, [
    { usage: usage("current", 5), first: firstReads(2, [row(digest, 2)]) }, { usage: usage("expired", 0, true), first: none },
  ]);
  assert.ok(stats.includes("2처음 읽은 세션"), stats.join("|"));
  assert.ok(text.includes(NOTICE));
});

test("no first reads beside an expired source is unknown, not zero", async t => {
  const { text, stats } = await tab(t, [{ usage: usage("current", 5), first: none }, { usage: usage("expired", 0, true), first: none }]);
  assert.ok(stats.includes("—처음 읽은 세션"), stats.join("|"));
  assert.ok(text.includes(NO_KNOWN));
  assert.ok(!text.includes(NO_FIRST));
});

test("an old expired source outside the period leaves a certain zero as zero", async t => {
  const { text, stats } = await tab(t, [{ usage: usage("current", 5), first: none }, { usage: usage("expired", 0, false), first: none }]);
  assert.ok(stats.includes("0처음 읽은 세션"), stats.join("|"));
  assert.ok(text.includes(NO_FIRST));
  assert.ok(!text.includes(NO_KNOWN));
  assert.ok(!text.includes(NOTICE));
});

test("only expired sources keep zero first reads unknown even when other reads remain", async t => {
  const { text, stats } = await tab(t, [{ usage: usage("expired", 5, false), first: none }, { usage: usage("expired", 0, false), first: none }]);
  assert.ok(stats.includes("—처음 읽은 세션"), stats.join("|"));
  assert.ok(text.includes(NO_KNOWN));
});

for (const [name, source] of [
  ["pending backfill", { usage: usage("pending_backfill", 0), first: firstReads(1, [row(digest, 1)]) }],
  ["a failed first-read request", { usage: usage("current", 5) }],
]) {
  test(`first-read sessions stay unknown with ${name}`, async t => {
    const { stats } = await tab(t, [source]);
    assert.ok(stats.includes("—처음 읽은 세션"), stats.join("|"));
  });
}

for (const omitted of [false, true]) {
  test(`only expired sources without rows never claim that nothing was recorded (omitted=${omitted})`, async t => {
    const { text, stats } = await tab(t, [{ usage: usage("expired", 0, omitted), first: none }]);
    assert.ok(stats.includes("—처음 읽은 세션"), stats.join("|"));
    assert.ok(text.includes(NO_KNOWN));
    assert.ok(!text.includes("수집된 기록이 아직 없습니다"));
    assert.ok(!text.includes("처음 읽힌 기록이 없습니다"));
    assert.equal(text.includes(NOTICE), omitted);
  });
}

test("the list uses the same texts for expired sources and keeps the first-use text otherwise", async t => {
  const list = async (...sources) => {
    serve(t, sources);
    const activity = await readLibraryActivity(sources.map((_, index) => profile(index)), [skill], new AbortController().signal);
    const { container } = await mount(t, LibraryPanel, { skills: [skill], status: "ready", message: "", notice: "",
      selectedId: null, signal: new AbortController().signal, activity, onReload() {}, onOpen() {}, onUnauthorized() {} });
    t.mock.restoreAll();
    return container.textContent;
  };
  const expired = await list({ usage: usage("expired", 0, true) });
  assert.ok(expired.includes(NO_KNOWN));
  assert.ok(expired.includes(NOTICE));
  assert.ok(!expired.includes("읽기 기록이 쌓이면"));
  assert.ok((await list({ usage: usage("expired", 0, false) })).includes(NO_KNOWN));
  assert.ok((await list({ usage: usage("current", 0) }, { usage: usage("expired", 0, true) })).includes(NO_KNOWN));
  assert.ok((await list({ usage: usage("empty", 0) })).includes("읽기 기록이 쌓이면 사용할 수 있어요."));
  const outside = await list({ usage: usage("current", 0) }, { usage: usage("expired", 0, false) });
  assert.ok(outside.includes("읽기 기록이 쌓이면 사용할 수 있어요."));
  assert.ok(!outside.includes(NO_KNOWN));
});

const otherId = "00000000-0000-4000-8000-000000000002", searchedId = "00000000-0000-4000-8000-000000000003";
const usageOf = (coverage, omitted, rows) => ({ schemaVersion: 1, coverage, omitted,
  rows: rows.map(([id, reads, exposures]) => ({ skillUri: `skill://private/${id}/${digest}/skill.md`, agent: "codex", reads, exposures })) });
const stat = (stats, label) => stats.find(text => text.endsWith(label));

test("a skill without a row shows zeros when nothing was left out", async t => {
  const { stats } = await tab(t, [{ usage: usageOf("current", false, [[otherId, 4, 1]]), first: none }]);
  assert.deepEqual(["검색 노출", "읽기", "읽은 에이전트"].map(label => stat(stats, label)), ["0검색 노출", "0읽기", "0읽은 에이전트"]);
});

test("a skill without a row is unknown when records were left out", async t => {
  const { stats, text } = await tab(t, [{ usage: usageOf("current", true, [[otherId, 4, 1]]), first: none }]);
  assert.deepEqual(["검색 노출", "읽기", "읽은 에이전트"].map(label => stat(stats, label)), ["—검색 노출", "—읽기", "—읽은 에이전트"]);
  assert.ok(text.includes(NOTICE));
});

test("only the values above zero stay when records were left out", async t => {
  const { stats, text } = await tab(t, [{ usage: usageOf("current", true, [[skillId, 0, 3]]), first: none }]);
  assert.deepEqual(["검색 노출", "읽기", "읽은 에이전트"].map(label => stat(stats, label)), ["3검색 노출", "—읽기", "—읽은 에이전트"]);
  assert.ok(text.includes(NOTICE));
});

for (const [name, coverage, omitted, unknown] of [
  ["nothing was left out", "current", false, false],
  ["records were left out", "current", true, true],
  ["every source expired", "expired", false, true],
]) {
  test(`the list tells unknown reads from zero when ${name}`, async t => {
    const skills = [[skillId, "deploy"], [otherId, "review"], [searchedId, "docs"]].map(([id, title]) => ({ ...skill, skillId: id, name: title }));
    serve(t, [{ usage: usageOf(coverage, omitted, [[otherId, 4, 1], [searchedId, 0, 2]]) }]);
    const activity = await readLibraryActivity([profile(0)], skills, new AbortController().signal);
    const { container } = await mount(t, LibraryPanel, { skills, status: "ready", message: "", notice: "",
      selectedId: null, signal: new AbortController().signal, activity, onReload() {}, onOpen() {}, onUnauthorized() {} });
    const cells = Object.fromEntries(container.querySelectorAll(".library-card").map(node => [
      byTag(node, "strong")[0].textContent, node.querySelectorAll(".library-card__reads")[0].children[0].textContent]));
    const zero = unknown ? "—" : "0";
    assert.deepEqual(cells, { deploy: zero, review: "4", docs: zero });
    const counts = Object.fromEntries(["읽힘", "검색만 기록됨", "읽힘 기록 없음"].map(label => {
      const choice = container.querySelectorAll(".lf-facet-choice").find(node => node.textContent.startsWith(label));
      return [label, Number(/\d+$/.exec(choice.textContent)[0])];
    }));
    assert.deepEqual(counts, { "읽힘": 1, "검색만 기록됨": 1, "읽힘 기록 없음": unknown ? 0 : 1 });
    const view = { ...readSkillsView("https://skillar.sh/skills/"), readStates: ["unread"] };
    assert.deepEqual(visibleSkills(skills, view, activity.bySkill, Date.now(), activity.incomplete).map(item => item.name), unknown ? [] : ["deploy"]);
  });
}

/** The list for one skill: its reads cell, its place in the unread filter, and that filter's count (undefined while disabled). */
async function listed(t, sources) {
  serve(t, sources);
  const activity = await readLibraryActivity(sources.map((source, index) => profile(index, source.availability)), [skill], new AbortController().signal);
  const show = async view => (await mount(t, LibraryPanel, { skills: [skill], status: "ready", message: "", notice: "",
    selectedId: null, signal: new AbortController().signal, activity, onReload() {}, onOpen() {}, onUnauthorized() {}, ...view })).container;
  const all = await show({}), unread = await show({ view: { ...readSkillsView("https://skillar.sh/skills/"), readStates: ["unread"] } });
  t.mock.restoreAll();
  const choice = all.querySelectorAll(".lf-facet-choice").find(node => node.textContent.startsWith("읽힘 기록 없음"));
  return { cell: all.querySelectorAll(".library-card__reads")[0].children[0].textContent,
    unread: byTag(unread, "strong").some(node => node.textContent === "deploy"),
    count: choice && Number(/\d+$/.exec(choice.textContent)[0]), text: all.textContent };
}

for (const [name, sources] of [
  ["one source", [{ usage: usage("current", 0), first: none }]],
  ["a source that never had a record", [{ usage: usage("empty", 0), first: none }]],
  ["a disconnected device beside it", [{ usage: usage("current", 0), first: none }, { availability: "revoked" }]],
]) {
  test(`no rows at all is a certain zero in list, detail and filter: ${name}`, async t => {
    const { cell, unread, count } = await listed(t, sources);
    assert.deepEqual({ cell, unread, count }, { cell: "0", unread: true, count: 1 });
    const { stats, text } = await tab(t, sources);
    assert.deepEqual(stats, ["0검색 노출", "0읽기", "0처음 읽은 세션", "0읽은 에이전트"]);
    assert.ok(!text.includes(NOTICE));
  });
}

test("records missing from a current source make its zero unknown in list, detail and filter", async t => {
  const sources = [{ usage: usage("current", 0, true), first: none }];
  const { cell, unread, count } = await listed(t, sources);
  assert.deepEqual({ cell, unread, count }, { cell: "—", unread: false, count: undefined });
  const { stats, text } = await tab(t, sources);
  assert.deepEqual(stats, ["—검색 노출", "—읽기", "—처음 읽은 세션", "—읽은 에이전트"]);
  assert.ok(text.includes(NOTICE));
});

for (const availability of ["awaiting-runtime", "partial", "metadata-only", "local-only"]) {
  test(`a source that is not ready (${availability}) makes a zero unknown and keeps the values above zero`, async t => {
    const others = { usage: usageOf("current", false, [[otherId, 4, 1]]), first: none };
    for (const sources of [[others, { availability }], [{ usage: usage("current", 0), first: none }, { availability }], [{ availability }]]) {
      const { cell, unread, count, text } = await listed(t, sources);
      assert.deepEqual({ cell, unread, count }, { cell: "—", unread: false, count: sources[0] === others ? 0 : undefined });
      assert.ok(text.includes(NOTICE));
      t.mock.restoreAll();
      assert.deepEqual((await tab(t, sources)).stats, ["—검색 노출", "—읽기", "—처음 읽은 세션", "—읽은 에이전트"]);
      t.mock.restoreAll();
    }
    const { stats, text } = await tab(t, [{ usage: usage("current", 5), first: firstReads(2, [row(digest, 2)]) }, { availability }]);
    assert.deepEqual([stats[1], stats[2]], ["5읽기", "2처음 읽은 세션"]);
    assert.ok(text.includes(NOTICE));
  });
}

test("without a connected source the count is unknown in list and filter alike", async t => {
  const { cell, unread, count, text } = await listed(t, []);
  assert.deepEqual({ cell, unread, count }, { cell: "—", unread: false, count: undefined });
  assert.ok(text.includes("읽기 기록이 쌓이면 사용할 수 있어요."));
  assert.ok(!text.includes(NOTICE));
});

test("the unread filter lists no skill while the reads cannot be checked", async t => {
  const list = async activity => {
    const { container } = await mount(t, LibraryPanel, { skills: [skill], status: "ready", message: "", notice: "",
      selectedId: null, signal: new AbortController().signal, activity, onReload() {}, onOpen() {}, onUnauthorized() {},
      view: { ...readSkillsView("https://skillar.sh/skills/"), readStates: ["unread"] } });
    return byTag(container, "strong").some(node => node.textContent === "deploy");
  };
  assert.equal(await list({ kind: "unavailable", reason: "unavailable" }), false);
  assert.equal(await list({ kind: "unavailable", reason: "pending" }), false);
  assert.equal(await list({ kind: "unavailable", reason: "empty", omitted: true, incomplete: true }), false);
  assert.equal(await list({ kind: "unavailable", reason: "empty" }), false);
  assert.equal(await list({ kind: "ready", bySkill: new Map(), omitted: false, incomplete: false }), true);
});

test("the help explains the first-read basis", async t => {
  const { container } = await mount(t, SkillReadsHelp, { days: 30 });
  assert.match(container.textContent, /처음 읽은 세션은 선택 기간에 이 스킬의 어느 버전이든 처음 읽은 세션을 한 번씩 센 수이며, 기간 전에 읽은 버전만 다시 읽은 세션은 포함하지 않습니다\./);
});

test("the version table names each version by its order and marks only the current one", async t => {
  const beyond = "c".repeat(64);
  serve(t, [{ usage: usage("current", 9), first: firstReads(9, [row(older, 5), row(digest, 3), row(beyond, 1)]) }]);
  const opened = [];
  const { container, dom } = await mount(t, SkillReadsTab, { detail, signal: new AbortController().signal, onUnauthorized() {},
    active: true, days: 30, onDays() {}, onVersion: value => opened.push(value) });
  await waitFor(dom, () => byTag(container, "tbody").length > 0, "version table");
  const rows = byTag(byTag(container, "tbody")[0], "tr");
  assert.deepEqual(rows.map(node => [byTag(node, "td")[0].textContent, node.getAttribute("data-current")]),
    [["3번째 버전 · 현재aaaaaaaa", "true"], ["2번째 버전 · 보관bbbbbbbb", null], ["보관 밖 버전cccccccc", null]]);
  assert.deepEqual(rows.map(node => byTag(node, "button")[0]?.getAttribute("aria-label")),
    ["3번째 버전 문서 보기", "2번째 버전 문서 보기", undefined]);
  byTag(rows[1], "button")[0].click();
  assert.deepEqual(opened, [older]);
});

test("the skill screen says when the skill records are still being rebuilt", async t => {
  const pending = "스킬 기록을 다시 정리하는 중이라";
  const fromUsage = await tab(t, [{ usage: { ...usage("current", 5), skillsPending: true }, first: none }]);
  assert.ok(fromUsage.text.includes(pending));
  const fromFirstReads = await tab(t, [{ usage: usage("current", 5), first: { ...none, skillsPending: true } }]);
  assert.ok(fromFirstReads.text.includes(pending));
  const done = await tab(t, [{ usage: usage("current", 5), first: none }]);
  assert.ok(!done.text.includes(pending));
});

test("the skill list reports pending skill records from any source", async t => {
  serve(t, [{ usage: usage("current", 5) }, { usage: { ...usage("current", 1), skillsPending: true } }]);
  const activity = await readLibraryActivity([profile(0), profile(1)], [skill], new AbortController().signal);
  assert.equal(activity.skillsPending, true);
});
