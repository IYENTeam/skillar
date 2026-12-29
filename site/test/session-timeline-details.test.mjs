import assert from "node:assert/strict";
import test from "node:test";
import { act, all, byTag, choose, input, loadViews, mount, waitFor } from "./helpers/t10-dom.mjs";

const { HostedSessionsView, configureHostedSources, ApiError } = await loadViews(
  'export { HostedSessionsView, configureHostedSources } from "./local/dashboard/views/hosted-sessions.tsx"; export { ApiError } from "./local/dashboard/api.ts";');
const SKILL = "12345678-1234-4123-8123-123456789abc", GONE = "87654321-1234-4123-8123-123456789abc";
/** Longer than the wait before a failed batch is asked again. */
const AFTER_RETRY = 1300;
const event = (entityKey, kind = "search", timestampMs = 1000) => ({ entityKey, kind, timestampMs });
const search = (entityKey, value) => ({ entityKey, state: "ok", detail: { kind: "search", value } });
const read = (entityKey, skillUri, kind = "load", value = null) => ({ entityKey, state: "ok", detail: { kind, value }, ...(skillUri ? { skillUri } : {}) });

/** The session detail over a fake index; `answer(keys, n)` decides the nth details reply. */
async function open(t, events, answer, more = [], lastEventMs) {
  const asked = [], times = [], selected = [];
  // The heading takes its date from the row of the session list. A shared address can open a session without that row.
  const sessions = lastEventMs === undefined ? [] : [{ sessionId: "session-1", startedMs: null, firstEventMs: events[0].timestampMs, lastEventMs,
    events: events.length + more.length, reads: 1, searches: 1, runtime: "codex", skills: [] }];
  t.mock.method(globalThis, "fetch", async () => Response.json({ skills: [{ skillId: SKILL, name: "릴리스 노트" }] }));
  const index = {
    list: async () => ({ sessions, nextCursor: null, rowsRead: 0 }), count: async () => ({ total: 0, rowsRead: 0 }),
    filterOptions: async () => ({ runtimes: [], rowsRead: 0 }),
    events: async (_sessionId, page) => page.cursor === null
      ? { events, nextCursor: more.length > 0 ? { timestampMs: 1, entityKey: "next" } : null, rowsRead: 0 }
      : { events: more, nextCursor: null, rowsRead: 0 },
    eventDetail: async selection => { selected.push(selection); return { detail: null }; },
    eventDetails: async (sessionId, wanted, signal) => {
      assert.equal(sessionId, "session-1");
      const keys = wanted.map(item => item.entityKey);
      asked.push(keys);
      times.push(wanted.map(item => item.timestampMs));
      return { schemaVersion: 1, events: await answer(keys, asked.length, signal) };
    },
  };
  configureHostedSources({ sources: [{ key: "a", label: "기기", index }], select() {} });
  t.after(() => configureHostedSources(undefined));
  const { container, dom } = await mount(t, HostedSessionsView, { route: { view: "sessions", filter: {}, peek: "a/session-1" }, navigate() {} });
  const rows = () => byTag(container, "li").map(item => byTag(item, "span").find(span => span.className === "hs-event-text")?.textContent);
  await waitFor(dom, () => rows().length === events.length, "timeline rows");
  return { asked, times, selected, container, dom, rows, settle: (ms = 20) => act(async () => { await new Promise(resolve => setTimeout(resolve, ms)); }) };
}

test("rows show the search text and the skill name, and nothing where there is no real value", async t => {
  const events = [event("s"), event("private", "load"), event("deleted", "load"), event("local", "load"), event("file", "read_file"),
    event("unnamed", "read_file"), event("odd", "load"), event("blank"), event("expired"), event("denied"), event("lost"), event("call", "tool_call")];
  const long = "아주 긴 검색어 ".repeat(100).trim();
  const f = await open(t, events, () => [search("s", long), read("private", `skillar://private/${SKILL}/aa/SKILL.md`),
    read("deleted", `skillar://private/${GONE}/aa/SKILL.md`), read("local", "skill://local/root/korean-spell-check/SKILL.md"),
    read("file", `skill://private/${SKILL}/aa/SKILL.md`, "read_file", "references/a.md"), read("unnamed", undefined, "read_file", "references/b.md"),
    read("odd", "skill://local/root/notes/readme.md"), search("blank", "  \n "), { entityKey: "expired", state: "expired" },
    { entityKey: "denied", state: "not_allowed" }, { entityKey: "lost", state: "missing" }]);
  await waitFor(f.dom, () => f.rows()[1] === "릴리스 노트", "skill name");
  assert.deepEqual(f.rows(), [long, "릴리스 노트", "비공개 스킬 87654321", "korean-spell-check", "릴리스 노트",
    ...Array(7).fill(undefined)]);
  assert.deepEqual(f.asked, [events.slice(0, 11).map(item => item.entityKey)]);
});

