import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { build } from "esbuild";
import { fakeClock } from "./helpers/fake-clock.mjs";
import { importBundle } from "./helpers/import-bundle.mjs";

const bundled = await build({
  entryPoints: [new URL("../dashboard/cloud.ts", import.meta.url).pathname],
  bundle: true, write: false, format: "esm", platform: "browser", target: "es2022",
});
const { createCloudApi } = await importBundle(bundled.outputFiles[0].text);
const profile = { deviceId: "fixture-device", sourceDomain: "fixture-source" };
const jobId = "11223344-1122-4122-8122-112233445566";
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const revision = { sequence: 2, journalThrough: 3, runtimeSequence: 1 };
function wire(payload = [], raw) {
  const bytes = raw ?? Buffer.from(JSON.stringify({
    generatedAt: 100, inputRevision: revision, analysisVersion: 1,
    coverage: { complete: true, fromMs: 0, toMs: 200 }, sourceCapturedAt: 90,
    sourceReceivedAt: 95, pending: false, payload,
  }));
  const unicode = bytes.indexOf(Buffer.from("한"));
  const split = unicode < 0 ? 17 : unicode + 1;
  const chunks = [bytes.subarray(0, split), bytes.subarray(split)];
  return {
    status: {
      schemaVersion: 1, jobId, state: "complete", generatedAt: 100, sourceCapturedAt: 90,
      sourceReceivedAt: 95, inputRevision: { ...revision }, analysisVersion: 1, stale: true,
      pending: false, error: null, result: { parts: 2, bytes: bytes.length, hash: digest(bytes) },
    },
    parts: chunks.map((chunk, index) => ({ index, bytes: chunk.length, hash: digest(chunk), body: chunk.toString("base64") })),
  };
}
const json = (value, status = 200) => new Response(JSON.stringify(value), { status });

test("overview and no-read session requests send the same event window", async () => {
  const calls = [];
  const activityWindow = { fromMs: 100, toMs: 200 };
  const totals = {
    schemaVersion: 1, sessions: 3, searches: 3, reads: 3, searchWithoutRead: 1,
    trend: [{ day: 0, searches: 3, reads: 3 }],
  };
  const api = createCloudApi(profile, {
    onUnauthorized: () => assert.fail("unexpected unauthorized response"),
    fetch: async (path, init) => {
      const { requestId, ...body } = JSON.parse(init.body);
      assert.match(requestId, /^[\da-f-]{36}$/i);
      calls.push({ path, body });
      if (path === "/api/dashboard/overview") return json(totals);
      if (path === "/api/dashboard/sessions/count") return json({ schemaVersion: 1, total: 1, rowsRead: null });
      return json({ schemaVersion: 1, sessions: [], nextCursor: null, rowsRead: null });
    },
  });
  try {
    assert.deepEqual(await api.overview(activityWindow), totals);
    const filter = { activityWindow, searchWithoutRead: true };
    assert.equal((await api.sessionIndex.count(filter)).total, totals.searchWithoutRead);
    await api.sessionIndex.list(filter);
    assert.deepEqual(calls, [
      { path: "/api/dashboard/overview", body: { profile, activityWindow } },
      { path: "/api/dashboard/sessions/count", body: { profile, ...filter } },
      { path: "/api/dashboard/sessions", body: { profile, ...filter } },
    ]);
  } finally { api.dispose(); }
});
function harness(result = wire(), overrides = {}) {
  const requests = [];
  const reports = [];
  const fetch = async (path, init) => {
    requests.push({ path, init, body: JSON.parse(init.body) });
    if (path.endsWith("/result")) return json(result.parts[JSON.parse(init.body).part]);
    return json(result.status);
  };
  const api = createCloudApi(profile, { fetch, onUnauthorized() {}, onReport: (r) => reports.push(r), ...overrides });
  return { api, requests, reports };
}

