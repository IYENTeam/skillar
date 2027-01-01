import { mcpDevices } from "./mcp-devices.ts";
import { z } from "zod";
import { DISCONNECT_NOT_ACCEPTED, dashboardPaths, dashboardServicePaths, disconnectAnswerSchema } from "../../shared/dist/activity-dashboard.js";
import { AuthenticationError } from "./auth.ts";
import {
  activityConfig, activityError, browserPrincipal, noStore,
} from "./activity-auth.ts";
import type { ActivityEnv } from "./activity-auth.ts";
import { connectorScopeSchema } from "./activity-auth.ts";
import { privateSkillPagesRequest } from "./private-skills.ts";
import {
  exchangeDeviceGrant, issueDeviceGrant, readDevicePrincipal, renewDeviceToken, revokeDevice,
} from "./device-auth.ts";
import { currentDeviceConsent, readDeviceConsent, setDeviceConsent } from "./activity-consent.ts";
import {
  approvePendingCode, createPendingCode, pollPendingCode, readPendingCode, readRevocation,
} from "./device-pending.ts";
import { ActivityRequestError, readBody } from "./activity-body.ts";
import { dashboardRequest, profilesInOneCall } from "./activity-dashboard.ts";
import { eventRequest } from "./activity-events.ts";
import { privatePackPagesRequest } from "./private-packs.ts";
import { activityDeletionRequest } from "./activity-deletion.ts";

const grantRequestSchema = z.strictObject({
  scopes: z.array(connectorScopeSchema).min(1).max(4).readonly(),
});
const exchangeSchema = z.strictObject({ grant: z.string().min(32).max(128) });
const deviceListSchema = z.array(z.strictObject({
  deviceId: z.string(), createdAt: z.number(), revokedAt: z.number().nullable(),
  label: z.string().nullable(), lastUsedAt: z.number().nullable(),
}));

const batchSchema = z.strictObject({
  path: z.enum(["/api/dashboard/overview", "/api/dashboard/sessions", "/api/dashboard/skill-usage", "/api/dashboard/activity-counts"]),
  // A request may invoke at most 32 Workers, and each body invokes the activity service once.
  bodies: z.array(z.unknown()).min(1).max(30),
});

/**
 * One request for the same read over many sources. Each body goes through the single route with the caller's own
 * headers, so it is authenticated, checked and released exactly as if it had been sent alone.
 */
async function batchRequest(request: Request, env: ActivityEnv): Promise<Response> {
  const { path, bodies } = batchSchema.parse(await readBody(request, 256 * 1024));
  const headers = new Headers(request.headers);
  headers.delete("content-length");
  const answers = await Promise.all(bodies.map(async body => {
    const answer = await activityRequest(new Request(new URL(path, request.url), { method: "POST", headers, body: JSON.stringify(body) }), env);
    return { status: answer.status, body: await answer.json().catch(() => null) };
  }));
  return Response.json({ answers }, { headers: noStore });
}

/** Empty when the activity service cannot answer; the device asks again later. */
async function lastUpload(env: ActivityEnv, principal: object & { readonly scopes: readonly string[] }) {
  const response = await env.ACTIVITY_SERVICE?.fetch(new Request("https://activity.internal/v1/activity/last-upload", {
    method: "POST", body: "{}", headers: { "content-type": "application/json", "x-skillar-principal": JSON.stringify({
      ...principal, scopes: principal.scopes.filter(scope => scope === "activity:read" || scope === "activity:ingest"),
    }) },
  }));
  return response?.ok ? z.strictObject({ lastUploadAtMs: z.number().int().nullable() }).parse(await response.json()) : {};
}

