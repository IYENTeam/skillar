import assert from "node:assert/strict";
import test from "node:test";
import { act, all, buttonNamed, byTag, choose, FakeEvent, h, loadViews, mount, waitFor } from "./helpers/t10-dom.mjs";
import { installFakeDom } from "./helpers/fake-dom.mjs";

const { connectionRows, ConnectionsWorkspace } = await loadViews('export { connectionRows, ConnectionsWorkspace } from "./site/src/connections-workspace.ts";');
const now = 1793870000;
const mcp = { connectionId: "test", name: "test", kind: "pat", createdAt: now - 10, expiresAt: now + 10,
  revokedAt: null, scopes: ["skills:read"], recordActivity: false };
const device = { deviceId: "test", createdAt: now - 20, revokedAt: null, version: 1, consent: { mode: "local-only" }, label: null, lastUsedAt: null };

test("device and MCP identifiers cannot collide in a combined connection table", () => {
  // Given
  const model = { connections: [mcp] };
  // When
  const rows = connectionRows(model, [device], now);
  // Then
  assert.equal(new Set(rows.map(row => row.id)).size, 2);
  assert.equal(rows[0].device, device);
  assert.equal(rows[1].mcp, mcp);
});

test("combined connection status uses expiry and revocation without inventing online state", () => {
  // Given
  const connections = [mcp, { ...mcp, connectionId: "expired", expiresAt: now },
    { ...mcp, connectionId: "revoked", revokedAt: now - 1 }];
  // When
  const rows = connectionRows({ connections }, [{ ...device, revokedAt: now - 1 }], now);
  // Then
  assert.equal(rows[0].status, rows[3].status);
  assert.notEqual(rows[1].status, rows[2].status);
  assert.notEqual(rows[2].status, rows[3].status);
  assert.equal(rows[2].created, mcp.createdAt);
});

test("switching devices clears the previous consent draft and revoke confirmation", async t => {
  // Given: both devices have the same consent version, so version alone cannot isolate their drafts.
  const devices = ["device-a", "device-b"].map(deviceId => ({
    deviceId, createdAt: device.createdAt, revokedAt: null, consentVersion: 1, consent: device.consent,
    // 기기 이름: B는 저장된 label이 있고 A는 없다(없으면 "이름 없음 · id 앞6").
    label: deviceId === "device-b" ? "작업실 맥북" : null, lastUsedAt: null,
  }));
  const calls = [];
  t.mock.method(globalThis, "fetch", async (path, init) => {
    calls.push({ path, method: init.method });
    return Response.json({ schemaVersion: 1, devices, profiles: [], ingestEnabled: true });
  });
  const previous = Object.fromEntries(["window", "location", "history", "CSS", "HTMLElement"]
    .map(key => [key, globalThis[key]]));
  const win = new EventTarget();
  win.location = new URL("https://skillar.sh/connections/");
  win.history = { pushState: (_state, _title, href) => { globalThis.location = win.location = new URL(href); } };
  win.matchMedia = () => Object.assign(new EventTarget(), { matches: false });
  const prototype = Object.getPrototypeOf(installFakeDom().body);
  prototype.close = function () { this.open = false; };
  prototype.show = function () { this.open = true; };
  Object.assign(globalThis, { window: win, location: win.location, history: win.history,
    CSS: { escape: value => value }, HTMLElement: prototype.constructor });
  function Fixture(props) {
    document.querySelector = selector => all(document.body, node =>
      selector === `.connection-row[data-id="${node.getAttribute("data-id")}"]`)[0] ?? null;
    return h(ConnectionsWorkspace, props);
  }
  const { dom, container } = await mount(t, Fixture, {
    model: { connections: [] }, operationMessage: "", onUnauthorized: () => assert.fail("unexpected unauthorized response"),
  });
  t.after(() => {
    Object.assign(globalThis, previous);
    delete prototype.close;
    delete prototype.show;
  });
  const row = id => all(container, node => node.getAttribute("data-id") === `device:${id}` && node.localName === "button")[0];
  await waitFor(dom, () => row("device-b"), "both device rows");
  await act(() => row("device-a").click());
  const consent = all(container, node => node.getAttribute("class") === "device__consent")[0];
  consent.open = true;
  await choose(byTag(consent, "input").find(field => field.value === "managed-content"));
  const processing = byTag(consent, "input").filter(field => field.type === "checkbox").at(-1);
  await choose(processing);
  await act(() => buttonNamed(container, "기기 연결 해제…")[0].click());
  assert.equal(buttonNamed(container, "연결 해제 확인").length, 1);
  assert.equal(processing.checked, true);
  // When: select B directly while A's draft and destructive confirmation are still open.
  await act(() => row("device-b").click());
  // Then: B starts with only its own stored consent and requires a fresh disconnect request.
  assert.equal(all(container, node => node.id === "connection-peek-title")[0].textContent, "작업실 맥북");
  const nextConsent = all(container, node => node.getAttribute("class") === "device__consent")[0];
  assert.deepEqual({
    modes: byTag(nextConsent, "input").filter(field => field.type === "radio" && field.checked).map(field => field.value),
    confirming: buttonNamed(container, "연결 해제 확인").length,
    revoke: buttonNamed(container, "기기 연결 해제…").length,
    consentOpen: Boolean(nextConsent.open),
    contentChoices: byTag(nextConsent, "input").filter(field => field.type === "checkbox" && field.checked).length,
  }, { modes: ["local-only"], confirming: 0, revoke: 1, consentOpen: false, contentChoices: 0 });
  assert.deepEqual(calls, [{ path: "/api/dashboard/profiles", method: "GET" }]);
});