test("maps every dashboard report read to the actual wire and unwraps payload", async () => {
  // Given
  const { api, requests, reports } = harness(wire(["한글"]));
  const calls = [
    [() => api.sessions({ q: "query" }), { kind: "sessions", filter: { q: "query" } }],
    [() => api.trace("s"), { kind: "trace", sessionId: "s" }],
    [() => api.flow({}), { kind: "flow", filter: {}, unit: "first_load", top: 20 }],
    [() => api.flows(), { kind: "flows", limit: 20, automated: "exclude" }],
    [() => api.flowReport("f"), { kind: "flow-report", flowId: "f", limit: 100, automated: "exclude" }],
    [() => api.workflowVersions("w"), { kind: "workflow-versions", name: "w" }],
    [() => api.skillReport("s"), { kind: "session-report", sessionId: "s", automated: "exclude" }],
    [() => api.heatmap({}, { tz: "UTC", bucket: 4 }), { kind: "heatmap", filter: {}, tz: "UTC", weekStart: 1, bucketHours: 4 }],
    [() => api.skillWeek({}), { kind: "skill-week", filter: {} }],
    [() => api.stats(), { kind: "stats", filter: {} }],
    [() => api.skills(), { kind: "skills" }],
  ];
  // When / Then
  for (const [call, query] of calls) {
    assert.deepEqual(await call(), ["한글"]);
    const submitted = requests.at(-3);
    assert.equal(submitted.path, "/api/dashboard/query");
    assert.deepEqual(submitted.body.profile, profile);
    assert.deepEqual(submitted.body.query, query);
    assert.match(submitted.body.requestId, /^[a-f0-9-]{36}$/);
    assert.equal(submitted.init.credentials, "same-origin");
    assert.equal(submitted.init.cache, "no-store");
    assert.equal(submitted.init.method, "POST");
    assert.deepEqual(requests.at(-1).body, { profile, jobId, part: 1 });
  }
  assert.equal(reports.length, calls.length);
  assert.equal(reports[0].stale, true);
  api.dispose();
});

test("polls queued and running states only after controlled scheduler release", async () => {
  // Given
  const result = wire();
  const gates = [Promise.withResolvers(), Promise.withResolvers()];
  const entered = [Promise.withResolvers(), Promise.withResolvers()];
  let waits = 0, statuses = 0;
  const { api, requests, reports } = harness(result, {
    wait: () => { const i = waits++; entered[i].resolve(); return gates[i].promise; },
    fetch: async (path, init) => {
      requests.push({ path, body: JSON.parse(init.body) });
      if (path.endsWith("/result")) return json(result.parts[JSON.parse(init.body).part]);
      const state = ["queued", "running", "complete"][statuses++];
      return json({ ...result.status, state, pending: state !== "complete", result: state === "complete" ? result.status.result : null });
    },
  });
  // When
  const pending = api.sessions({});
  await entered[0].promise;
  assert.equal(statuses, 1);
  gates[0].resolve();
  await entered[1].promise;
  assert.equal(statuses, 2);
  gates[1].resolve();
  // Then
  assert.deepEqual(await pending, []);
  assert.deepEqual(reports.map((r) => r.state), ["queued", "running", "complete"]);
  assert.deepEqual(requests[1], { path: "/api/dashboard/reports/status", body: { profile, jobId } });
  api.dispose();
});

for (const state of ["failed", "queued"]) test(`rejects ${state} without reading result parts`, async () => {
  // Given
  const result = wire();
  result.status = { ...result.status, state, error: state === "failed" ? "source_gap" : null, pending: state !== "failed", result: null };
  const { api, requests } = harness(result, { maxPolls: 0 });
  // When / Then
  await assert.rejects(api.stats(), { code: state === "failed" ? "source_gap" : "cloud_pending" });
  assert.equal(requests.length, 1);
  api.dispose();
});

for (const damage of ["part-hash", "part-bytes", "index", "base64", "full-hash", "full-bytes", "utf8", "json", "envelope"]) {
  test(`rejects corrupt ${damage} before exposing payload`, async () => {
    // Given
    const raw = damage === "utf8" ? Buffer.concat([Buffer.alloc(18, 32), Buffer.from([255])])
      : damage === "json" ? Buffer.from(" ".repeat(18) + "{") : undefined;
    const result = wire([], raw);
    if (damage === "part-hash") result.parts[0].hash = "0".repeat(64);
    if (damage === "part-bytes") result.parts[0].bytes++;
    if (damage === "index") result.parts[0].index = 3;
    if (damage === "base64") result.parts[0].body = "!!!!";
    if (damage === "full-hash") result.status.result.hash = "0".repeat(64);
    if (damage === "full-bytes") result.status.result.bytes++;
    if (damage === "envelope") result.status.inputRevision.sequence++;
    const { api } = harness(result);
    // When / Then
    await assert.rejects(api.skills(), (error) => error.code === "cloud_integrity" || error.code === "cloud_report");
    api.dispose();
  });
}

