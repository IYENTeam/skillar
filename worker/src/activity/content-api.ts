import { readCountingActivity } from "./activity-counts.ts";
import { readOverview, readSessionCount, readSessionEvents, readSessionFilterOptions, readSessionList, readSessionMetrics, readSkillReads } from "./session-api.ts";
import { z } from "zod";
import { readSessionEventDetail } from "./session-event-detail.ts";
import { readSessionEventDetails } from "./session-event-details.ts";
import { deploymentOriginSchema, isDeploymentOrigin } from "../../../shared/deployment-origin.ts";
import {
  accountIdSchema, ActivityContractError, deviceIdSchema, MAX_BATCH_BYTES, sourceDomainSchema,
} from "../../../shared/activity-schema.ts";
import { ContentContractError } from "../../../shared/activity-content.ts";
import { ContentConsentError } from "./content-consent.ts";
import { sweepContent } from "./content-db.ts";
import type { ContentEnv } from "./content-env.ts";
import type { ReportEnv } from "./report-types.ts";
import { ReportError } from "./report-types.ts";
import { dispatchPendingReports, reportResult, reportStatus, startReport } from "./report-api.ts";
import { backfillSkillUsage, readSkillUsage } from "./skill-usage.ts";
import { sweepReports } from "./report-objects.ts";
import { commitRuntime, readRuntimeContext } from "./runtime-api.ts";
import { RuntimeError } from "./runtime-store.ts";
import { ContentStorageError } from "./content-keys.ts";
import { storeContentChunk } from "./content-objects.ts";
import { acceptContentBatch } from "./content-service.ts";
import { exportContent } from "./export-service.ts";
import { ManagedCryptoError } from "./crypto.ts";
import { ActivityLedgerError } from "./types.ts";
import type { IngestPrincipal } from "./types.ts";
import {
  beginMigration, completeMigration, exportMigration, migrationStatus,
  rollbackMigration, stageMigrationPage, MigrationError,
} from "./migrations.ts";
import { MigrationContractError } from "../../../shared/activity-sync.ts";
import { DISCONNECT_NOT_ACCEPTED, dashboardServicePaths } from "../../../shared/activity-dashboard.ts";
import { dashboardProfiles, deviceLastUpload } from "./dashboard-profiles.ts";
import { sessionProfiles } from "./session-profiles.ts";
import { DashboardEvalError, storeDashboardEvalCase } from "./dashboard-eval.ts";
import { sweepDashboardEvalCases } from "./dashboard-eval-cleanup.ts";
import { accountEventsRequest } from "./account-events.ts";
import { dispatchAccountEvents } from "./event-dispatch.ts";
import { sweepAccountChanges } from "./event-replay.ts";
import { dispatchAccountControls } from "./event-controls.ts";
import { privateSkillsRequest } from "../private-skills/api.ts";
import { PRIVATE_SKILL_SERVICE_PREFIX } from "../../../shared/private-skills.ts";
import { privateMcpObservationRequest } from "../private-mcp/telemetry-api.ts";
import { commandsRequest } from "./commands.ts";
import { privatePacksRequest } from "./private-packs.ts";
import { sweepPrivatePacks } from "./private-packs-cleanup.ts";
import { sweepCommands } from "./commands-cleanup.ts";
import { acceleratorStatus, acceleratorStatusPath } from "./accelerator.ts";
import { deletionRequest } from "./deletion-api.ts";
import { sweepDeletions } from "./deletion-cleanup.ts";
import { sweepPendingCodes } from "./pending-cleanup.ts";
import { sweepRuntimeContexts } from "./runtime-cleanup.ts";
import { sweepPrivateSkills } from "../private-skills/retention.ts";
import { disconnectHistoricalDevice, blockRevokedHistoricalDevices, retryHistoricalDisconnects } from "./historical-disconnect.ts";
import { projectPendingHistoricalOverviews } from "./historical-overview.ts";
import { projectPendingHistoricalSkillUsage } from "./historical-skill-usage.ts";
import { fillSkillReadIndex } from "./skill-read-fill.ts";
import { fillSkillScreens } from "./skill-screen-fill.ts";
import { sweepSourceContent } from "./content-retention.ts";

