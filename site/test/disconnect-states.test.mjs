// Every cell of the disconnect state table: which screen, which state, what it shows and what comes next.
import assert from "node:assert/strict";
import test from "node:test";
import { consentSchema } from "../../shared/dist/activity-consent.js";
import { contentKinds } from "../../shared/dist/activity-schema.js";
import { act, all, buttonNamed, byTag, loadViews, mount, waitFor } from "./helpers/t10-dom.mjs";

const { ConnectionsWorkspace, DevicesSection } = await loadViews(`
  export { ConnectionsWorkspace } from "./site/src/connections-workspace.ts";
  export { DevicesSection } from "./site/src/dashboard/devices.tsx";`);
const POLL = 5_000, createdAt = 1793870000, deviceId = "device-1", name = "작업실 노트북";
const consent = consentSchema.parse({ mode: "managed-content", version: 1, grantedAtMs: 1, serverProcessingAcknowledged: true,
  scope: { deviceId, projectIds: [`device:${deviceId}`], rootIds: [] }, contentKinds });
const viewports = { desktop: { width: 1448, opens: "panel" }, mobile: { width: 390, opens: "modal" } };

/** A server with one device. `accept` answers the request, `state` is what every later read reports. */
function server(t, { state = null } = {}) {
  const f = { state, posts: 0, reads: 0, readFails: false, accept: () => {
    f.state = "processing";
    return Response.json({ revoked: false, disconnect: "processing" }, { status: 202 });
  } };
  f.device = () => ({ deviceId, createdAt, revokedAt: f.state === "completed" ? createdAt + 60 : null,
    label: name, lastUsedAt: null, ...(f.state === null ? {} : { disconnect: f.state }) });
  t.mock.method(globalThis, "fetch", async path => {
    if (path === `/api/devices/${deviceId}/revoke`) { f.posts++; return f.accept(); }
    assert.equal(path, "/api/dashboard/profiles");
    f.reads++;
    if (f.readFails) return Response.json({ error: "activity_unavailable" }, { status: 503 });
    return Response.json({ schemaVersion: 1, ingestEnabled: true, profiles: [], devices: [{ ...f.device(), consentVersion: 1, consent }] });
  });
  return f;
}
const refuse = f => { f.accept = () => Response.json({ error: "disconnect_not_accepted" }, { status: 503 }); };

async function connections(t, viewport, options) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = server(t, options);
  const previous = Object.fromEntries(["window", "location", "history", "CSS"].map(key => [key, globalThis[key]]));
  const win = new EventTarget();
  win.location = new URL("https://skillar.sh/connections/");
  const navigate = (_state, _title, href) => { globalThis.location = win.location = new URL(href); };
  win.history = { replaceState: navigate, pushState: navigate };
  win.matchMedia = query => {
    const dialog = globalThis.HTMLDialogElement.prototype;
    dialog.show = function () { this.open = true; this.openedAs = "panel"; };
    dialog.showModal = function () { this.open = true; this.openedAs = "modal"; };
    return Object.assign(new EventTarget(), { matches: viewports[viewport].width <= Number(/max-width: (\d+)px/.exec(query)[1]) });
  };
  Object.assign(globalThis, { window: win, location: win.location, history: win.history, CSS: { escape: value => value } });
  const { dom, container } = await mount(t, ConnectionsWorkspace, { model: { phase: "ready", connections: [] },
    operationMessage: "", onUnauthorized: () => assert.fail("unexpected unauthorized response") });
  t.after(() => Object.assign(globalThis, previous));
  const list = () => viewport === "desktop"
    ? byTag(container, "tbody").flatMap(body => byTag(body, "tr")).find(row => row.textContent.includes(name))
    : all(container, node => node.className === "connection-card").find(card => card.textContent.includes(name));
  const detail = () => byTag(container, "dialog")[0];
  const click = label => act(async () => { buttonNamed(container, label)[0].click(); });
  const open = async () => {
    await act(async () => { byTag(list(), "button")[0].click(); });
    assert.equal(detail().openedAs, viewports[viewport].opens);
  };
  await waitFor(dom, list, "the device in the list");
  return { f, container, list, detail, click, open,
    poll: () => act(async () => { t.mock.timers.tick(POLL); }),
    submit: async () => {
      await open();
      await click("기기 연결 해제…");
      await click("연결 해제 확인");
    } };
}
const canSubmit = root => buttonNamed(root, "기기 연결 해제…").length === 1;

