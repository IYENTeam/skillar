import assert from "node:assert/strict";
import { test } from "node:test";
import { loadViews, mount, waitFor } from "../../site/test/helpers/t10-dom.mjs";
import { change, cloudHarness, frame, ready, replay, reportWire } from "./cloud-events-harness.test.mjs";

const profile = runtimeSequence => Response.json({ schemaVersion: 1, ingestEnabled: true, devices: [], profiles: [
  { deviceId: "fixture-device", sourceDomain: "fixture-source", sourceSequence: 1, journalThrough: 1, runtimeSequence, capturedAtMs: 1, receivedAtMs: 1, availability: "ready" }] });
const kind = call => JSON.parse(call.init.body).query.kind;
const settle = () => new Promise(resolve => setTimeout(resolve, 20));
/** Answers one report request, and its result, at the given runtime revision. */
async function answer(h, call, payload, runtimeSequence = 1) {
  const wire = reportWire(payload, { sequence: 1, journalThrough: 1, runtimeSequence });
  call.resolve(Response.json(wire.status));
  for (const _part of wire.parts) {
    const part = await h.fetches.result.take();
    part.resolve(Response.json(wire.parts[JSON.parse(part.init.body).part]));
  }
}

test("the same query in flight is sent once and asked again after it ended", async () => {
  const h = cloudHarness();
  const both = [h.api.stats(), h.api.stats({})];
  const call = await h.fetches.query.take();
  await settle();
  assert.equal(h.fetches.query.size, 0);
  await answer(h, call, { sessions: 1 });
  const [first, second] = await Promise.all(both);
  assert.deepEqual(first, second);
  // A failure is not kept either.
  const failed = h.api.stats();
  (await h.fetches.query.take()).resolve(new Response(null, { status: 503 }));
  await assert.rejects(failed);
  const retried = h.api.stats();
  await answer(h, await h.fetches.query.take(), { sessions: 2 });
  assert.deepEqual(await retried, { sessions: 2 });
  h.api.dispose();
});

for (const [name, head, refreshed] of [["unchanged", 1, 0], ["changed", 2, 1]]) {
  test(`the first head read asks for reports again only when the source changed: ${name}`, async () => {
    const h = cloudHarness(), sub = h.subscribe(), stats = h.api.stats();
    const call = await h.fetches.query.take();
    (await h.fetches.changes.take()).resolve(Response.json(replay({ head: 4 })));
    ready(await h.sockets.take(), h.scheduler.now() + 300_000);
    await settle();
    assert.equal(sub.refresh.size, 0);
    await answer(h, call, { sessions: 1 });
    await stats;
    const check = await h.fetches.other.take();
    assert.equal(check.path, "/api/dashboard/profiles");
    check.resolve(profile(head));
    await settle();
    assert.equal(sub.refresh.size, refreshed);
    h.api.dispose();
  });
}

for (const [name, head, refreshed] of [["unchanged", 1, 0], ["changed", 2, 1]]) {
  test(`a first head read that arrives after the reports is compared with them too: ${name}`, async () => {
    const h = cloudHarness(), sub = h.subscribe(), stats = h.api.stats();
    await answer(h, await h.fetches.query.take(), { sessions: 1 });
    await stats;
    (await h.fetches.changes.take()).resolve(Response.json(replay({ head: 4 })));
    ready(await h.sockets.take(), h.scheduler.now() + 300_000);
    (await h.fetches.other.take()).resolve(profile(head));
    await settle();
    assert.equal(sub.refresh.size, refreshed);
    h.api.dispose();
  });
}

for (const [error, refreshed] of [["runtime_missing", 1], ["report_expired", 0], ["report_pressure", 0]]) {
  test(`the first head read asks again after a failure that may pass: ${error}`, async () => {
    const h = cloudHarness(), sub = h.subscribe(), failed = h.api.stats();
    const wire = reportWire({}, { sequence: 1, journalThrough: 1, runtimeSequence: 1 });
    (await h.fetches.query.take()).resolve(Response.json({ ...wire.status, state: "failed", error, result: null }));
    await assert.rejects(failed, { code: error });
    (await h.fetches.changes.take()).resolve(Response.json(replay({ head: 4 })));
    ready(await h.sockets.take(), h.scheduler.now() + 300_000);
    (await h.fetches.other.take()).resolve(profile(1));
    await settle();
    assert.equal(sub.refresh.size, refreshed);
    h.api.dispose();
  });
}

test("a rebuild starts new requests, and an old one that ends leaves them shared", async () => {
  const h = cloudHarness();
  const old = h.api.stats(), first = await h.fetches.query.take();
  h.api.refresh();
  const renewed = h.api.stats();
  await settle();
  assert.equal(h.fetches.query.size, 1);
  const second = await h.fetches.query.take();
  await answer(h, first, { sessions: 1 });
  assert.deepEqual(await old, { sessions: 1 });
  const joined = h.api.stats();
  await settle();
  assert.equal(h.fetches.query.size, 0);
  await answer(h, second, { sessions: 2 });
  assert.deepEqual(await Promise.all([renewed, joined]), [{ sessions: 2 }, { sessions: 2 }]);
  h.api.dispose();
});

test("a change during a report waits for it, then refreshes without asking for the head", async () => {
  const h = cloudHarness(), sub = h.subscribe();
  (await h.fetches.changes.take()).resolve(Response.json(replay({ head: 4 })));
  const socket = await h.sockets.take();
  ready(socket, h.scheduler.now() + 300_000);
  await sub.refresh.take();
  const trace = h.api.trace("s"), call = await h.fetches.query.take();
  frame(socket, change(1, 5));
  await settle();
  assert.deepEqual([h.fetches.query.size, sub.refresh.size], [0, 0]);
  await answer(h, call, []);
  assert.deepEqual(await trace, []);
  const requery = await h.fetches.query.take();
  assert.equal(kind(requery), "sessions");
  await answer(h, requery, [], 2);
  await sub.refresh.take();
  assert.equal(h.fetches.other.size, 0);
  h.api.dispose();
});

test("opening a session sends every distinct query once", async t => {
  const views = await loadViews(`
    export { App } from "./local/dashboard/main.tsx";
    export { configureApi } from "./local/dashboard/api.ts";
  `);
  const h = cloudHarness();
  t.after(() => h.api.dispose());
  views.configureApi(h.api);
  // What the embedded page measures; no layout matters here.
  const stubs = { ResizeObserver: class { observe() {} disconnect() {} }, MutationObserver: class { observe() {} disconnect() {} },
    getComputedStyle: () => ({ getPropertyValue: () => "0" }) };
  const saved = Object.fromEntries(Object.keys(stubs).map(name => [name, globalThis[name]]));
  Object.assign(globalThis, stubs);
  t.after(() => Object.assign(globalThis, saved));
  const previous = globalThis.location;
  globalThis.location = new URL("https://dashboard.example/#/sessions/s1");
  t.after(() => { globalThis.location = previous; });
  const { dom } = await mount(t, views.App, { embedded: true });
  await waitFor(dom, () => h.fetches.query.size >= 5, "requests");
  (await h.fetches.changes.take()).resolve(Response.json(replay({ head: 4 })));
  ready(await h.sockets.take(), h.scheduler.now() + 300_000);
  await new Promise(resolve => setTimeout(resolve, 400));
  const kinds = [];
  while (h.fetches.query.size > 0) kinds.push(kind(await h.fetches.query.take()));
  assert.deepEqual(kinds.sort(), ["flows", "session-report", "sessions", "stats", "trace"]);
});