test("rows are on screen before their details, and a refused request leaves them as they were", async t => {
  let fail;
  const f = await open(t, [event("a"), event("b", "load")], () => new Promise((_, reject) => { fail = reject; }));
  const before = byTag(f.container, "ol")[0].textContent;
  assert.match(before, /스킬 검색.*스킬 읽기/);
  await waitFor(f.dom, () => fail !== undefined, "details request");
  fail(new ApiError(403, "cloud_http_403", "refused"));
  await f.settle(AFTER_RETRY);
  assert.equal(byTag(f.container, "ol")[0].textContent, before);
  assert.equal(all(f.container, node => node.getAttribute?.("role") === "alert").length, 0);
  assert.equal(f.asked.length, 1);
});

test("a batch that failed for a temporary reason is asked once more and then shown", async t => {
  for (const error of [new ApiError(503, "cloud_http_503", "busy"), new ApiError(0, "cloud_timeout", "slow")]) {
    const f = await open(t, [event("a"), event("b")], (keys, n) => {
      if (n === 1) throw error;
      return keys.map(key => search(key, `text ${key}`));
    });
    await f.settle(AFTER_RETRY);
    assert.deepEqual(f.asked, [["a", "b"], ["a", "b"]]);
    assert.deepEqual(f.rows(), ["text a", "text b"]);
  }
});

test("a batch that keeps failing is asked twice and no more, also after the kind filter changes", async t => {
  const f = await open(t, [event("a"), event("b", "load")], () => { throw new ApiError(503, "cloud_http_503", "busy"); });
  await f.settle(AFTER_RETRY);
  assert.deepEqual(f.asked, [["a", "b"], ["a", "b"]]);
  const select = byTag(f.container, "select").find(node => node.getAttribute("aria-label") === "이벤트 종류");
  await input(select, "search", "change");
  await f.settle(AFTER_RETRY);
  assert.equal(f.asked.length, 2);
  assert.equal(all(f.container, node => node.getAttribute?.("role") === "alert").length, 0);
});

test("an event listed twice is asked for once, at its latest time", async t => {
  const f = await open(t, [event("a", "search", 1000), event("b", "search", 2000), event("a", "search", 3000)],
    keys => keys.map(key => search(key, `text ${key}`)));
  await waitFor(f.dom, () => f.rows()[1] === "text b", "row text");
  assert.deepEqual([f.asked, f.times], [[["a", "b"]], [[3000, 2000]]]);
  assert.deepEqual(f.rows(), ["text a", "text b", "text a"]);
});

test("details come fifty at a time, only for the rows shown, and a failed page does not stop the next", async t => {
  const events = Array.from({ length: 120 }, (_, n) => event(`e${n}`, n % 2 === 0 ? "search" : "load", n));
  const answer = (keys, n) => { if (n === 2) throw new ApiError(403, "cloud_http_403", "refused"); return keys.map(key => search(key, `text ${key}`)); };
  const f = await open(t, events, answer);
  await waitFor(f.dom, () => f.rows()[118] === "text e118", "last page");
  assert.deepEqual(f.asked.map(keys => keys.length), [50, 50, 20]);
  assert.deepEqual([f.rows()[49], f.rows()[50], f.rows()[100]], ["text e49", undefined, "text e100"]);
});

test("a kind filter asks only for the rows it leaves", async t => {
  const f = await open(t, [event("s"), event("r", "load")], (keys, n) =>
    n === 1 ? new Promise(() => {}) : keys.map(key => search(key, "text")));
  await waitFor(f.dom, () => f.asked.length === 1, "first request");
  const select = byTag(f.container, "select").find(node => node.getAttribute("aria-label") === "이벤트 종류");
  await input(select, "search", "change");
  await waitFor(f.dom, () => f.rows()[0] === "text", "filtered row");
  assert.deepEqual(f.asked, [["s", "r"], ["s"]]);
});

test("deferred rows are asked for again, but never without end", async t => {
  const f = await open(t, [event("a"), event("b"), event("c")], (keys, n) =>
    keys.map((entityKey, at) => at === 0 && n < 3 ? search(entityKey, `text ${entityKey}`) : { entityKey, state: "deferred" }));
  await waitFor(f.dom, () => f.asked.length === 3, "third request");
  await f.settle();
  assert.deepEqual(f.asked, [["a", "b", "c"], ["b", "c"], ["c"]]);
  assert.deepEqual(f.rows(), ["text a", "text b", undefined]);
});

test("the event detail still asks for the full text of the chosen row", async t => {
  const f = await open(t, [event("a"), event("b")], keys => keys.map(key => search(key, "text")));
  await waitFor(f.dom, () => f.rows()[1] === "text", "row text");
  await choose(byTag(byTag(f.container, "li")[1], "button")[0]);
  await waitFor(f.dom, () => f.selected.at(-1)?.entityKey === "b", "single detail request");
});

