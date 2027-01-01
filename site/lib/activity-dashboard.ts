import { mcpDevices } from "./mcp-devices.ts";
import { z } from "zod";
import {
  dashboardActivityCountsRequestSchema, dashboardActivityCountsResultSchema, dashboardActivityWindowSchema,
  dashboardEvalReceiptSchema, dashboardEvalRequestSchema, dashboardPaths,
  dashboardOverviewRequestSchema, dashboardOverviewResultSchema, dashboardProfilesSchema, dashboardQuerySchema, dashboardReferenceSchema,
  dashboardReportStatusSchema, dashboardResultPartRequestSchema, dashboardResultPartSchema,
  dashboardServicePaths, dashboardSessionCountRequestSchema, dashboardSessionCountResultSchema,
  dashboardSessionEventsRequestSchema, dashboardSessionEventsResultSchema,
  dashboardSessionEventDetailRequestSchema, dashboardSessionEventDetailResultSchema, serviceSessionEventDetailResultSchema,
  dashboardSessionEventDetailsRequestSchema, dashboardSessionEventDetailsResultSchema,
  dashboardSessionFilterOptionsRequestSchema, dashboardSessionFilterOptionsResultSchema,
  dashboardSessionListRequestSchema, dashboardSessionListResultSchema,
  dashboardSessionMetricsRequestSchema, dashboardSessionMetricsResultSchema,
  dashboardSkillReadsRequestSchema, dashboardSkillReadsResultSchema,
  dashboardSkillUsageBackfillResultSchema, dashboardSkillUsageBackfillSchema,
  dashboardSkillUsageResultSchema, dashboardSkillUsageSchema,
} from "../../shared/dist/activity-dashboard.js";
import type { DashboardSource } from "../../shared/dist/activity-dashboard.js";
import { contentKinds } from "../../shared/dist/activity-schema.js";
import { reportRequestSchema } from "../../shared/dist/activity-query.js";
import {
  activityConfig, activityError, browserPrincipal, devicePrincipalSchema, noStore, sourceNamespace,
} from "./activity-auth.ts";
import { readSession } from "./auth.ts";
import type { ActivityEnv, BrowserPrincipal } from "./activity-auth.ts";
import { currentDeviceConsent } from "./activity-consent.ts";
import { readBody } from "./activity-body.ts";
import { privateSkillPagesRequest } from "./private-skills.ts";
import { privateSkillDetailSchema } from "../../shared/dist/private-skills.js";
import {
  sourceCommandRequestSchema, commandStatusRequestSchema, commandStatusSchema,
} from "../../shared/dist/activity-commands.js";

const sessionRoutes = [
  { path: dashboardPaths.overview, servicePath: "/v1/activity/overview",
    request: dashboardOverviewRequestSchema, result: dashboardOverviewResultSchema },
  { path: dashboardPaths.sessions, servicePath: "/v1/activity/sessions",
    request: dashboardSessionListRequestSchema, result: dashboardSessionListResultSchema },
  { path: dashboardPaths.sessionsCount, servicePath: "/v1/activity/sessions/count",
    request: dashboardSessionCountRequestSchema, result: dashboardSessionCountResultSchema },
  { path: dashboardPaths.sessionsFilterOptions, servicePath: "/v1/activity/sessions/filter-options",
    request: dashboardSessionFilterOptionsRequestSchema, result: dashboardSessionFilterOptionsResultSchema },
  { path: dashboardPaths.sessionsMetrics, servicePath: "/v1/activity/sessions/metrics",
    request: dashboardSessionMetricsRequestSchema, result: dashboardSessionMetricsResultSchema },
  { path: dashboardPaths.sessionsEvents, servicePath: "/v1/activity/sessions/events",
    request: dashboardSessionEventsRequestSchema, result: dashboardSessionEventsResultSchema },
  { path: dashboardPaths.sessionEventDetail, servicePath: "/v1/activity/sessions/event-detail",
    request: dashboardSessionEventDetailRequestSchema, result: serviceSessionEventDetailResultSchema },
  { path: dashboardPaths.sessionEventDetails, servicePath: "/v1/activity/sessions/event-details",
    request: dashboardSessionEventDetailsRequestSchema, result: dashboardSessionEventDetailsResultSchema },
  { path: dashboardPaths.skillReads, servicePath: "/v1/activity/skills/reads",
    request: dashboardSkillReadsRequestSchema, result: dashboardSkillReadsResultSchema },
] as const;
const sessionRoute = (path: string) => sessionRoutes.find(route => route.path === path);