const internalPrincipalSchema = z.strictObject({
  kind: z.literal("device"), accountId: accountIdSchema, deviceId: deviceIdSchema,
  generation: z.number().int().positive(), shardId: z.literal("activity-00"),
  issuer: deploymentOriginSchema,
  sessionId: z.null(),
  scopes: z.array(z.enum(["activity:read", "activity:ingest"])).min(1).readonly(),
}).readonly();
const headers = { "cache-control": "no-store", "x-content-type-options": "nosniff" };
const runtimeReadSchema = z.strictObject({
  sourceDomain: sourceDomainSchema, sequence: z.number().int().positive().optional(),
});
const migrationHandlers = new Map<string,
  (env: ContentEnv, principal: IngestPrincipal, input: unknown) => Promise<unknown>>([
  ["/v1/activity/migrations/begin", beginMigration],
  ["/v1/activity/migrations/status", migrationStatus],
  ["/v1/activity/migrations/page", stageMigrationPage],
  ["/v1/activity/migrations/complete", completeMigration],
  ["/v1/activity/migrations/export", exportMigration],
  ["/v1/activity/migrations/rollback", rollbackMigration],
]);
class ContentHttpError extends Error {
  constructor(readonly status: 400 | 413 | 415, readonly code: string) {
    super(code);
    this.name = "ContentHttpError";
  }
}
async function body(request: Request): Promise<unknown> {
  if (!request.headers.get("content-type")?.startsWith("application/json") || request.body === null) {
    throw new ContentHttpError(415, "json_required");
  }
  const reader = request.body.getReader();
  const parts: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) break;
      length += part.value.byteLength;
      if (length > MAX_BATCH_BYTES) {
        await reader.cancel();
        throw new ContentHttpError(413, "batch_too_large");
      }
      parts.push(part.value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) { bytes.set(part, offset); offset += part.length; }
  return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
}

/**
 * Service-binding entrypoint only: routes=[], workers_dev=false, preview_urls=false.
 * Pages authenticates the device and replaces identity headers before forwarding.
 */