/** The timeline as text: one entry per row, with the date line that stands above it. */
const lines = container => byTag(byTag(container, "ol")[0], "li").flatMap(item => {
  const date = all(item, node => node.className === "hs-timeline-date")[0];
  return [...(date ? [date.textContent] : []), byTag(byTag(item, "button")[0], "time")[0].textContent];
});
const kst = text => Date.parse(`${text}+09:00`);
const quiet = keys => keys.map(entityKey => ({ entityKey, state: "missing" }));
const pick = async (container, kind) => input(byTag(container, "select").find(node => node.getAttribute("aria-label") === "이벤트 종류"), kind, "change");

test("a session within one Korean day shows that day once, above the first row", async t => {
  // 00:30 and 23:30 in Seoul are two different days in UTC.
  const f = await open(t, [event("a", "search", kst("2026-12-23T00:30:00")), event("b", "load", kst("2026-12-23T23:30:00"))], quiet);
  assert.deepEqual(lines(f.container), ["2026. 12. 23.", "00:30:00", "23:30:00"]);
});

test("a session over two Korean days shows the date of the first row and where the day changes", async t => {
  const f = await open(t, [event("a", "search", kst("2026-12-23T23:50:00")), event("b", "load", kst("2026-12-23T23:59:59")),
    event("c", "search", kst("2026-12-24T00:00:00")), event("d", "load", kst("2026-12-24T00:10:00"))], quiet);
  assert.deepEqual(lines(f.container), ["2026. 12. 23.", "23:50:00", "23:59:59", "2026. 12. 24.", "00:00:00", "00:10:00"]);
});

test("the date line follows the event filter", async t => {
  const f = await open(t, [event("a", "search", kst("2026-12-23T23:50:00")), event("b", "load", kst("2026-12-23T23:55:00")),
    event("c", "search", kst("2026-12-24T00:00:00")), event("d", "load", kst("2026-12-24T00:10:00"))], quiet);
  await pick(f.container, "read");
  assert.deepEqual(lines(f.container), ["2026. 12. 23.", "23:55:00", "2026. 12. 24.", "00:10:00"]);
});

test("a filter that hides the first day still shows that the rows are of a later day", async t => {
  const f = await open(t, [event("a", "search", kst("2026-12-23T23:50:00")), event("b", "load", kst("2026-12-24T00:10:00"))], quiet);
  await pick(f.container, "read");
  assert.deepEqual(lines(f.container), ["2026. 12. 24.", "00:10:00"]);
  await pick(f.container, "search");
  assert.deepEqual(lines(f.container), ["2026. 12. 23.", "23:50:00"]);
});

test("loading more events adds the date line only where the day changes", async t => {
  const f = await open(t, [event("a", "search", kst("2026-12-23T23:50:00"))], quiet,
    [event("b", "search", kst("2026-12-23T23:55:00")), event("c", "load", kst("2026-12-24T00:10:00")), event("d", "load", kst("2026-12-24T00:20:00"))]);
  assert.deepEqual(lines(f.container), ["2026. 12. 23.", "23:50:00"]);
  await choose(byTag(f.container, "button").find(node => node.textContent === "이벤트 더 보기"));
  await waitFor(f.dom, () => f.rows().length === 4, "second page");
  assert.deepEqual(lines(f.container), ["2026. 12. 23.", "23:50:00", "23:55:00", "2026. 12. 24.", "00:10:00", "00:20:00"]);
});

test("the first row shows its date when the heading has a later one, also before the later events are loaded", async t => {
  const f = await open(t, [event("a", "search", kst("2026-12-23T23:50:00"))], quiet,
    [event("b", "load", kst("2026-12-24T00:10:00"))], kst("2026-12-24T00:10:00"));
  await waitFor(f.dom, () => f.container.textContent.includes("codex") || f.container.textContent.includes("Codex"), "heading");
  assert.deepEqual(lines(f.container), ["2026. 12. 23.", "23:50:00"]);
  await choose(byTag(f.container, "button").find(node => node.textContent === "이벤트 더 보기"));
  await waitFor(f.dom, () => f.rows().length === 2, "second page");
  assert.deepEqual(lines(f.container), ["2026. 12. 23.", "23:50:00", "2026. 12. 24.", "00:10:00"]);
});

test("a one-day session shows its date line even though the heading has the day", async t => {
  const f = await open(t, [event("a", "search", kst("2026-12-23T00:30:00")), event("b", "load", kst("2026-12-23T23:30:00"))], quiet,
    [], kst("2026-12-23T23:30:00"));
  await f.settle();
  assert.deepEqual(lines(f.container), ["2026. 12. 23.", "00:30:00", "23:30:00"]);
});

test("a session that went past midnight after the list was read still dates the rows of the new day", async t => {
  // The heading keeps the day of the list, 12-23, and the filter hides every row of that day.
  const f = await open(t, [event("a", "search", kst("2026-12-23T23:50:00")), event("b", "load", kst("2026-12-24T00:10:00"))], quiet,
    [], kst("2026-12-23T23:50:00"));
  await f.settle();
  await pick(f.container, "read");
  assert.deepEqual(lines(f.container), ["2026. 12. 24.", "00:10:00"]);
});
