import assert from "node:assert/strict";
import test from "node:test";
import { act, all, byTag, choose, input, loadViews, mount, waitFor } from "./helpers/t10-dom.mjs";

const { HostedSessionsView, configureHostedSources } = await loadViews(
  'export { HostedSessionsView, configureHostedSources } from "./local/dashboard/views/hosted-sessions.tsx";');
const SKILL = "12345678-1234-4123-8123-123456789abc", GONE = "87654321-1234-4123-8123-123456789abc";
const event = (entityKey, kind = "search", timestampMs = 1000) => ({ entityKey, kind, timestampMs });
const search = (entityKey, value) => ({ entityKey, state: "ok", detail: { kind: "search", value } });
const read = (entityKey, skillUri, kind = "load", value = null) => ({ entityKey, state: "ok", detail: { kind, value }, ...(skillUri ? { skillUri } : {}) });

/** The session detail over a fake index; `answer(keys, n)` decides the nth details reply. */
async function open(t, events, answer) {
  const asked = [], selected = [];
  t.mock.method(globalThis, "fetch", async () => Response.json({ skills: [{ skillId: SKILL, name: "릴리스 노트" }] }));
  const index = {
    list: async () => ({ sessions: [], nextCursor: null, rowsRead: 0 }), count: async () => ({ total: 0, rowsRead: 0 }),
    filterOptions: async () => ({ runtimes: [], rowsRead: 0 }),
    events: async () => ({ events, nextCursor: null, rowsRead: 0 }),
    eventDetail: async selection => { selected.push(selection); return { detail: null }; },
    eventDetails: async (sessionId, wanted, signal) => {
      assert.equal(sessionId, "session-1");
      const keys = wanted.map(item => item.entityKey);
      asked.push(keys);
      return { schemaVersion: 1, events: await answer(keys, asked.length, signal) };
    },
  };
  configureHostedSources({ sources: [{ key: "a", label: "기기", index }], select() {} });
  t.after(() => configureHostedSources(undefined));
  const { container, dom } = await mount(t, HostedSessionsView, { route: { view: "sessions", filter: {}, peek: "a/session-1" }, navigate() {} });
  const rows = () => byTag(container, "li").map(item => byTag(item, "span").find(span => span.className === "hs-event-text")?.textContent);
  await waitFor(dom, () => rows().length === events.length, "timeline rows");
  return { asked, selected, container, dom, rows, settle: () => act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); }) };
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

test("rows are on screen before their details, and a failed request leaves them as they were", async t => {
  let fail;
  const f = await open(t, [event("a"), event("b", "load")], () => new Promise((_, reject) => { fail = reject; }));
  const before = byTag(f.container, "ol")[0].textContent;
  assert.match(before, /스킬 검색.*스킬 읽기/);
  await waitFor(f.dom, () => fail !== undefined, "details request");
  fail(new Error("offline"));
  await f.settle();
  assert.equal(byTag(f.container, "ol")[0].textContent, before);
  assert.equal(all(f.container, node => node.getAttribute?.("role") === "alert").length, 0);
  assert.equal(f.asked.length, 1);
});

test("details come fifty at a time, only for the rows shown, and a failed page does not stop the next", async t => {
  const events = Array.from({ length: 120 }, (_, n) => event(`e${n}`, n % 2 === 0 ? "search" : "load", n));
  const answer = (keys, n) => { if (n === 2) throw new Error("offline"); return keys.map(key => search(key, `text ${key}`)); };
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