async function workspaceFixture(t, { mobile = false, query = "", response, phase = "ready", connection = {}, shelf, activity } = {}) {
  const previous = Object.fromEntries(["window", "location", "history"].map(key => [key, globalThis[key]]));
  const win = new EventTarget();
  win.location = new URL(`https://skillar.sh/connections/${query}`);
  const navigate = (_state, _title, href) => { globalThis.location = win.location = new URL(href); };
  win.history = { replaceState: navigate, pushState: navigate };
  win.matchMedia = () => {
    // Called by the panel just before it opens: record how, on the document that is mounted by then.
    const dialog = globalThis.HTMLDialogElement.prototype;
    dialog.show = function () { this.open = true; this.openedAs = "panel"; };
    dialog.showModal = function () { this.open = true; this.openedAs = "modal"; };
    return Object.assign(new EventTarget(), { matches: mobile });
  };
  Object.assign(globalThis, { window: win, location: win.location, history: win.history });
  const connections = [
    { ...mcp, connectionId: "active", expiresAt: 4102444800, ...connection },
    { ...mcp, connectionId: "revoked", revokedAt: now, expiresAt: 4102444800 },
    { ...mcp, connectionId: "expired", expiresAt: 1 },
  ];
  t.mock.method(globalThis, "fetch", async (path, init) => {
    if (path === "/api/mcp/skill-shelf") return shelf(path, init);
    if (path === "/api/skills") return Response.json({ revision: 0, skills: [] });
    if (activity) return activity(path, init);
    assert.equal(path, "/api/dashboard/profiles");
    return response ?? Response.json({ schemaVersion: 1, ingestEnabled: true, profiles: [],
      devices: [{ deviceId: device.deviceId, createdAt: device.createdAt, revokedAt: null,
        consent: device.consent, consentVersion: 1 }],
    });
  });
  const props = { model: { phase, connections }, operationMessage: "",
    onUnauthorized: () => assert.fail("unexpected unauthorized response") };
  const mounted = await mount(t, ConnectionsWorkspace, props);
  t.after(() => Object.assign(globalThis, previous));
  return { ...mounted, win, props,
    rows: () => byTag(mounted.container, "tbody").flatMap(body => byTag(body, "tr")),
    restore: async url => act(() => {
      navigate(null, "", url);
      win.dispatchEvent(new Event("popstate"));
    }),
  };
}