for (const [viewport, { opens }] of Object.entries(viewports)) {
  // The open detail is a side panel on a wide screen and a modal on a narrow one; the opposite does not exist.
  for (const screen of ["list", opens]) {
    const cell = state => `disconnect table: ${viewport} ${screen}, ${state}`;
    const start = async (t, options) => {
      const view = await connections(t, viewport, options);
      await view.submit();
      if (screen === "list") await view.click("닫기");
      assert.equal(view.detail() !== undefined, screen !== "list");
      return { ...view, shown: () => (screen === "list" ? view.list() : view.detail()).textContent };
    };

    test(cell("not accepted"), async t => {
      const view = await connections(t, viewport);
      refuse(view.f);
      await view.submit();
      if (screen === "list") await view.click("닫기");
      const shown = (screen === "list" ? view.list() : view.detail()).textContent;
      assert.match(shown, /해제 접수 안 됨/);
      assert.doesNotMatch(shown, /처리 중|확인 재시도|완료/);
      const reads = view.f.reads;
      await view.poll();
      assert.equal(view.f.reads, reads, "nothing was accepted, so there is nothing to follow");
      // Next: submit again, from the detail.
      if (screen === "list") await view.open();
      assert.match(view.detail().textContent, /다시 제출해 주세요/);
      assert.ok(canSubmit(view.detail()));
    });

    test(cell("processing"), async t => {
      const view = await start(t);
      for (let i = 0; i < 3; i++) {
        assert.match(view.shown(), /연결 해제 처리 중/);
        assert.doesNotMatch(view.shown(), /접수 안 됨|제출해 주세요|확인 재시도|완료됐/);
        assert.equal(canSubmit(view.container), false);
        await view.poll();
      }
      assert.equal(view.f.posts, 1);
    });

    test(cell("status read failing"), async t => {
      const view = await start(t);
      view.f.readFails = true;
      for (let i = 0; i < 3; i++) {
        await view.poll();
        assert.match(view.shown(), /연결 해제 처리 중/);
        assert.match(view.shown(), /상태 확인 재시도 중/);
        assert.doesNotMatch(view.shown(), /접수 안 됨|제출해 주세요/);
        assert.equal(canSubmit(view.container), false);
      }
      // Next: nothing to do. The failed reads go away by themselves, then the completion shows.
      view.f.readFails = false;
      await view.poll();
      assert.match(view.shown(), /연결 해제 처리 중/);
      assert.doesNotMatch(view.shown(), /확인 재시도/);
      view.f.state = "completed";
      await view.poll();
      assert.match(view.container.textContent, /연결 해제가 완료됐습니다/);
      assert.equal(view.f.posts, 1);
    });

    test(cell("completed"), async t => {
      const view = await start(t);
      const panel = view.detail();
      view.f.state = "completed";
      await view.poll();
      assert.equal(view.list(), undefined, "a disconnected device leaves the list");
      if (screen === "list") {
        assert.match(view.container.textContent, /기기 ‘작업실 노트북’ 연결 해제가 완료됐습니다/);
      } else {
        assert.equal(view.detail(), panel, "the detail stays open");
        assert.equal(panel.open, true);
        assert.equal(panel.openedAs, opens);
        assert.match(panel.textContent, /작업실 노트북/);
        assert.match(panel.textContent, /연결 해제가 완료됐습니다/);
        assert.doesNotMatch(panel.textContent, /처리 중|활성|찾을 수 없습니다/);
      }
      const reads = view.f.reads;
      await view.poll();
      assert.deepEqual([view.f.posts, view.f.reads], [1, reads]);
    });
  }

  test(`disconnect after a reload: ${viewport} shows the server's state without another request`, async t => {
    const view = await connections(t, viewport, { state: "processing" });
    assert.match(view.list().textContent, /연결 해제 처리 중/);
    await view.open();
    assert.match(view.detail().textContent, /연결 해제 처리 중/);
    assert.equal(canSubmit(view.detail()), false);
    view.f.state = "completed";
    await view.poll();
    assert.match(view.detail().textContent, /연결 해제가 완료됐습니다/);
    assert.equal(view.f.posts, 0);
  });

  for (const accepted of [true, false]) {
    test(`disconnect answer lost: ${viewport} asks the server before advising anything (accepted=${accepted})`, async t => {
      const view = await connections(t, viewport);
      view.f.accept = () => {
        if (accepted) view.f.state = "processing";
        return Response.json({ error: "activity_unavailable" }, { status: 503 });
      };
      await view.submit();
      for (const shown of [view.list(), view.detail()]) {
        assert.match(shown.textContent, /해제 접수 확인 중/);
        assert.doesNotMatch(shown.textContent, /제출해 주세요|접수 안 됨/);
      }
      assert.equal(canSubmit(view.detail()), false);
      await view.poll();
      for (const shown of [view.list(), view.detail()]) {
        assert.match(shown.textContent, accepted ? /연결 해제 처리 중/ : /해제 접수 안 됨/);
      }
      assert.equal(canSubmit(view.detail()), !accepted);
      assert.equal(view.f.posts, 1);
    });
  }
}

