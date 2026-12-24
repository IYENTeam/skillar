import assert from "node:assert/strict";
import test from "node:test";
import { loadViews, mount, waitFor } from "./helpers/t10-dom.mjs";

const { SkillReadsTab, SkillReadsHelp, LibraryPanel, readLibraryActivity } = await loadViews(`
  export { SkillReadsTab, SkillReadsHelp } from "./site/src/skills/skill-reads-tab.ts";
  export { LibraryPanel } from "./site/src/skills/library.ts";
  export { readLibraryActivity } from "./site/src/skills/activity-filters.ts";
`, { cloud: true });

const skillId = "00000000-0000-4000-8000-000000000001", digest = "a".repeat(64), older = "b".repeat(64);
const skill = { skillId, name: "deploy", description: "", head: { digest, revision: 2 }, updatedAt: Date.now() };
const detail = { skill, versions: [digest, older].map((value, index) => ({ digest: value, createdAt: index + 1, pinned: false })) };
const profile = id => ({ deviceId: `device-${id}`, sourceDomain: `source-${id}`, sourceSequence: 1, journalThrough: 1,
  runtimeSequence: 1, capturedAtMs: null, receivedAtMs: null, availability: "ready" });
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
      profiles: sources.map((_, index) => profile(index)) });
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

test("the help explains the first-read basis", async t => {
  const { container } = await mount(t, SkillReadsHelp, { days: 30 });
  assert.match(container.textContent, /처음 읽은 세션은 선택 기간에 이 스킬의 어느 버전이든 처음 읽은 세션을 한 번씩 센 수이며, 기간 전에 읽은 버전만 다시 읽은 세션은 포함하지 않습니다\./);
});