test("connections show the accepted disconnect in both lists and the detail until it completes", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const css = globalThis.CSS;
  globalThis.CSS = { escape: value => value };
  const prototype = Object.getPrototypeOf(installFakeDom().body);
  prototype.close = function () { this.open = false; };
  prototype.show = function () { this.open = true; };
  t.after(() => {
    globalThis.CSS = css;
    delete prototype.close;
    delete prototype.show;
  });
  let posts = 0, reads = 0;
  const fixture = await workspaceFixture(t, { query: "?connection=device%3Atest", activity: async (path, init) => {
    if (path === "/api/devices/test/revoke") {
      assert.equal(init.method, "POST");
      posts++;
      return Response.json({ revoked: false, state: "pending" }, { status: 202 });
    }
    if (path === "/api/devices") {
      reads++;
      if (reads === 1) return Response.json({ error: "activity_unavailable" }, { status: 503 });
      return Response.json({ devices: [{ ...device, revokedAt: now }] });
    }
    assert.equal(path, "/api/dashboard/profiles");
    return Response.json({ schemaVersion: 1, ingestEnabled: true, profiles: [],
      devices: reads < 2 ? [{ deviceId: device.deviceId, createdAt: device.createdAt,
        revokedAt: null, consent: device.consent, consentVersion: 1 }] : [],
    });
  } });
  const mobileCard = () => all(fixture.container, node => node.getAttribute("class") === "connection-card")
    .find(node => node.textContent.includes("이름 없음 · test"));
  const desktopRow = () => fixture.rows().find(row => row.textContent.includes("이름 없음 · test"));
  const detail = () => byTag(fixture.container, "dialog")[0];
  await waitFor(fixture.dom, () => buttonNamed(fixture.container, "기기 연결 해제…")[0], "selected device detail");
  await act(() => buttonNamed(fixture.container, "기기 연결 해제…")[0].click());
  await act(() => buttonNamed(fixture.container, "연결 해제 확인")[0].click());
  const assertPending = () => {
    for (const view of [desktopRow(), mobileCard(), detail()]) {
      assert.match(view.textContent, /연결 해제 처리 중/);
      assert.doesNotMatch(view.textContent, /활성/);
    }
    assert.equal(buttonNamed(fixture.container, "연결 해제 확인").length, 0);
  };
  assertPending();
  await act(async () => { t.mock.timers.tick(5_000); });
  assertPending();
  await act(async () => { t.mock.timers.tick(5_000); });
  assert.match(fixture.container.textContent, /연결 해제가 완료됐습니다/);
  assert.equal(desktopRow(), undefined);
  assert.equal(mobileCard(), undefined);
  assert.doesNotMatch(fixture.container.textContent, /연결 해제 처리 중/);
  assert.deepEqual({ posts, reads }, { posts: 1, reads: 2 });
});

test("a disconnect that completes while the mobile detail is open is confirmed inside that detail", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const css = globalThis.CSS;
  globalThis.CSS = { escape: value => value };
  t.after(() => { globalThis.CSS = css; });
  let done = false;
  const saved = () => ({ deviceId: device.deviceId, createdAt: device.createdAt, revokedAt: done ? now : null });
  const fixture = await workspaceFixture(t, { mobile: true, query: "?connection=device%3Atest", activity: async path => {
    if (path === "/api/devices/test/revoke") return Response.json({ revoked: false, state: "pending" }, { status: 202 });
    if (path === "/api/devices") return Response.json({ devices: [{ ...device, ...saved() }] });
    return Response.json({ schemaVersion: 1, ingestEnabled: true, profiles: [],
      devices: [{ ...saved(), consent: device.consent, consentVersion: 1 }] });
  } });
  const detail = () => byTag(fixture.container, "dialog")[0];
  await waitFor(fixture.dom, () => buttonNamed(fixture.container, "기기 연결 해제…")[0], "selected device detail");
  assert.equal(detail().openedAs, "modal");
  await act(() => buttonNamed(detail(), "기기 연결 해제…")[0].click());
  await act(() => buttonNamed(detail(), "연결 해제 확인")[0].click());
  assert.match(detail().textContent, /연결 해제 처리 중/);
  done = true;
  await act(async () => { t.mock.timers.tick(5_000); });
  assert.equal(detail()?.open, true);
  assert.match(detail().textContent, /연결 해제가 완료됐습니다/);
  assert.doesNotMatch(detail().textContent, /찾을 수 없습니다|처리 중|활성/);
});

test("an open OAuth detail switches to expiry guidance without user input", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: now * 1000 });
  const css = globalThis.CSS;
  globalThis.CSS = { escape: value => value };
  const prototype = Object.getPrototypeOf(installFakeDom().body);
  prototype.close = function () { this.open = false; };
  prototype.show = function () { this.open = true; };
  t.after(() => {
    globalThis.CSS = css;
    delete prototype.close;
    delete prototype.show;
  });
  const calls = [];
  const skillId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
  const connectionId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
  const fixture = await workspaceFixture(t, { query: `?assign=1&connection=${connectionId}`,
    connection: { connectionId, kind: "oauth", expiresAt: now + 1 }, shelf: (_path, init) => {
      calls.push(init.method);
      return Response.json({ skills: [{ skillId }], assignments: [{ connectionId, skillId, digest: "a".repeat(64) }] });
    },
  });
  assert.equal(buttonNamed(fixture.container, "배정 해제").length, 1);
  await act(() => t.mock.timers.tick(1000));
  assert.match(fixture.container.textContent, /만료되어 스킬을 배정하거나 해제할 수 없습니다/);
  assert.equal(buttonNamed(fixture.container, "배정 해제").length, 0);
  for (const [label, href] of [["활성 연결 목록 보기", "/connections/?assign=1"], ["재연결 안내 보기", "/#connect"]]) {
    assert.equal(byTag(fixture.container, "a").find(node => node.textContent === label)?.getAttribute("href"), href);
  }
  assert.deepEqual(calls, ["GET"]);
});

