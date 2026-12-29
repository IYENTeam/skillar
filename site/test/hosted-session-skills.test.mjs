import assert from "node:assert/strict";
import test from "node:test";
import { byTag, loadViews, mount, waitFor } from "./helpers/t10-dom.mjs";

const { HostedSessionsView, configureHostedSources } = await loadViews(
  'export { HostedSessionsView, configureHostedSources } from "./local/dashboard/views/hosted-sessions.tsx";');

const id = n => `${String(n).repeat(8)}-1111-4111-8111-111111111111`;
const uri = n => `skill://private/${id(n)}/${"a".repeat(64)}/SKILL.md`;

test("session row shows two read skills as chips, counts the rest and keeps every name in its title", async t => {
  const skills = [1, 2, 3].map(n => ({ skillId: uri(n), digest: "a".repeat(64), firstReadMs: 1, reads: 1 }));
  const session = { sessionId: "s1", startedMs: null, firstEventMs: 1, lastEventMs: Date.now(), events: 3, searches: 0, reads: 3, runtime: null, skills };
  t.mock.method(globalThis, "fetch", async () => Response.json({ skills: [1, 2, 3].map(n => ({ skillId: id(n), name: `skill-${n}` })) }));
  globalThis.history ??= { replaceState() {} };
  configureHostedSources({ select() {}, sources: [{ key: "a", label: "Mac", index: {
    list: async () => ({ sessions: [session], nextCursor: null, rowsRead: null }),
    count: async () => ({ total: 1, rowsRead: null }),
    filterOptions: async () => ({ runtimes: [], rowsRead: null }),
  } }] });
  t.after(() => configureHostedSources(undefined));
  const { container, dom } = await mount(t, HostedSessionsView, { route: { view: "sessions", filter: {} }, navigate() {} });
  const cell = () => byTag(container, "td").find(node => node.getAttribute("data-label") === "읽은 스킬");
  await waitFor(dom, () => cell()?.textContent === "skill-1skill-2+1", "two read skills and the rest");
  assert.equal(byTag(cell(), "span")[0].getAttribute("title"), "skill-1, skill-2, skill-3");
});