async function ownedConsent(env: ActivityEnv, principal: BrowserPrincipal, profile: DashboardSource) {
  const [owned, saved] = await Promise.all([
    sourceNamespace(principal, { ...profile, sourceId: "dashboard" }, env.ACCOUNTS),
    currentDeviceConsent(env, { ...principal, deviceId: profile.deviceId }),
  ]);
  return owned === null ? null : saved;
}

/** The private service sees only server-created identity, never browser credentials. */
async function service(
  env: ActivityEnv, principal: BrowserPrincipal, path: string, input: unknown, profile?: DashboardSource,
) {
  if (env.ACTIVITY_SERVICE === undefined) return activityError(503, "dashboard_unavailable");
  const identity = profile === undefined ? principal : devicePrincipalSchema.parse({
    ...principal, kind: "device", sessionId: null, deviceId: profile.deviceId, scopes: ["activity:read"],
  });
  return env.ACTIVITY_SERVICE.fetch(new Request(`https://activity.internal${path}`, {
    method: "POST", headers: {
      "content-type": "application/json", "x-skillar-principal": JSON.stringify(identity),
    }, body: JSON.stringify(input),
  }));
}

async function resolveEventDetail(request: Request, env: ActivityEnv, body: unknown) {
  const { detail, skillId } = serviceSessionEventDetailResultSchema.parse(body);
  let skillName: string | undefined;
  if (skillId !== undefined && (detail?.kind === "load" || detail?.kind === "read_file")) {
    const headers = new Headers();
    const cookie = request.headers.get("cookie");
    if (cookie !== null) headers.set("cookie", cookie);
    // Reuse the library's current browser authority, feature gate and account-scoped lookup.
    const skill = await privateSkillPagesRequest(new Request(new URL(`/api/skills/${skillId}`, request.url), {
      headers, signal: request.signal,
    }), env).then(async result => result.ok ? privateSkillDetailSchema.parse(await result.json()).skill : undefined)
      .catch(() => undefined);
    if (skill?.skillId === skillId) skillName = skill.name;
  }
  return dashboardSessionEventDetailResultSchema.parse({ detail, ...(skillName === undefined ? {} : { skillName }) });
}

/** Buffer before rechecking session/consent so logout cannot release an in-flight private result. */
async function release(
  request: Request, env: ActivityEnv, principal: BrowserPrincipal, response: Response,
  schema: z.ZodType, profile?: DashboardSource, consentVersion?: number,
): Promise<Response> {
  const body: unknown = await response.json();
  const result = response.ok && schema === serviceSessionEventDetailResultSchema
    ? await resolveEventDetail(request, env, body) : undefined;
  // Both are asked at once; neither answer is used unless the session one still names the same caller.
  const [current, consent] = await Promise.all([
    browserPrincipal(request, env), profile === undefined ? null : ownedConsent(env, principal, profile),
  ]);
  if (current === null || current.accountId !== principal.accountId ||
      current.generation !== principal.generation || current.sessionId !== principal.sessionId) {
    return activityError(401, "unauthorized");
  }
  if (profile !== undefined) {
    if (consent === null) return activityError(404, "not_found");
    if (consent.version !== consentVersion) return activityError(409, "consent_conflict");
  }
  if (!response.ok) {
    const error = z.object({ error: z.string().regex(/^[a-z][a-z0-9_]{0,99}$/) }).safeParse(body);
    return activityError(response.status, error.success ? error.data.error : "dashboard_unavailable");
  }
  return Response.json(result ?? schema.parse(body), { status: response.status, headers: noStore });
}