test("revoked connections never appear, and there is no revoked toggle (inbox86)", async t => {
  // 해제된 기기·토큰은 화면에 보이지 않는다. 서버 응답은 그대로 두고 목록에서만 숨긴다.
  // Given
  const fixture = await workspaceFixture(t);
  await waitFor(fixture.dom, () => fixture.rows().length === 2, "active rows");
  assert.deepEqual(fixture.rows().map(row => byTag(row, "button")[0].getAttribute("data-id")), ["active", "device:test"]);
  assert.equal(all(fixture.container, node => node.id === "connections-show-revoked").length, 0);
  // When: even a legacy ?revoked=1 link cannot bring revoked rows back
  await fixture.restore("https://skillar.sh/connections/?revoked=1&status=%ED%95%B4%EC%A0%9C%EB%90%A8");
  // Then
  assert.equal(fixture.rows().some(row => byTag(row, "button")[0]?.getAttribute("data-id") === "revoked"), false);
});

test("explicit cleared and selected status facets survive URL restoration", async t => {
  // Given
  const fixture = await workspaceFixture(t, { query: "?status=all&kind=기기&q=test&sort=name&direction=ascending" });
  await waitFor(fixture.dom, () => fixture.rows().length === 1, "filtered device");
  // When: 해제됨 is no longer a selectable status, so it reads as cleared; sort still restores
  await fixture.restore("https://skillar.sh/connections/?status=%EB%A7%8C%EB%A3%8C&sort=name&direction=ascending");
  // Then
  assert.equal(fixture.rows().length, 1);
  assert.equal(byTag(fixture.rows()[0], "button")[0].getAttribute("data-id"), "expired");
  assert.equal(byTag(fixture.container, "th")[0].getAttribute("aria-sort"), "ascending");
});

test("connection counts wait for a pending device list", async t => {
  // Given
  const pending = Promise.withResolvers();
  const fixture = await workspaceFixture(t, { response: pending.promise });
  assert.equal(byTag(fixture.container, "caption").length, 0);
  assert.equal(fixture.rows().length, 0);
  // When
  await act(() => pending.resolve(Response.json({
    schemaVersion: 1, ingestEnabled: true, profiles: [],
    devices: [{ deviceId: device.deviceId, createdAt: device.createdAt, revokedAt: null,
      consent: device.consent, consentVersion: 1 }],
  })));
  await waitFor(fixture.dom, () => fixture.rows().length === 2, "settled combined rows");
  // Then
  assert.equal(byTag(fixture.container, "caption").length, 1);
  assert.equal(fixture.rows().length, 2);
});

test("connection counts remain hidden while the MCP list reloads", async t => {
  // Given
  const fixture = await workspaceFixture(t, { phase: "loading" });
  assert.equal(byTag(fixture.container, "caption").length, 0);
  // When
  await fixture.show({ ...fixture.props, model: { ...fixture.props.model, phase: "ready" } });
  await waitFor(fixture.dom, () => fixture.rows().length === 2, "both settled lists");
  // Then
  assert.equal(byTag(fixture.container, "caption").length, 1);
});

test("the cards keep the order of the table, by default and after a sort", async t => {
  // Given: the server sends the devices first, but the token connection is newer
  const fixture = await workspaceFixture(t);
  await waitFor(fixture.dom, () => fixture.rows().length === 2, "active rows");
  const table = () => fixture.rows().map(row => byTag(row, "button")[0].getAttribute("data-id"));
  const cards = () => all(fixture.container, node => node.className === "connection-card")
    .map(card => byTag(card, "button")[0].getAttribute("data-id"));
  // Then
  assert.deepEqual(cards(), ["active", "device:test"]);
  for (const direction of ["ascending", "descending"]) for (const sort of ["name", "created"]) {
    await fixture.restore(`https://skillar.sh/connections/?sort=${sort}&direction=${direction}`);
    assert.deepEqual(cards(), table(), `${sort} ${direction}`);
  }
});