async function management(t) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const f = server(t);
  const props = () => ({ devices: [{ ...f.device(), version: 1, consent }], ingestEnabled: true, settled: true, message: "",
    origin: "https://skillar.sh", signal: new AbortController().signal, onUnauthorized: () => assert.fail("unexpected unauthorized response") });
  let changed = 0;
  const first = { ...props(), onChanged() { changed++; } };
  const { container, show } = await mount(t, DevicesSection, first);
  const click = label => act(async () => { buttonNamed(container, label)[0].click(); });
  return { f, container, click, changed: () => changed,
    // The page reloads its devices once a disconnect completes.
    reload: () => show({ ...first, devices: props().devices }),
    poll: () => act(async () => { t.mock.timers.tick(POLL); }),
    card: () => byTag(container, "article")[0]?.textContent,
    submit: async () => { await click("기기 연결 해제…"); await click("연결 해제 확인"); } };
}
const cell = state => `disconnect table: device management card, ${state}`;

test(cell("not accepted"), async t => {
  const view = await management(t);
  refuse(view.f);
  await view.submit();
  assert.match(view.card(), /해제 접수 안 됨/);
  assert.match(view.card(), /다시 제출해 주세요/);
  assert.ok(canSubmit(view.container));
});

test(cell("processing"), async t => {
  const view = await management(t);
  await view.click("기기 연결 해제…");
  assert.match(view.card(), /이미 받은 과거 기록도 아직 집계되지 않았다면 처리하지 않습니다/);
  await view.click("연결 해제 확인");
  await view.poll();
  assert.match(view.card(), /연결 해제 처리 중/);
  assert.doesNotMatch(view.card(), /제출해 주세요|활성/);
  assert.equal(canSubmit(view.container), false);
});

test(cell("status read failing"), async t => {
  const view = await management(t);
  await view.submit();
  view.f.readFails = true;
  await view.poll();
  assert.match(view.card(), /연결 해제 처리 중/);
  assert.match(view.card(), /상태 확인 재시도 중/);
  assert.equal(canSubmit(view.container), false);
  view.f.readFails = false;
  view.f.state = "completed";
  await view.poll();
  assert.match(view.card(), /연결 해제가 완료됐습니다/);
  assert.equal(view.f.posts, 1);
});

test(cell("completed"), async t => {
  const view = await management(t);
  await view.submit();
  view.f.state = "completed";
  await view.poll();
  assert.equal(view.changed(), 1);
  await view.reload();
  assert.match(view.card(), /연결 해제가 완료됐습니다/);
  assert.doesNotMatch(view.card(), /처리 중|활성/);
});

test("a disconnect the server refuses outright names the reason and is not followed", async t => {
  const view = await management(t);
  view.f.accept = () => Response.json({ error: "not_found" }, { status: 404 });
  await view.submit();
  assert.match(view.card(), /이 계정에 더 이상 없습니다/);
  assert.doesNotMatch(view.card(), /접수|제출/);
  await view.poll();
  assert.equal(view.f.reads, 0);
});
