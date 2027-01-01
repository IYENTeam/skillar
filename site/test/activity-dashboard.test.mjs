import assert from "node:assert/strict";
import test from "node:test";
import { onRequest } from "../functions/api/[[path]].ts";
import { signCookie, SESSION_COOKIE } from "../lib/auth.ts";
import { reportScopeSchema } from "../../shared/dist/activity-query.js";
import { activityDb } from "./helpers/activity-db.mjs";

const origin = "https://skillar.sh", now = 1_800_000_000;
const profile = { deviceId: "dashboard-device", sourceDomain: "dashboard-source" };
const contentKinds = ["prompt", "query", "args", "error", "path", "span-attributes", "private-skills"];

async function fixture(t) {
  t.mock.method(Date, "now", () => now * 1000);
  const { db, accounts } = await activityDb(t);
  const sid = "s".repeat(43), calls = [];
  const env = {
    GOOGLE_CLIENT_ID: "fixture", GOOGLE_CLIENT_SECRET: "fixture",
    SESSION_KEY: "fixture-session-key-at-least-32-characters", PUBLIC_ORIGIN: origin,
    ACCOUNTS: accounts, ACTIVITY_ENABLED: "true",
  };
  db.prepare("INSERT INTO users VALUES ('a','a@example.com','','',?,?)").run(now, now);
  db.prepare("INSERT INTO sessions VALUES (?,'a',?)").run(sid, now + 3600);
  const cookie = `${SESSION_COOKIE}=${await signCookie({ sub: "a", sid }, "session", env, now)}`;
  const request = (path, body, headers = {}, method = body === undefined ? "GET" : "POST") =>
    onRequest({ env, request: new Request(`${origin}${path}`, {
      method, headers: { cookie, ...(body === undefined ? {} : {
        origin, "content-type": "application/json",
      }), ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }) });
  await request("/api/dashboard/status");
  const accountId = db.prepare("SELECT account_id FROM accounts WHERE user_sub='a'").get().account_id;
  db.prepare("INSERT INTO devices (account_id,device_id,created_at,revoked_at) VALUES (?,?,?,NULL)").run(accountId, profile.deviceId, now);
  env.ACTIVITY_SERVICE = { async fetch(request) {
    const input = await request.json(), identity = JSON.parse(request.headers.get("x-skillar-principal"));
    calls.push({ request, input, identity });
    return Response.json({ error: "report_missing" }, { status: 404 });
  } };
  const consent = async (kinds = contentKinds, backfill) => {
    const result = await request(`/api/devices/${profile.deviceId}/consent`, { baseVersion: 0, consent: {
      mode: "managed-content", version: 1, grantedAtMs: 0, serverProcessingAcknowledged: true,
      scope: { deviceId: profile.deviceId, projectIds: [`device:${profile.deviceId}`], rootIds: [] },
      contentKinds: kinds, ...(backfill === undefined ? {} : { backfill }),
    } });
    assert.equal(result.status, 200);
  };
  return { db, env, sid, calls, request, accountId, consent };
}

test("browser dashboard requires Google session, exact origin and strict body identity", async t => {
  const f = await fixture(t);
  const body = { profile, requestId: crypto.randomUUID(), query: { kind: "stats" } };
  assert.equal((await f.request("/api/dashboard/query", body, { cookie: "" })).status, 401);
  assert.equal((await f.request("/api/dashboard/query", body, { origin: "https://evil.example" })).status, 403);
  assert.equal((await f.request("/api/dashboard/query", { ...body, accountId: "victim" })).status, 400);
  assert.equal((await f.request("/api/dashboard/query", body)).status, 403);
  assert.equal(f.calls.length, 0);
  assert.equal((await f.request("/api/dashboard/query", {
    ...body, profile: { ...profile, deviceId: "foreign-device" },
  })).status, 404);
});

test("report queries downscope browser authority and stamp current consent without forwarding credentials", async t => {
  const f = await fixture(t);
  await f.consent();
  const id = crypto.randomUUID();
  const response = await f.request("/api/dashboard/query", {
    profile, requestId: id, query: { kind: "stats" }, tz: "Asia/Seoul",
  }, { "x-skillar-principal": '{"accountId":"victim"}', authorization: "Bearer attacker" });
  assert.equal(response.status, 404);
  const call = f.calls[0];
  assert.equal(call.request.url, "https://activity.internal/v1/activity/query");
  assert.equal(call.request.headers.get("cookie"), null);
  assert.equal(call.request.headers.get("authorization"), null);
  assert.equal(call.identity.accountId, f.accountId);
  assert.equal(call.identity.kind, "device");
  assert.equal(call.identity.sessionId, null);
  assert.deepEqual(call.identity.scopes, ["activity:read"]);
  assert.deepEqual(call.input, {
    schemaVersion: 1, requestId: id, ...profile, generation: 1, consentVersion: 1,
    projectId: `device:${profile.deviceId}`, rootId: null,
    range: { fromMs: now * 1000, toMs: 8_640_000_000_000_000 }, backfill: null,
    tz: "Asia/Seoul", query: { kind: "stats", filter: {} },
  });
  assert.equal(response.headers.get("cache-control"), "no-store");
});

test("historical reports use only the exact explicitly granted snapshot range and cut", async t => {
  const f = await fixture(t);
  const backfill = { version: 3, snapshotId: crypto.randomUUID(), journalCut: 41,
    range: { fromMs: 0, toMs: now * 1000 } };
  await f.consent(contentKinds, backfill);
  await f.request("/api/dashboard/query", { profile, requestId: crypto.randomUUID(), query: { kind: "stats" } });
  assert.deepEqual(f.calls[0].input.range, backfill.range);
  assert.deepEqual(f.calls[0].input.backfill, {
    version: 3, snapshotId: backfill.snapshotId, journalCut: 41,
  });
});

test("partial consent is unavailable to full reports but permits an explicitly saved query eval", async t => {
  const f = await fixture(t);
  f.env.ACTIVITY_INGEST_ENABLED = "true";
  await f.consent(["query"]);
  assert.equal((await f.request("/api/dashboard/query", {
    profile, requestId: crypto.randomUUID(), query: { kind: "stats" },
  })).status, 403);
  const body = { profile, requestId: crypto.randomUUID(), input: { query: "fixture query" } };
  await f.request("/api/dashboard/eval-cases", body);
  assert.equal(f.calls[0].request.url, "https://activity.internal/v1/activity/dashboard/eval-cases");
  assert.deepEqual(f.calls[0].input, body);
});

test("profile discovery uses browser authority and intersects independent ingest kill switches", async t => {
  const f = await fixture(t);
  const metadata = { schemaVersion: 1, ingestEnabled: true, devices: [], profiles: [] };
  f.env.ACTIVITY_SERVICE.fetch = async request => {
    // A service from before the one-call read does not know its path.
    if (request.url.endsWith("/session-profiles")) return Response.json({ error: "unauthorized" }, { status: 401 });
    assert.equal(request.url, "https://activity.internal/v1/activity/dashboard/profiles");
    assert.deepEqual(await request.json(), { disconnects: true, uploads: true });
    const principal = JSON.parse(request.headers.get("x-skillar-principal"));
    assert.equal(principal.kind, "browser");
    assert.equal(principal.sessionId, f.sid);
    return Response.json(metadata);
  };
  assert.equal((await (await f.request("/api/dashboard/profiles")).json()).ingestEnabled, false);
  f.env.ACTIVITY_INGEST_ENABLED = "true";
  assert.deepEqual(await (await f.request("/api/dashboard/profiles")).json(), metadata);
});

test("profile discovery forwards the selected historical window and preserves the exclusion flag", async t => {
  const f = await fixture(t);
  f.env.ACTIVITY_INGEST_ENABLED = "true";
  const activityWindow = { fromMs: 1000, toMs: 1200 };
  f.env.ACTIVITY_SERVICE.fetch = async request => {
    // A service from before the one-call read does not know its path.
    if (request.url.endsWith("/session-profiles")) return Response.json({ error: "unauthorized" }, { status: 401 });
    assert.deepEqual(await request.json(), { disconnects: true, uploads: true, activityWindow });
    return Response.json({ schemaVersion: 1, ingestEnabled: true, devices: [], profiles: [], revokedHistoricalActivity: true });
  };
  const response = await f.request("/api/dashboard/profiles?fromMs=1000&toMs=1200");
  assert.equal(response.status, 200);
  assert.equal((await response.json()).revokedHistoricalActivity, true);
  assert.equal((await f.request("/api/dashboard/profiles?fromMs=1000")).status, 400);
});

test("the one-call profiles read sends the verified session and keeps the Pages ingest switch", async t => {
  const f = await fixture(t);
  const metadata = { schemaVersion: 1, ingestEnabled: true, devices: [], profiles: [] };
  const sent = [];
  f.env.ACTIVITY_SERVICE.fetch = async request => {
    assert.equal(request.url, "https://activity.internal/v1/activity/dashboard/session-profiles");
    assert.equal(request.headers.get("x-skillar-principal"), null);
    assert.deepEqual(JSON.parse(request.headers.get("x-skillar-session")), { sub: "a", sid: f.sid, issuer: origin });
    sent.push(await request.json());
    return Response.json(metadata);
  };
  const path = "/api/dashboard/profiles?fromMs=1000&toMs=1200&mcp=1";
  assert.equal((await (await f.request(path)).json()).ingestEnabled, false);
  f.env.ACTIVITY_INGEST_ENABLED = "true";
  assert.deepEqual(await (await f.request(path)).json(), metadata);
  assert.deepEqual(sent, [{ mcp: true, uploads: true }, { mcp: true, uploads: true, activityWindow: { fromMs: 1000, toMs: 1200 } }]);
});

test("logout during a result read discards the complete protected response", async t => {
  const f = await fixture(t);
  await f.consent();
  f.env.ACTIVITY_SERVICE.fetch = async () => {
    f.db.prepare("DELETE FROM sessions WHERE id=?").run(f.sid);
    return Response.json({ index: 0, bytes: 6, hash: "a".repeat(64), body: "c2VjcmV0" });
  };
  const result = await f.request("/api/dashboard/reports/result", { profile, jobId: crypto.randomUUID(), part: 0 });
  assert.equal(result.status, 401);
  assert.deepEqual(await result.json(), { error: "unauthorized" });
});

test("consent withdrawal or device revocation during a result read discards the response", async t => {
  for (const change of ["consent", "device"]) {
    const f = await fixture(t);
    await f.consent();
    f.env.ACTIVITY_SERVICE.fetch = async () => {
      if (change === "device") f.db.prepare("UPDATE devices SET revoked_at=? WHERE account_id=?")
        .run(now, f.accountId);
      else f.db.prepare(`INSERT INTO device_consents VALUES (?,?,1,2,?,?)`)
        .run(f.accountId, profile.deviceId, '{"mode":"local-only"}', now * 1000);
      return Response.json({ index: 0, bytes: 6, hash: "a".repeat(64), body: "c2VjcmV0" });
    };
    const result = await f.request("/api/dashboard/reports/result", {
      profile, jobId: crypto.randomUUID(), part: 0,
    });
    assert.equal(result.status, change === "device" ? 404 : 409);
    assert.equal((await result.text()).includes("c2VjcmV0"), false);
  }
});

test("source commands require the ingest switch and full owned-device consent", async t => {
  // Given a signed-in owner with only query consent.
  const f = await fixture(t);
  await f.consent(["query"]);
  const body = {
    profile, commandId: crypto.randomUUID(), baseRevision: 12,
    operation: { kind: "eval.add", query: "synthetic source-local query" },
  };
  // When command enqueue crosses the browser boundary.
  assert.equal((await f.request("/api/dashboard/commands", body)).status, 404);
  f.env.ACTIVITY_INGEST_ENABLED = "true";
  assert.equal((await f.request("/api/dashboard/commands", body)).status, 403);
  // Then no source command was forwarded without its authority.
  assert.equal(f.calls.length, 0);
});

test("source command enqueue replaces caller identity and preserves its idempotency key", async t => {
  // Given a managed-content device owned by the current Google session.
  const f = await fixture(t);
  f.env.ACTIVITY_INGEST_ENABLED = "true";
  await f.consent();
  const body = {
    profile, commandId: crypto.randomUUID(), baseRevision: 12,
    operation: { kind: "flow.end", flowId: "synthetic-flow" },
  };
  // When caller-supplied bearer and identity headers accompany the command.
  const response = await f.request("/api/dashboard/commands", body, {
    authorization: "Bearer attacker", "x-skillar-principal": '{"accountId":"victim"}',
  });
  // Then only server-created authority and the exact command request cross the binding.
  assert.equal(response.status, 404);
  const call = f.calls[0];
  assert.equal(call.request.url, "https://activity.internal/v1/activity/commands/enqueue");
  assert.equal(call.request.headers.get("authorization"), null);
  assert.equal(call.request.headers.get("cookie"), null);
  assert.equal(call.identity.accountId, f.accountId);
  assert.deepEqual(call.identity.scopes, ["activity:read"]);
  assert.deepEqual(call.input, body);
});

test("command status is readable with ingest disabled but not after logout during release", async t => {
  // Given an existing command and a valid source profile.
  const f = await fixture(t);
  await f.consent();
  f.env.ACTIVITY_SERVICE.fetch = async request => {
    assert.equal(request.url, "https://activity.internal/v1/activity/commands/status");
    f.db.prepare("DELETE FROM sessions WHERE id=?").run(f.sid);
    return Response.json({
      commandId: body.commandId, state: "applied", baseRevision: 12, sourceRevision: 13,
      result: { id: "protected-source-result" }, error: null,
    });
  };
  const body = { profile, commandId: crypto.randomUUID() };
  // When logout invalidates the session during the read.
  const response = await f.request("/api/dashboard/commands/status", body);
  // Then protected command results are discarded.
  assert.equal(response.status, 401);
  assert.deepEqual(await response.json(), { error: "unauthorized" });
});

test("profile discovery overlays D1 device label and last_used_at without a service change", async t => {
  const f = await fixture(t);
  f.env.ACTIVITY_INGEST_ENABLED = "true";
  // Given: 승인 시 저장된 이름과 사용 시각은 D1 devices에만 있다(활동 서비스는 모른다).
  f.db.prepare("UPDATE devices SET label=?, last_used_at=? WHERE account_id=? AND device_id=?")
    .run("작업실 맥북", now - 300, f.accountId, profile.deviceId);
  f.env.ACTIVITY_SERVICE.fetch = async request => {
    // A service from before the one-call read does not know its path.
    if (request.url.endsWith("/session-profiles")) return Response.json({ error: "unauthorized" }, { status: 401 });
    return Response.json({
      schemaVersion: 1, ingestEnabled: true, profiles: [],
      devices: [{ deviceId: profile.deviceId, createdAt: now, revokedAt: null, consentVersion: 1,
        consent: { mode: "local-only" } }],
    });
  };
  // When
  const body = await (await f.request("/api/dashboard/profiles")).json();
  // Then: 서비스가 보내지 않은 label/lastUsedAt이 D1 값으로 채워진다.
  assert.equal(body.devices[0].label, "작업실 맥북");
  assert.equal(body.devices[0].lastUsedAt, now - 300);
});

test("skill-usage read proxy validates with its own schema and forwards a worker-parseable scope", async t => {
  // 회귀(PR152): 공통 파싱 체인이 dashboardReferenceSchema({profile, jobId} strict)로 검사해
  // 유효한 {profile, requestId} 요청이 전부 400이었다. 이 테스트는 프록시 경로를 통과하는
  // 요청이 워커 읽기 스키마(reportScopeSchema)와 맞는지 경계에서 고정한다.
  const f = await fixture(t);
  await f.consent();
  const response = await f.request("/api/dashboard/skill-usage", {
    profile, requestId: crypto.randomUUID(),
  });
  assert.equal(response.status, 404); // 모의 서비스의 report_missing 전달 — 400이 아니어야 한다.
  const call = f.calls[0];
  assert.equal(call.request.url, "https://activity.internal/v1/activity/skill-usage");
  assert.equal(call.identity.kind, "device");
  assert.deepEqual(call.identity.scopes, ["activity:read"]);
  // site→Worker 경계 계약: 프록시가 보내는 본문은 워커가 거부하지 않아야 한다.
  reportScopeSchema.parse(call.input);
  assert.equal(call.input.deviceId, profile.deviceId);
  assert.equal(call.input.sourceDomain, profile.sourceDomain);
  assert.equal(call.input.consentVersion, 1);
  assert.equal(call.input.projectId, `device:${profile.deviceId}`);
  // 다른 경로의 입력 모양({profile, jobId})이나 여분 필드는 거부한다.
  assert.equal((await f.request("/api/dashboard/skill-usage", {
    profile, jobId: crypto.randomUUID(),
  })).status, 400);
  assert.equal((await f.request("/api/dashboard/skill-usage", {
    profile, requestId: crypto.randomUUID(), from: 0, to: 1,
  })).status, 400);
});

test("skill-usage backfill proxy validates with its own schema behind the ingest switch", async t => {
  const f = await fixture(t);
  await f.consent();
  // ingest 스위치가 꺼져 있으면 노출 자체가 404(파싱 이전). 서비스 호출은 없다.
  assert.equal((await f.request("/api/dashboard/skill-usage/backfill", {
    profile, requestId: crypto.randomUUID(),
  })).status, 404);
  assert.equal(f.calls.length, 0);
  f.env.ACTIVITY_INGEST_ENABLED = "true";
  const response = await f.request("/api/dashboard/skill-usage/backfill", {
    profile, requestId: crypto.randomUUID(),
  });
  assert.equal(response.status, 404); // 모의 서비스 전달 — 400 invalid_request 회귀가 아니다.
  const call = f.calls[0];
  assert.equal(call.request.url, "https://activity.internal/v1/activity/skill-usage/backfill");
  reportScopeSchema.parse(call.input);
  assert.equal((await f.request("/api/dashboard/skill-usage/backfill", {
    profile, jobId: crypto.randomUUID(),
  })).status, 400);
  // maxBatches는 선택 실행 옵션이다: 허용하고 서비스 본문에 그대로 전달한다. 범위 밖 값은 400.
  const limited = await f.request("/api/dashboard/skill-usage/backfill", {
    profile, requestId: crypto.randomUUID(), maxBatches: 30,
  });
  assert.equal(limited.status, 404); // 모의 서비스 전달(400 invalid_request 회귀가 아님)
  assert.equal(f.calls.at(-1).input.maxBatches, 30);
  for (const bad of [0, 1001, 1.5, "30"]) {
    assert.equal((await f.request("/api/dashboard/skill-usage/backfill", {
      profile, requestId: crypto.randomUUID(), maxBatches: bad,
    })).status, 400);
  }
});

test("session routes forward a worker-parseable scope plus only their own filter fields, never requestId", async t => {
  const f = await fixture(t);
  await f.consent();
  const cases = [
    ["/api/dashboard/overview", "/v1/activity/overview", { activityWindow: { fromMs: 1, toMs: 5 } }],
    ["/api/dashboard/sessions", "/v1/activity/sessions",
      { searchWithoutRead: true, runtimes: ["codex"], activeFromMs: 1, limit: 20, cursor: { lastEventMs: 5, sessionId: "s1" }, skillId: "00000000-0000-4000-8000-000000000001" }],
    ["/api/dashboard/sessions/count", "/v1/activity/sessions/count", { activityWindow: { fromMs: 1, toMs: 5 }, searchWithoutRead: true, skillId: "00000000-0000-4000-8000-000000000001" }],
    ["/api/dashboard/sessions/filter-options", "/v1/activity/sessions/filter-options", {}],
    ["/api/dashboard/sessions/metrics", "/v1/activity/sessions/metrics", { sessionIds: ["s1", "s2"] }],
    ["/api/dashboard/sessions/events", "/v1/activity/sessions/events", { sessionId: "s1", limit: 10 }],
    ["/api/dashboard/sessions/event-detail", "/v1/activity/sessions/event-detail",
      { sessionId: "s1", entityKey: "e1", timestampMs: 5, kind: "search" }],
    ["/api/dashboard/sessions/event-details", "/v1/activity/sessions/event-details",
      { sessionId: "s1", events: [{ entityKey: "e1", timestampMs: 5, kind: "search" }] }],
    ["/api/dashboard/skills/reads", "/v1/activity/skills/reads", { skillId: "00000000-0000-4000-8000-000000000001", firstReadFromMs: 5 }],
  ];
  for (const [path, servicePath, extra] of cases) {
    const before = f.calls.length;
    const response = await f.request(path, { profile, requestId: crypto.randomUUID(), ...extra });
    assert.notEqual(response.status, 400, path);
    const call = f.calls[before];
    assert.equal(call.request.url, `https://activity.internal${servicePath}`, path);
    assert.deepEqual(call.identity.scopes, ["activity:read"]);
    const { includeSkillId, ...scope } = call.input;
    assert.equal(includeSkillId, path.endsWith("/event-detail") ? true : undefined);
    for (const key of Object.keys(extra)) delete scope[key];
    reportScopeSchema.parse(scope);
    assert.equal(call.input.requestId, undefined, path);
    assert.equal(call.input.projectId, `device:${profile.deviceId}`);
    for (const [key, value] of Object.entries(extra)) assert.deepEqual(call.input[key], value, `${path} ${key}`);
    // 알 수 없는 필드와 다른 경로의 모양은 경계에서 거부한다.
    assert.equal((await f.request(path, { profile, requestId: crypto.randomUUID(), ...extra, bogus: 1 })).status, 400, path);
  }
  assert.equal((await f.request("/api/dashboard/sessions/metrics", { profile, requestId: crypto.randomUUID(), sessionIds: [] })).status, 400);
  assert.equal((await f.request("/api/dashboard/sessions", { profile, jobId: crypto.randomUUID() })).status, 400);
});

test("session route responses are validated: a well-formed list passes (unknown start stays null), malformed or extra fields never reach the browser", async t => {
  const f = await fixture(t);
  await f.consent();
  const good = { schemaVersion: 1, sessions: [{ sessionId: "s1", startedMs: null, firstEventMs: 10, lastEventMs: 20,
    events: 2, reads: 1, searches: 1, runtime: null, skills: [{ skillId: "k", digest: null, firstReadMs: 20, reads: 1 }] }],
    nextCursor: null, rowsRead: 3 };
  let reply = good;
  f.env.ACTIVITY_SERVICE = { async fetch() { return Response.json(reply); } };
  const ask = () => f.request("/api/dashboard/sessions", { profile, requestId: crypto.randomUUID() });
  const ok = await ask();
  assert.equal(ok.status, 200);
  assert.deepEqual(await ok.json(), good);
  // 시작 시각을 첫 이벤트로 채워 보내거나(필드 누락) 모르는 필드를 얹은 응답은 통과하지 못한다.
  const bad = [
    { ...good, sessions: [{ ...good.sessions[0], startedMs: undefined }] },
    { ...good, sessions: [{ ...good.sessions[0], status: "ok" }] },
    { ...good, rowsRead: -1 },
    { ...good, extra: true },
  ];
  for (const candidate of bad) {
    reply = candidate;
    let status;
    try { status = (await ask()).status; } catch { status = "threw"; }
    assert.notEqual(status, 200, JSON.stringify(candidate).slice(0, 80));
  }
});

test("skill usage request accepts only the 7/30/90 day windows", async () => {
  const { dashboardSkillUsageSchema } = await import("../../shared/dist/activity-dashboard.js");
  const base = { profile, requestId: crypto.randomUUID() };
  assert.equal(dashboardSkillUsageSchema.safeParse(base).success, true);
  for (const days of [7, 30, 90]) assert.equal(dashboardSkillUsageSchema.safeParse({ ...base, days }).success, true);
  for (const days of [1, 45, "30"]) assert.equal(dashboardSkillUsageSchema.safeParse({ ...base, days }).success, false);
});

test("read detail only releases a name from the current account's authorized skill lookup", async t => {
  const f = await fixture(t);
  await f.consent();
  f.env.PRIVATE_SKILLS_ENABLED = "true";
  const skillId = "00000000-0000-4000-8000-000000000001";
  const name = "Authorized name";
  const detail = { kind: "read_file", value: "references/example.md" };
  let status = 200, recorded = true;
  f.env.ACTIVITY_SERVICE = { async fetch(request) {
    const path = new URL(request.url).pathname;
    if (path === "/v1/activity/sessions/event-detail") {
      return Response.json({ detail, ...(recorded ? { skillId } : {}) });
    }
    assert.equal(path, `/v1/private-skills/${skillId}`);
    const identity = JSON.parse(request.headers.get("x-skillar-principal"));
    assert.equal(identity.accountId, f.accountId);
    assert.equal(identity.kind, "browser");
    assert.equal(request.headers.get("cookie"), null);
    if (status !== 200) return Response.json({ error: status === 403 ? "forbidden" : "not_found" }, { status });
    return Response.json({ skill: { skillId, name, description: "A fixture", updatedAt: 1,
      head: { digest: "a".repeat(64), revision: 1 } }, versions: [] });
  } };
  const read = async () => {
    const response = await f.request("/api/dashboard/sessions/event-detail", {
      profile, requestId: crypto.randomUUID(), sessionId: "s1", entityKey: "read", timestampMs: 5, kind: "read_file",
    });
    assert.equal(response.status, 200);
    return response.json();
  };
  assert.deepEqual(await read(), { detail, skillName: name });
  for (status of [403, 404, 503]) assert.deepEqual(await read(), { detail });
  status = 200;
  recorded = false;
  assert.deepEqual(await read(), { detail });
});

test("the event-details route checks the session, the device and the grant before it asks, and again before it answers", async t => {
  const f = await fixture(t);
  const path = "/api/dashboard/sessions/event-details";
  const event = n => ({ entityKey: `e${n}`, timestampMs: 5, kind: "search" });
  const body = (changes = {}) => ({ profile, requestId: crypto.randomUUID(), sessionId: "s1", events: [event(1)], ...changes });
  assert.equal((await f.request(path, body())).status, 403);
  await f.consent();
  const reply = { schemaVersion: 1, events: [{ entityKey: "e1", state: "ok", detail: { kind: "search", value: "query" } }] };
  let calls = 0, during = () => {}, answer = reply;
  f.env.ACTIVITY_SERVICE = { async fetch() { calls++; during(); return Response.json(answer); } };
  const ok = await f.request(path, body());
  assert.deepEqual([ok.status, await ok.json(), ok.headers.get("cache-control")], [200, reply, "no-store"]);
  assert.equal(calls, 1);
  assert.equal((await f.request(path, body(), { cookie: "" })).status, 401);
  assert.equal((await f.request(path, body(), { origin: "https://evil.example" })).status, 403);
  assert.equal((await f.request(path, body({ profile: { ...profile, deviceId: "foreign-device" } }))).status, 404);
  for (const events of [[], [event(1), event(1)], Array.from({ length: 51 }, (_, n) => event(n)), [{ ...event(1), kind: "prompt" }]]) {
    assert.equal((await f.request(path, body({ events }))).status, 400);
  }
  assert.equal(calls, 1);
  answer = { schemaVersion: 1, events: [{ entityKey: "e1", state: "expired", detail: { kind: "search", value: "query" } }] };
  await assert.rejects(async () => assert.equal((await f.request(path, body())).status, 200));
  answer = reply;
  during = () => f.db.prepare("DELETE FROM sessions").run();
  const signedOut = await f.request(path, body());
  assert.equal(signedOut.status, 401);
  assert.equal(JSON.stringify(await signedOut.json()).includes("query"), false);
});

test("a batched read answers each source as the single route would, and nothing wider", async t => {
  const f = await fixture(t);
  await f.consent();
  const body = { profile, requestId: crypto.randomUUID(), activityWindow: { fromMs: 1, toMs: 5 } };
  const foreign = { ...body, profile: { ...profile, deviceId: "foreign-device" } };
  const single = await f.request("/api/dashboard/overview", body);
  const before = f.calls.length;
  const response = await f.request("/api/dashboard/batch", { path: "/api/dashboard/overview", bodies: [body, foreign, { ...body, bogus: 1 }] });
  assert.equal(response.status, 200);
  const { answers } = await response.json();
  assert.deepEqual(answers.map(answer => answer.status), [single.status, 404, 400]);
  assert.equal(f.calls.length, before + 1);
  assert.equal((await f.request("/api/dashboard/batch", { path: "/api/dashboard/commands", bodies: [body] })).status, 400);
  assert.equal((await f.request("/api/dashboard/batch", { path: "/api/dashboard/overview", bodies: Array(31).fill(body) })).status, 400);
  assert.equal((await f.request("/api/dashboard/batch", { path: "/api/dashboard/overview", bodies: [body] }, { cookie: "" })).status, 401);
  assert.equal((await f.request("/api/dashboard/batch", { path: "/api/dashboard/overview", bodies: [body] }, { origin: "https://evil.example" })).status, 403);
});

// Each step in a chain costs a round trip to D1 in Seoul from wherever Pages runs (IYEN-326).
test("dashboard reads ask D1 for as few things one after another as they can", async t => {
  const f = await fixture(t);
  await f.consent();
  let longest = 0;
  const step = async work => {
    const own = longest + 1;
    await new Promise(resolve => setTimeout(resolve, 20));
    const result = await work();
    longest = Math.max(longest, own);
    return result;
  };
  const wrap = statement => ({
    bind: (...values) => wrap(statement.bind(...values)),
    first: (...args) => step(() => statement.first(...args)),
    all: () => step(() => statement.all()),
    run: () => step(() => statement.run()),
  });
  const accounts = f.env.ACCOUNTS, service = f.env.ACTIVITY_SERVICE;
  f.env.ACCOUNTS = { prepare: sql => wrap(accounts.prepare(sql)) };
  f.env.ACTIVITY_SERVICE = { fetch: request => step(() => service.fetch(request)) };
  const chain = async (...args) => { longest = 0; await f.request(...args); return longest; };
  const body = { profile, requestId: crypto.randomUUID() };
  // session, owner and consent, service, session and consent again
  assert.equal(await chain("/api/dashboard/overview", { ...body, activityWindow: { fromMs: 1, toMs: 5 } }), 4);
  // session, devices
  assert.equal(await chain("/api/devices"), 2);
  // a service without the one-call read is asked once before the ordinary session, service, session again
  assert.equal(await chain("/api/dashboard/profiles"), 4);
  service.fetch = async () => Response.json({ schemaVersion: 1, ingestEnabled: true, devices: [], profiles: [] });
  // the service alone
  assert.equal(await chain("/api/dashboard/profiles"), 1);
});