test("401 invalidates content, aborts concurrent work, and invokes cloud login callback once", async () => {
  // Given
  const started = Promise.withResolvers();
  let signal, unauthorized = 0, invalidated = 0, calls = 0;
  const api = createCloudApi(profile, {
    onUnauthorized: () => unauthorized++,
    fetch: async (_path, init) => {
      if (++calls === 1) {
        signal = init.signal;
        started.resolve();
        return new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
      }
      return json({}, 401);
    },
  });
  api.events({ onInvalidate: () => invalidated++ });
  const first = api.sessions({});
  const firstRejected = assert.rejects(first, { code: "cloud_unauthorized" });
  await started.promise;
  // When
  await assert.rejects(api.skills(), { status: 401, code: "cloud_unauthorized" });
  await firstRejected;
  // Then
  assert.equal(signal.aborted, true);
  assert.equal(unauthorized, 1);
  assert.equal(invalidated, 1);
  await assert.rejects(api.stats(), { code: "cloud_unauthorized" });
  assert.equal(calls, 2);
});

for (const cancel of ["dispose", "signal"]) test(`clears pending scheduler on ${cancel}`, async () => {
  // Given
  const entered = Promise.withResolvers(), controller = new AbortController();
  const result = wire();
  result.status = { ...result.status, state: "queued", pending: true, result: null };
  let scheduledSignal;
  const { api, requests } = harness(result, {
    signal: controller.signal,
    wait: (_ms, signal) => {
      scheduledSignal = signal;
      entered.resolve();
      return new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
    },
  });
  const pending = api.stats();
  const rejected = assert.rejects(pending, { name: "AbortError" });
  await entered.promise;
  // When
  if (cancel === "dispose") api.dispose(); else controller.abort();
  await rejected;
  // Then
  assert.equal(scheduledSignal.aborted, true);
  assert.equal(requests.length, 1);
});

test("snapshot refresh emits a real reload signal without fabricated sessions", () => {
  // Given
  const { api } = harness();
  const states = [];
  let refreshed = 0, sessions = 0;
  const stop = api.events({ onState: (s) => states.push(s), onRefresh: () => refreshed++, onSession: () => sessions++ });
  // When
  api.refresh();
  stop();
  api.refresh();
  // Then
  assert.deepEqual(states, ["offline"]);
  assert.equal(refreshed, 1);
  assert.equal(sessions, 0);
  api.dispose();
});

test("a labeled source posts only the strict wire profile (label is display-only)", async () => {
  // Given: 기기 이름 label은 화면 표시 전용. 요청 스키마는 strict(deviceId·sourceDomain)라
  // label을 실으면 사이트가 400 invalid_request로 거절한다(운영 A 미반영 원인 중 하나).
  const requests = [];
  const result = wire(["x"]);
  const fetch = async (path, init) => {
    requests.push({ path, body: JSON.parse(init.body) });
    if (path.endsWith("/result")) return json(result.parts[JSON.parse(init.body).part]);
    return json(result.status);
  };
  // When
  const api = createCloudApi({ ...profile, label: "집 데스크톱" }, { fetch, onUnauthorized() {} });
  await api.sessions({});
  // Then
  const posted = requests.filter(r => r.body?.profile !== undefined);
  assert.ok(posted.length > 0);
  for (const r of posted) assert.deepEqual(r.body.profile, profile);
  api.dispose();
});

