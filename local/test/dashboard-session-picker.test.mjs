import assert from "node:assert/strict";
import test from "node:test";
import { all, loadViews, mount, waitFor } from "../../site/test/helpers/t10-dom.mjs";

const views = await loadViews(`
  export { api, configureApi, ApiError } from "./local/dashboard/api.ts";
  export { SessionsView } from "./local/dashboard/views/sessions.tsx";
`);
const EMPTY = "조건에 맞는 세션이 없습니다";
const ts = Date.UTC(2026, 11, 20);
const row = (id, startedAt, firstPrompt) => ({ id, runtime: "codex", startedAt, firstPrompt, state: "not_used", attribution: "session_id", loaded: [], exposed: [] });
const event = { ts, kind: "prompt", summary: "request", detail: { kind: "prompt", text: "not copied to the list" } };

async function picker(t, { sessions, trace = async () => [event], filter = {} }) {
  views.configureApi({ ...views.api, sessions, trace, stats: async () => ({ lastEventTs: ts }), flows: async () => ({ flows: [] }) });
  const page = await mount(t, views.SessionsView, { route: { view: "trace", sessionId: "opened", filter }, detail: true,
    live: { state: "paused", seq: 0 }, navigate() {}, embedded: true });
  await waitFor(page.dom, () => page.container.textContent.includes("세션 불러오는 중") === false
    && all(page.container, node => node.getAttribute("role") === "listbox").length === 1, "list");
  const options = () => all(page.container, node => node.getAttribute("role") === "option");
  const selected = () => options().filter(node => node.getAttribute("aria-selected") === "true");
  return { ...page, options, selected };
}

test("a session with no start record is listed by its id only", async t => {
  const f = await picker(t, { sessions: async () => [] });
  assert.equal(f.selected().length, 1);
  assert.equal(f.selected()[0].textContent, "✓ opened");
  assert.equal(f.container.textContent.includes(EMPTY), false);
});

test("an automated session the list leaves out is listed, in start order", async t => {
  const rows = [row("newer", ts + 1, "newer request"), row("opened", ts, "automated request"), row("older", ts - 1, "older request")];
  const f = await picker(t, { sessions: async filter => filter.automated === "include" ? rows : [rows[0], rows[2]] });
  assert.deepEqual(f.options().map(node => node.getAttribute("id")), ["session-option-newer", "session-option-opened", "session-option-older"]);
  assert.equal(f.selected()[0].textContent.includes("automated request"), true);
});

test("a session outside the skill filter of the address is listed", async t => {
  const filter = { skill: ["skill://private/00000000-0000-0000-0000-000000000000/"] };
  const f = await picker(t, { filter, sessions: async asked => asked.skill ? [] : [row("opened", ts, "request")] });
  assert.equal(f.selected().length, 1);
  assert.equal(f.container.textContent.includes(EMPTY), false);
});

test("a session the report cannot read is not added", async t => {
  for (const trace of [async () => [], async () => { throw new views.ApiError(0, "report_expired", "x"); }]) {
    const f = await picker(t, { trace, sessions: async () => [] });
    assert.equal(f.options().length, 0);
    assert.equal(f.container.textContent.includes(EMPTY), true);
  }
});

test("a listed session costs no extra request", async t => {
  let asked = 0, traced = 0;
  const f = await picker(t, { sessions: async () => { asked++; return [row("opened", ts, "request")]; }, trace: async () => { traced++; return []; } });
  assert.equal(f.selected().length, 1);
  assert.deepEqual([asked, traced], [1, 0]);
});