async function handle(request: Request, env: ActivityEnv): Promise<Response> {
  if (env.ACTIVITY_ENABLED !== "true") {
    const path = new URL(request.url).pathname.replace(/\/$/, "");
    const dashboardList = request.method === "GET" && (path === "/api/devices" || path === "/api/dashboard/profiles");
    return activityError(404, dashboardList ? "activity_disabled" : "not_found");
  }
  const config = activityConfig(request, env);
  if (config === null) return activityError(403, "invalid_host");
  const url = new URL(request.url);
  const origin = request.headers.get("origin");
  if (origin !== null && origin !== url.origin) return activityError(403, "invalid_origin");
  const path = url.pathname.replace(/\/$/, "");

  if (path === "/v1/devices/exchange" && request.method === "POST") {
    const { grant } = exchangeSchema.parse(await readBody(request));
    const result = await exchangeDeviceGrant(grant, env, config.PUBLIC_ORIGIN);
    return result === null ? activityError(401, "invalid_grant") :
      Response.json(result, { headers: noStore });
  }
  if (path === "/v1/devices/pending" && request.method === "POST") {
    const issued = await createPendingCode(await readBody(request), env);
    return issued === null ? activityError(409, "device_revoked") :
      Response.json(issued, { status: 201, headers: noStore });
  }
  if (path === "/v1/devices/pending/revoked" && request.method === "POST") {
    return Response.json(await readRevocation(await readBody(request), env), { headers: noStore });
  }
  if (path === "/v1/devices/pending/poll" && request.method === "POST") {
    const outcome = await pollPendingCode(await readBody(request), env, config.PUBLIC_ORIGIN);
    switch (outcome.kind) {
      case "issued": {
        const { kind: _, ...issued } = outcome;
        return Response.json(issued, { headers: noStore });
      }
      case "pending":
        return Response.json({ state: "pending", retryAfter: 5 }, { status: 202, headers: noStore });
      case "throttled": return activityError(429, "poll_too_fast");
      case "consumed": return activityError(410, "gone");
      default: return activityError(404, "not_found");
    }
  }
  if (path.startsWith("/v1/")) {
    const principal = await readDevicePrincipal(request, env);
    if (principal === null) return activityError(401, "unauthorized");
    if (path === "/v1/devices/renew" && request.method === "POST") {
      const renewed = await renewDeviceToken(request, env);
      return renewed === null ? activityError(401, "unauthorized") : Response.json(renewed, { headers: noStore });
    }
    if (path === "/v1/devices/self" && request.method === "GET") {
      const consent = await currentDeviceConsent(env, principal);
      return Response.json({
        accountId: principal.accountId, deviceId: principal.deviceId,
        generation: principal.generation, shardId: principal.shardId,
        scopes: principal.scopes,
        ingestEnabled: env.ACTIVITY_INGEST_ENABLED === "true" && env.ACTIVITY_SERVICE !== undefined,
        ...consent,
        // Only for a client that asks (an earlier one rejects an unknown key), and only while uploads are on.
        ...(url.searchParams.get("lastUpload") === "1" && consent.consent.mode === "managed-content"
          ? await lastUpload(env, principal) : {}),
      }, { headers: noStore });
    }
    const migration = /^\/v1\/activity\/migrations\/(begin|status|page|complete|export|rollback)$/.exec(path);
    const report = /^\/v1\/activity\/reports\/(status|result)$/.test(path);
    const command = /^\/v1\/activity\/commands\/(poll|ack)$/.test(path);
    if ((path === "/v1/activity/chunks" || path === "/v1/activity/batches" ||
        path === "/v1/activity/export" || path === "/v1/activity/query" ||
        path === "/v1/activity/context" || path === "/v1/activity/context/read" ||
        report || command || migration !== null) &&
        request.method === "POST") {
      const readOnly = path === "/v1/activity/export" || path === "/v1/activity/query" ||
        path === "/v1/activity/context/read" || report ||
        migration?.[1] === "status" || migration?.[1] === "export";
      if ((!readOnly && env.ACTIVITY_INGEST_ENABLED !== "true") || env.ACTIVITY_SERVICE === undefined) {
        return activityError(404, "not_found");
      }
      if (!principal.scopes.includes(readOnly ? "activity:read" : "activity:ingest")) {
        return activityError(403, "insufficient_scope");
      }
      // The internal Worker has no public routes. Forward only server-created
      // identity, never caller-supplied headers, cookies or authorization.
      const headers = new Headers({
        "content-type": request.headers.get("content-type") ?? "",
        "x-skillar-principal": JSON.stringify({
          ...principal,
          scopes: principal.scopes.filter(scope => scope === "activity:read" || scope === "activity:ingest"),
        }),
      });
      const forwarded = new Request(`https://activity.internal${path}`, request);
      return env.ACTIVITY_SERVICE.fetch(new Request(forwarded, { headers }));
    }
    if (path === "/v1/activity/status" && request.method === "GET") {
      if (!principal.scopes.includes("activity:read")) return activityError(403, "insufficient_scope");
      return Response.json({
        accountId: principal.accountId, deviceId: principal.deviceId,
        generation: principal.generation, shardId: principal.shardId,
        stage: "foundation", dashboardConnected: false,
      }, { headers: noStore });
    }
    return activityError(404, "not_found");
  }
  if (path === dashboardPaths.profiles && request.method === "GET") {
    const answer = await profilesInOneCall(request, env);
    if (answer !== null) return answer;
  }
  const principal = await browserPrincipal(request, env);
  if (principal === null) return activityError(401, "unauthorized");
  if (path === "/api/changes" || path.startsWith("/api/events/")) return eventRequest(request, env, principal);
  if (path === "/api/dashboard/batch" && request.method === "POST") return batchRequest(request, env);
  if (path.startsWith("/api/dashboard/")) return dashboardRequest(request, env, principal);
  if (path === "/api/activity/status" && request.method === "GET") {
    return Response.json({
      accountId: principal.accountId, generation: principal.generation,
      shardId: principal.shardId, stage: "foundation", dashboardConnected: false,
    }, { headers: noStore });
  }
  if (path === "/api/devices" && request.method === "GET") {
    const [rows, attached] = await Promise.all([
      env.ACCOUNTS.prepare(`SELECT device_id AS deviceId,
        created_at AS createdAt, revoked_at AS revokedAt,
        label AS label, last_used_at AS lastUsedAt FROM devices
        WHERE account_id=? ORDER BY device_id`).bind(principal.accountId).all(),
      mcpDevices(env.ACCOUNTS, principal.accountId),
    ]);
    return Response.json({ devices: deviceListSchema.parse(rows.results).map(device => {
      const mcpConnectionId = attached.get(device.deviceId);
      return mcpConnectionId === undefined ? device : { ...device, mcpConnectionId };
    }) }, { headers: noStore });
  }
  const pendingRead = /^\/api\/devices\/pending\/([^/]+)$/.exec(path);
  if (pendingRead?.[1] !== undefined && request.method === "GET") {
    const summary = await readPendingCode(decodeURIComponent(pendingRead[1]), env);
    // Store keeps epoch seconds; the page renders with Date(ms), so the API
    // exposes epoch milliseconds under an explicit name.
    return summary === null ? activityError(404, "not_found") :
      Response.json({ deviceLabel: summary.deviceLabel, scopes: summary.scopes,
        upgrade: summary.upgrade, expiresAtMs: summary.expiresAt * 1000 }, { headers: noStore });
  }
  if (!principal.scopes.includes("device:manage")) return activityError(403, "insufficient_scope");
  if (path === "/api/devices/pending/approve" && request.method === "POST") {
    const clientIp = request.headers.get("cf-connecting-ip") ?? "unknown";
    const outcome = await approvePendingCode(principal, await readBody(request), env, clientIp);
    switch (outcome.kind) {
      case "approved": return Response.json({ deviceId: outcome.deviceId }, { headers: noStore });
      case "conflict": return activityError(409, "consent_conflict");
      case "limited": return activityError(429, "rate_limited");
      default: return activityError(404, "not_found");
    }
  }
  const consent = /^\/api\/devices\/([^/]+)\/consent$/.exec(path);
  if (consent?.[1] !== undefined) {
    const deviceId = decodeURIComponent(consent[1]);
    if (request.method === "GET") return readDeviceConsent(principal, deviceId, env);
    if (request.method === "POST") {
      return setDeviceConsent(principal, deviceId, await readBody(request, 256 * 1024), env);
    }
  }
  if (path === "/api/devices/grants" && request.method === "POST") {
    const { scopes } = grantRequestSchema.parse(await readBody(request));
    return Response.json(await issueDeviceGrant(principal, scopes, env), { status: 201, headers: noStore });
  }
  const revoke = /^\/api\/devices\/([^/]+)\/revoke$/.exec(path);
  if (revoke?.[1] !== undefined && request.method === "POST") {
    const deviceId = z.string().min(1).max(512).parse(decodeURIComponent(revoke[1]));
    if (env.ACTIVITY_SERVICE !== undefined) {
      const response = await env.ACTIVITY_SERVICE.fetch(new Request(
        `https://activity.internal${dashboardServicePaths.disconnectHistoricalDevice}`, {
          method: "POST", headers: { "content-type": "application/json", "x-skillar-principal": JSON.stringify(principal) },
          body: JSON.stringify({ deviceId }),
        },
      ));
      if (response.status === 404) return activityError(404, "not_found");
      if (response.status === 503 && z.object({ error: z.literal(DISCONNECT_NOT_ACCEPTED) }).safeParse(await response.json()).success) {
        return activityError(503, DISCONNECT_NOT_ACCEPTED);
      }
      // Any other failure leaves the outcome open: the browser asks for the state instead of submitting again.
      if (!response.ok) return activityError(503, "activity_unavailable");
      return Response.json(disconnectAnswerSchema.parse(await response.json()), { status: response.status, headers: noStore });
    } else if (env.ACTIVITY_INGEST_ENABLED === "true") {
      return activityError(503, DISCONNECT_NOT_ACCEPTED);
    }
    const changed = await revokeDevice(principal, deviceId, env);
    return changed ? Response.json({ revoked: true, disconnect: "completed" }, { headers: noStore }) : activityError(404, "not_found");
  }
  return activityError(404, "not_found");
}

export async function activityRequest(request: Request, env: ActivityEnv): Promise<Response> {
  try {
    const path = new URL(request.url).pathname;
    if (path.replace(/\/$/, "") === "/api/activity/deletion") {
      return await activityDeletionRequest(request, env);
    }
    if (path.startsWith("/api/packs/") || path.startsWith("/v1/packs/")) {
      return await privatePackPagesRequest(request, env);
    }
    if (path === "/api/skills" || path.startsWith("/api/skills/") ||
        path === "/v1/skills" || path.startsWith("/v1/skills/")) {
      return await privateSkillPagesRequest(request, env);
    }
    return await handle(request, env);
  } catch (error) {
    if (error instanceof AuthenticationError) return activityError(401, "unauthorized");
    if (error instanceof z.ZodError || error instanceof ActivityRequestError || error instanceof URIError) {
      return activityError(400, "invalid_request");
    }
    // HTTP boundary: fail closed without logging secrets or database internals.
    if (error instanceof Error) return activityError(503, "activity_unavailable");
    throw error;
  }
}