export async function activityContentRequest(request: Request, env: ReportEnv): Promise<Response> {
  const url = new URL(request.url);
  const activityReceivedAtMs = env.MCP_SEARCH_PROVIDER_DIAGNOSTICS === "1" && request.method === "POST" &&
    url.pathname === `${PRIVATE_SKILL_SERVICE_PREFIX}/mcp/search`
    ? Date.now() : undefined;
  const deletionResponse = await deletionRequest(request, env);
  if (deletionResponse !== null) return deletionResponse;
  const observationResponse = await privateMcpObservationRequest(request, env);
  if (observationResponse !== null) return observationResponse;
  const privateResponse = await privateSkillsRequest(request, env, activityReceivedAtMs);
  if (privateResponse !== null) return privateResponse;
  const commandResponse = await commandsRequest(request, env);
  if (commandResponse !== null) return commandResponse;
  const packResponse = await privatePacksRequest(request, env);
  if (packResponse !== null) return packResponse;
  if (url.pathname.startsWith("/v1/activity/events/")) {
    if (env.ACCOUNT_HUB === undefined) return Response.json({ error: "not_found" }, { status: 404, headers });
    return await accountEventsRequest(request, { ...env, ACCOUNT_HUB: env.ACCOUNT_HUB }) ??
      Response.json({ error: "not_found" }, { status: 404, headers });
  }
  const disconnectHistorical = url.pathname === dashboardServicePaths.disconnectHistoricalDevice;
  const readOnly = url.pathname === dashboardServicePaths.profiles ||
    url.pathname === dashboardServicePaths.sessionProfiles || url.pathname === "/v1/activity/migrations/status" ||
    url.pathname === "/v1/activity/migrations/export" || url.pathname === "/v1/activity/export" ||
    url.pathname === "/v1/activity/query" || url.pathname === "/v1/activity/reports/status" ||
    url.pathname === "/v1/activity/reports/result" || url.pathname === "/v1/activity/context/read" ||
    url.pathname === "/v1/activity/skill-usage" || url.pathname === "/v1/activity/last-upload" ||
    url.pathname === acceleratorStatusPath;
  if (!readOnly && !disconnectHistorical && env.ACTIVITY_INGEST_ENABLED !== "true") {
    return Response.json({ error: "not_found" }, { status: 404, headers });
  }
  if (url.origin !== "https://activity.internal" || request.method !== "POST") {
    return Response.json({ error: "not_found" }, { status: 404, headers });
  }
  try {
    if (url.pathname === dashboardServicePaths.sessionProfiles) {
      const session = request.headers.get("x-skillar-session");
      if (session === null) return Response.json({ error: "unauthorized" }, { status: 401, headers });
      return Response.json(await sessionProfiles(env, JSON.parse(session), await body(request)), { headers });
    }
    const identity = request.headers.get("x-skillar-principal");
    if (identity === null) return Response.json({ error: "unauthorized" }, { status: 401, headers });
    if (disconnectHistorical) {
      const outcome = await disconnectHistoricalDevice(env, JSON.parse(identity), await body(request));
      if (outcome === "not_found") return Response.json({ error: "not_found" }, { status: 404, headers });
      if (outcome === "not_accepted") return Response.json({ error: DISCONNECT_NOT_ACCEPTED }, { status: 503, headers });
      const revoked = outcome === "completed";
      return Response.json({ revoked, disconnect: outcome }, { status: revoked ? 200 : 202, headers });
    }
    if (url.pathname === dashboardServicePaths.profiles) {
      return Response.json(await dashboardProfiles(env, JSON.parse(identity), await body(request)), { headers });
    }
    const principal = internalPrincipalSchema.parse(JSON.parse(identity));
    if (!isDeploymentOrigin(principal.issuer, env)) throw new ActivityLedgerError("forbidden");
    const path = url.pathname;
    if (path === "/v1/activity/last-upload") {
      return Response.json(await deviceLastUpload(env, principal), { headers });
    }
    if (path === acceleratorStatusPath) {
      return Response.json(acceleratorStatus(), { headers });
    }
    if (path === dashboardServicePaths.evalCases) {
      return Response.json(await storeDashboardEvalCase(env, principal, await body(request)), { status: 201, headers });
    }
    if (path === "/v1/activity/query") {
      return Response.json(await startReport(env, principal, await body(request)), { status: 202, headers });
    }
    if (path === "/v1/activity/reports/status") {
      return Response.json(await reportStatus(env, principal, await body(request)), { headers });
    }
    if (path === "/v1/activity/reports/result") {
      return Response.json(await reportResult(env, principal, await body(request)), { headers });
    }
    if (path === "/v1/activity/context") {
      return Response.json(await commitRuntime(env, principal, await body(request)), { headers });
    }
    if (path === "/v1/activity/context/read") {
      return Response.json(await readRuntimeContext(env, principal, runtimeReadSchema.parse(await body(request))), { headers });
    }
    if (path === "/v1/activity/export") {
      return Response.json(await exportContent(env, principal, await body(request)), { headers });
    }
    const migration = migrationHandlers.get(path);
    if (migration !== undefined) {
      return Response.json(await migration(env, principal, await body(request)), { headers });
    }
    if (path === "/v1/activity/chunks") {
      return Response.json(await storeContentChunk(env, principal, await body(request)), {
        status: 201, headers,
      });
    }
    if (path === "/v1/activity/batches") {
      return Response.json(await acceptContentBatch(env, principal, await body(request)), { headers });
    }
    if (path === "/v1/activity/skill-usage") {
      return Response.json(await readSkillUsage(env, principal, await body(request)), { headers });
    }
    if (path === "/v1/activity/skill-usage/backfill") {
      return Response.json(await backfillSkillUsage(env, principal, await body(request)), { headers });
    }
    if (path === dashboardServicePaths.activityCounts) {
      return Response.json(await readCountingActivity(env, principal, await body(request)), { headers });
    }
    if (path === "/v1/activity/overview") {
      return Response.json(await readOverview(env, principal, await body(request)), { headers });
    }
    if (path === "/v1/activity/sessions") {
      return Response.json(await readSessionList(env, principal, await body(request)), { headers });
    }
    if (path === "/v1/activity/sessions/count") {
      return Response.json(await readSessionCount(env, principal, await body(request)), { headers });
    }
    if (path === "/v1/activity/sessions/filter-options") {
      return Response.json(await readSessionFilterOptions(env, principal, await body(request)), { headers });
    }
    if (path === "/v1/activity/sessions/metrics") {
      return Response.json(await readSessionMetrics(env, principal, await body(request)), { headers });
    }
    if (path === "/v1/activity/skills/reads") {
      return Response.json(await readSkillReads(env, principal, await body(request)), { headers });
    }
    if (path === "/v1/activity/sessions/event-detail") {
      return Response.json(await readSessionEventDetail(env, principal, await body(request)), { headers });
    }
    if (path === "/v1/activity/sessions/event-details") {
      return Response.json(await readSessionEventDetails(env, principal, await body(request)), { headers });
    }
    if (path === "/v1/activity/sessions/events") {
      return Response.json(await readSessionEvents(env, principal, await body(request)), { headers });
    }
    return Response.json({ error: "not_found" }, { status: 404, headers });
  } catch (error) {
    if (error instanceof ActivityLedgerError || error instanceof ContentStorageError ||
        error instanceof ContentConsentError || error instanceof ContentHttpError ||
        error instanceof MigrationError || error instanceof MigrationContractError ||
        error instanceof ReportError || error instanceof RuntimeError || error instanceof DashboardEvalError) {
      return Response.json({ error: error.code }, { status: error.status, headers });
    }
    if (error instanceof ActivityContractError) {
      return Response.json({ error: error.code }, { status: 403, headers });
    }
    if (error instanceof ContentContractError || error instanceof ManagedCryptoError) {
      return Response.json({ error: error.code }, { status: 400, headers });
    }
    if (error instanceof z.ZodError || error instanceof SyntaxError || error instanceof TypeError) {
      return Response.json({ error: "invalid_request" }, { status: 400, headers });
    }
    // HTTP boundary: no body, token, crypto material or database details in logs.
    if (error instanceof Error) {
      // 분류되지 않은 실패의 진단: 경로와 오류 이름뿐(메시지·본문·식별자는 남기지 않는다).
      console.error(JSON.stringify({ event: "activity_unclassified_error", route: url.pathname, name: error.name }));
      return Response.json({ error: "content_unavailable" }, { status: 503, headers });
    }
    throw error;
  }
}