function profilesWindow(request: Request) {
  const query = new URL(request.url).searchParams;
  const fromMs = query.get("fromMs"), toMs = query.get("toMs");
  return fromMs === null && toMs === null ? undefined : dashboardActivityWindowSchema.parse({
    fromMs: fromMs === null || fromMs.trim() === "" ? undefined : Number(fromMs),
    toMs: toMs === null || toMs.trim() === "" ? undefined : Number(toMs),
  });
}

/**
 * The profiles read asked of the activity service once, which checks the session next to D1.
 * Null for anything but a complete answer (signed out, a new account, an older service): the ordinary path decides then.
 */
export async function profilesInOneCall(request: Request, env: ActivityEnv): Promise<Response | null> {
  const config = activityConfig(request, env);
  if (env.ACTIVITY_SERVICE === undefined || config === null) return null;
  const activityWindow = profilesWindow(request);
  const session = await readSession(request, config, Math.floor(Date.now() / 1000));
  if (session === null) return null;
  const response = await env.ACTIVITY_SERVICE.fetch(new Request(
    `https://activity.internal${dashboardServicePaths.sessionProfiles}`, {
      method: "POST", headers: {
        "content-type": "application/json",
        "x-skillar-session": JSON.stringify({ sub: session.sub, sid: session.sid, issuer: config.PUBLIC_ORIGIN }),
      },
      body: JSON.stringify({
        mcp: new URL(request.url).searchParams.get("mcp") === "1",
        uploads: true,
        ...(env.ACTIVITY_INGEST_ENABLED === "true" && activityWindow !== undefined ? { activityWindow } : {}),
      }),
    },
  ));
  if (!response.ok) return null;
  const profiles = dashboardProfilesSchema.safeParse(await response.json().catch(() => null));
  return profiles.success ? Response.json({
    ...profiles.data, ingestEnabled: profiles.data.ingestEnabled && env.ACTIVITY_INGEST_ENABLED === "true",
  }, { headers: noStore }) : null;
}