test("sessionIndex reads post the strict wire, omit empty filters, and validate responses (unknown start stays null)", async () => {
  const seen = [];
  const replies = {
    "/api/dashboard/sessions": { schemaVersion: 1, sessions: [{ sessionId: "s1", startedMs: null, firstEventMs: 1, lastEventMs: 2,
      events: 1, reads: 0, searches: 1, runtime: null, skills: [] }], nextCursor: { lastEventMs: 2, sessionId: "s1" }, rowsRead: 4 },
    "/api/dashboard/sessions/count": { schemaVersion: 1, total: 1, rowsRead: 1 },
    "/api/dashboard/sessions/filter-options": { schemaVersion: 1, runtimes: [{ runtime: null, sessions: 1 }], rowsRead: 1 },
    "/api/dashboard/sessions/metrics": { schemaVersion: 1, rows: [], rowsRead: 0 },
    "/api/dashboard/sessions/events": { schemaVersion: 1, events: [], nextCursor: null, rowsRead: 0 },
    "/api/dashboard/sessions/event-details": { schemaVersion: 1, events: [{ entityKey: "e1", state: "expired" }] },
  };
  const fetch = async (path, init) => { seen.push({ path, body: JSON.parse(init.body) }); return json(replies[path]); };
  const api = createCloudApi(profile, { fetch, onUnauthorized() {} });
  const list = await api.sessionIndex.list({ runtimes: [], searchWithoutRead: true }, { limit: 50 });
  assert.equal(list.sessions[0].startedMs, null);
  assert.deepEqual(list.nextCursor, { lastEventMs: 2, sessionId: "s1" });
  await api.sessionIndex.count({ activeFromMs: 5 });
  await api.sessionIndex.filterOptions();
  await api.sessionIndex.metrics(["s1"]);
  await api.sessionIndex.events("s1", { limit: 10, cursor: null });
  const asked = [{ entityKey: "e1", timestampMs: 5, kind: "search" }];
  assert.deepEqual((await api.sessionIndex.eventDetails("s1", asked)).events, [{ entityKey: "e1", state: "expired" }]);
  assert.deepEqual(seen[5].body, { profile, requestId: seen[5].body.requestId, sessionId: "s1", events: asked });
  assert.deepEqual(seen.map(r => r.path), Object.keys(replies));
  for (const { body } of seen) {
    assert.deepEqual(body.profile, profile);
    assert.match(body.requestId, /^[0-9a-f-]{36}$/);
  }
  assert.deepEqual(seen[0].body, { ...seen[0].body, searchWithoutRead: true, limit: 50 });
  assert.equal("runtimes" in seen[0].body, false);
  assert.equal("cursor" in seen[4].body, false);
  assert.equal(seen[1].body.activeFromMs, 5);
  // 모양이 틀린 응답은 화면에 닿지 않는다.
  const bad = createCloudApi(profile, { fetch: async () => json({ schemaVersion: 1, total: "1", rowsRead: 1 }), onUnauthorized() {} });
  await assert.rejects(() => bad.sessionIndex.count({}));
});

test("the default settings wait five minutes for a report", async (t) => {
  const clock = fakeClock(t), result = wire(["late"]);
  const running = { ...result.status, state: "running", pending: true, result: null };
  let readyAt = 295_000;
  // Plain objects answer without real time passing beside the fake clock.
  const answer = (value) => ({ ok: true, status: 200, json: async () => value });
  const { api } = harness(result, { fetch: async (path, init) => answer(path.endsWith("/result")
    ? result.parts[JSON.parse(init.body).part] : clock.now() >= readyAt ? result.status : running) });
  const late = api.stats().then((value) => ({ value, at: clock.now() }), (error) => ({ error: error.code, at: clock.now() }));
  await clock.advance(295_000);
  assert.deepEqual(await late, { value: ["late"], at: 295_000 });
  // A report that never gets ready still ends.
  readyAt = Infinity;
  const start = clock.now();
  const never = api.stats().then(() => assert.fail("never ready"), (error) => ({ error: error.code, after: clock.now() - start }));
  await clock.advance(start + 400_000);
  assert.deepEqual(await never, { error: "cloud_pending", after: 300_000 });
  api.dispose();
});

test("reads that are not reports keep the three minute limit", async (t) => {
  const clock = fakeClock(t);
  const { api } = harness(wire(), { fetch: (_path, init) => new Promise((_resolve, reject) =>
    init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true })) });
  const ended = (work) => work.then(() => assert.fail("no answer"), (error) => [error.code, clock.now()]);
  const reads = Promise.all([ended(api.sessionIndex.filterOptions()), ended(api.stats())]);
  await clock.advance(400_000);
  assert.deepEqual(await reads, [["cloud_timeout", 180_000], ["cloud_timeout", 330_000]]);
  api.dispose();
});