export default {
  async fetch(request: Request, env: ReportEnv, context: ExecutionContext) {
    const response = await activityContentRequest(request, env);
    if (response.ok && request.method === "POST" && env.ACCOUNT_HUB !== undefined &&
        !new URL(request.url).pathname.startsWith("/v1/activity/events/")) {
      context.waitUntil(dispatchAccountEvents({ ...env, ACCOUNT_HUB: env.ACCOUNT_HUB }));
    }
    return response;
  },
  scheduled(event: ScheduledController, env: ReportEnv, context: ExecutionContext) {
    if (event.cron === "*/2 * * * *") {
      context.waitUntil(Promise.all([retryHistoricalDisconnects(env),
        blockRevokedHistoricalDevices(env).then(() => projectPendingHistoricalOverviews(env))
          .then(() => projectPendingHistoricalSkillUsage(env)).then(() => fillSkillReadIndex(env)),
        fillSkillScreens(env)]));
      return;
    }
    if (event.cron === "* * * * *") {
      context.waitUntil(sweepDeletions(env));
      context.waitUntil(sweepPendingCodes(env));
      if (env.ACCOUNT_HUB !== undefined) {
        const hub = env.ACCOUNT_HUB;
        context.waitUntil(dispatchAccountControls(env).then(() =>
          dispatchAccountEvents({ ...env, ACCOUNT_HUB: hub })));
      }
      return;
    }
    context.waitUntil(Promise.all([
      sweepContent(env.ACTIVITY, env.ACTIVITY_RAW, { limit: 25 }),
      sweepReports(env, Date.now(), 25), dispatchPendingReports(env, 5),
      sweepDashboardEvalCases(env, Date.now(), 25), sweepAccountChanges(env.ACTIVITY),
      sweepPrivatePacks(env, 25),
      sweepCommands(env, { limit: 25 }),
      sweepRuntimeContexts(env, { limit: 25 }), sweepPrivateSkills(env, { limit: 5, objectLimit: 25 }),
      sweepSourceContent(env, { limit: 25 }),
    ]));
  },
};