export async function dashboardRequest(
  request: Request, env: ActivityEnv, principal: BrowserPrincipal,
): Promise<Response> {
  if (!principal.scopes.includes("activity:read")) return activityError(403, "insufficient_scope");
  const path = new URL(request.url).pathname.replace(/\/$/, "");
  if (path === dashboardPaths.status && request.method === "GET") {
    return Response.json({ ok: true, version: "cloud", transport: "snapshot" }, { headers: noStore });
  }
  if (path === dashboardPaths.profiles && request.method === "GET") {
    const query = new URL(request.url).searchParams;
    const activityWindow = profilesWindow(request);
    const response = await service(env, principal, dashboardServicePaths.profiles,
      { disconnects: true, uploads: true, ...(env.ACTIVITY_INGEST_ENABLED === "true" && activityWindow !== undefined ? { activityWindow } : {}) });
    // core-minimum C: 기기 이름·최근 사용은 D1 devices가 원천이다(활동 서비스 변경 없이 제공).
    const [checked, rows, attached] = await Promise.all([
      release(request, env, principal, response, dashboardProfilesSchema),
      env.ACCOUNTS.prepare(
        `SELECT device_id, label, last_used_at FROM devices WHERE account_id=? AND revoked_at IS NULL`)
        .bind(principal.accountId).all(),
      query.get("mcp") === "1" ? mcpDevices(env.ACCOUNTS, principal.accountId) : new Map<string, string>(),
    ]);
    if (!checked.ok) return checked;
    const profiles = dashboardProfilesSchema.parse(await checked.json());
    const byDevice = new Map((rows.results ?? []).map(row => [row["device_id"], row]));
    return Response.json({
      ...profiles, ingestEnabled: profiles.ingestEnabled && env.ACTIVITY_INGEST_ENABLED === "true",
      devices: profiles.devices.map(device => {
        const local = byDevice.get(device.deviceId), mcpConnectionId = attached.get(device.deviceId);
        const named = local === undefined ? device : { ...device, label: local["label"] ?? null, lastUsedAt: local["last_used_at"] ?? null };
        return mcpConnectionId === undefined ? named : { ...named, mcpConnectionId };
      }),
    }, { headers: noStore });
  }
  if (request.method !== "POST") return activityError(404, "not_found");
  if (path === dashboardPaths.activityCounts) {
    const { profile, activityWindow, includeDailyCoverage } = dashboardActivityCountsRequestSchema.parse(await readBody(request, 4096));
    const saved = await ownedConsent(env, principal, profile);
    if (saved === null) return activityError(404, "not_found");
    const response = await service(env, principal, dashboardServicePaths.activityCounts,
      { sourceDomain: profile.sourceDomain, activityWindow, ...(includeDailyCoverage ? { includeDailyCoverage } : {}) }, profile);
    return release(request, env, principal, response, dashboardActivityCountsResultSchema, profile, saved.version);
  }
  if (![dashboardPaths.query, dashboardPaths.reportStatus, dashboardPaths.reportResult,
    dashboardPaths.evalCases, dashboardPaths.skillUsage, dashboardPaths.skillUsageBackfill,
    ...sessionRoutes.map(route => route.path), "/api/dashboard/commands", "/api/dashboard/commands/status"]
    .some(route => route === path)) return activityError(404, "not_found");
  if ((path === dashboardPaths.evalCases || path === "/api/dashboard/commands" ||
      path === dashboardPaths.skillUsageBackfill) &&
      env.ACTIVITY_INGEST_ENABLED !== "true") {
    return activityError(404, "not_found");
  }
  const input = await readBody(request, 256 * 1024);
  const parsed = path === dashboardPaths.query ? dashboardQuerySchema.parse(input) :
    path === "/api/dashboard/commands" ? sourceCommandRequestSchema.parse(input) :
    path === "/api/dashboard/commands/status" ? commandStatusRequestSchema.parse(input) :
    path === dashboardPaths.reportResult ? dashboardResultPartRequestSchema.parse(input) :
    path === dashboardPaths.evalCases ? dashboardEvalRequestSchema.parse(input) :
    sessionRoute(path) !== undefined ? sessionRoute(path)!.request.parse(input) :
    path === dashboardPaths.skillUsage ? dashboardSkillUsageSchema.parse(input) :
    path === dashboardPaths.skillUsageBackfill ? dashboardSkillUsageBackfillSchema.parse(input) :
    dashboardReferenceSchema.parse(input);
  const { profile } = parsed;
  const saved = await ownedConsent(env, principal, profile);
  if (saved === null) return activityError(404, "not_found");
  const consent = saved.consent;
  if (consent.mode !== "managed-content") return activityError(403, "consent_required");
  const needed = path === dashboardPaths.evalCases ? ["query"] : contentKinds;
  if (!needed.every(kind => consent.contentKinds.some(allowed => allowed === kind)) ||
      !consent.scope.projectIds.includes(`device:${profile.deviceId}`)) {
    return activityError(403, "content_not_allowed");
  }
  let servicePath: string;
  let body: unknown;
  let schema: z.ZodType;
  switch (path) {
    case "/api/dashboard/commands":
      body = sourceCommandRequestSchema.parse(input);
      servicePath = "/v1/activity/commands/enqueue";
      schema = commandStatusSchema;
      break;
    case "/api/dashboard/commands/status":
      body = commandStatusRequestSchema.parse(input);
      servicePath = "/v1/activity/commands/status";
      schema = commandStatusSchema;
      break;
    case dashboardPaths.query: {
      const query = dashboardQuerySchema.parse(input);
      const backfill = consent.backfill;
      body = reportRequestSchema.parse({
        schemaVersion: 1, requestId: query.requestId, ...profile,
        generation: principal.generation, consentVersion: saved.version,
        projectId: `device:${profile.deviceId}`, rootId: null,
        range: backfill?.range ?? { fromMs: consent.grantedAtMs, toMs: 8_640_000_000_000_000 },
        backfill: backfill === undefined ? null : {
          version: backfill.version, snapshotId: backfill.snapshotId, journalCut: backfill.journalCut,
        },
        tz: query.tz, query: query.query,
      });
      servicePath = "/v1/activity/query";
      schema = dashboardReportStatusSchema;
      break;
    }
    case dashboardPaths.skillUsage: {
      const { days } = dashboardSkillUsageSchema.parse(input);
      const backfill = consent.backfill;
      body = {
        ...(days === undefined ? {} : { days }),
        ...profile, generation: principal.generation, consentVersion: saved.version,
        projectId: `device:${profile.deviceId}`, rootId: null,
        range: backfill?.range ?? { fromMs: consent.grantedAtMs, toMs: 8_640_000_000_000_000 },
        backfill: backfill === undefined ? null : {
          version: backfill.version, snapshotId: backfill.snapshotId, journalCut: backfill.journalCut,
        },
      };
      servicePath = "/v1/activity/skill-usage";
      schema = dashboardSkillUsageResultSchema;
      break;
    }
    case dashboardPaths.overview:
    case dashboardPaths.sessions:
    case dashboardPaths.sessionsCount:
    case dashboardPaths.sessionsFilterOptions:
    case dashboardPaths.sessionsMetrics:
    case dashboardPaths.sessionEventDetail:
    case dashboardPaths.sessionEventDetails:
    case dashboardPaths.sessionsEvents:
    case dashboardPaths.skillReads: {
      const route = sessionRoute(path)!;
      // 서비스는 스코프(기기·출처·세대·동의 범위)만 신뢰하는 서버 생성 값으로 받는다. requestId는 넘기지 않는다.
      const { profile: _profile, requestId: _requestId, ...filters } = route.request.parse(input) as
        Record<string, unknown> & { profile: DashboardSource; requestId: string };
      const backfill = consent.backfill;
      body = {
        ...filters,
        ...(path === dashboardPaths.sessionEventDetail ? { includeSkillId: true } : {}),
        ...profile, generation: principal.generation, consentVersion: saved.version,
        projectId: `device:${profile.deviceId}`, rootId: null,
        range: backfill?.range ?? { fromMs: consent.grantedAtMs, toMs: 8_640_000_000_000_000 },
        backfill: backfill === undefined ? null : {
          version: backfill.version, snapshotId: backfill.snapshotId, journalCut: backfill.journalCut,
        },
      };
      servicePath = route.servicePath;
      schema = route.result;
      break;
    }
    case dashboardPaths.skillUsageBackfill: {
      const { maxBatches } = dashboardSkillUsageBackfillSchema.parse(input);
      const backfill = consent.backfill;
      body = {
        ...(maxBatches === undefined ? {} : { maxBatches }),
        ...profile, generation: principal.generation, consentVersion: saved.version,
        projectId: `device:${profile.deviceId}`, rootId: null,
        range: backfill?.range ?? { fromMs: consent.grantedAtMs, toMs: 8_640_000_000_000_000 },
        backfill: backfill === undefined ? null : {
          version: backfill.version, snapshotId: backfill.snapshotId, journalCut: backfill.journalCut,
        },
      };
      servicePath = "/v1/activity/skill-usage/backfill";
      schema = dashboardSkillUsageBackfillResultSchema;
      break;
    }
    case dashboardPaths.evalCases:
      body = dashboardEvalRequestSchema.parse(input);
      servicePath = dashboardServicePaths.evalCases;
      schema = dashboardEvalReceiptSchema;
      break;
    case dashboardPaths.reportResult: {
      const result = dashboardResultPartRequestSchema.parse(input);
      body = { ...profile, generation: principal.generation, jobId: result.jobId, part: result.part };
      servicePath = "/v1/activity/reports/result";
      schema = dashboardResultPartSchema;
      break;
    }
    default: {
      const reference = dashboardReferenceSchema.parse(input);
      body = { ...profile, generation: principal.generation, jobId: reference.jobId };
      servicePath = "/v1/activity/reports/status";
      schema = dashboardReportStatusSchema;
    }
  }
  const response = await service(env, principal, servicePath, body, profile);
  return release(request, env, principal, response, schema, profile, saved.version);
}
