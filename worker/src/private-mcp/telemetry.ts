import { contentKinds } from "../../../shared/activity-schema.ts";
import { consentSchema } from "../../../shared/activity-consent.ts";
import { z } from "zod";
import type { McpObservationContext } from "../../../shared/mcp-auth.ts";
import { contentRowSchema } from "../../../shared/activity-content.ts";
import type { ContentRow } from "../../../shared/activity-content.ts";
import type { Candidate } from "../../../shared/facts/types.ts";
import type { ContentEnv } from "../activity/content-env.ts";
import { acceptContentBatch } from "../activity/content-service.ts";
import { commitRuntime } from "../activity/runtime-api.ts";
import { isOmoMcpClient } from "./observation-identity.ts";
import {
  initializeMcpSource, mcpIngestPrincipal, mcpRecordingEnv, requireMcpRecording, uploadMcpContent,
} from "./telemetry-source.ts";

export { mcpSourceStatements } from "./telemetry-source.ts";
export type McpSearchObservation = {
  readonly query: string; readonly traceId: string;
  readonly mode: "discovery" | "automatic" | "explicit";
  readonly candidates: readonly Candidate[]; readonly total: number; readonly elapsedMs: number;
  readonly abstained?: { readonly reason: "empty_query" | "no_overlap" | "below_threshold" | "explicit_only" | "permission_denied";
    readonly hint: string };
};
export type McpReadObservation = {
  readonly uri: string; readonly skillUri: string; readonly path: string;
  readonly bytes: number; readonly manifestDigest: string; readonly traceId?: string;
};

async function record(env: ContentEnv, context: McpObservationContext, observation: {
  readonly kind: "search" | "load" | "read_file"; readonly traceId: string | null;
  readonly skillUri: string | null; readonly data: object; readonly manifestDigest?: string;
}) {
  if (!context.recordActivity) return false;
  // Temporary dev diagnosis: the step and timing of a failing observation, never its content.
  const started = Date.now();
  let step = "consent";
  const at = (next: string) => { console.log("mcp_observation_step", step, Date.now() - started); step = next; };
  try {
  // The account may have switched this connection's recording off; searching and reading must keep working.
  const chosen = await env.ACCOUNTS.prepare(`SELECT consent_json FROM device_consents
    WHERE account_id=? AND device_id=? AND generation=? ORDER BY version DESC LIMIT 1`)
    .bind(context.principal.accountId, context.principal.deviceId, context.principal.generation)
    .first<{ consent_json: string }>();
  if (chosen !== null) {
    const saved = consentSchema.parse(JSON.parse(chosen.consent_json));
    if (saved.mode !== "managed-content" || contentKinds.some(kind => !saved.contentKinds.includes(kind))) return false;
  }
  const consent = await requireMcpRecording(env, context);
  const principal = mcpIngestPrincipal(context), now = Date.now();
  const scope = { deviceId: principal.deviceId, projectId: `device:${principal.deviceId}`,
    rootId: null, consentVersion: consent.version,
    range: { fromMs: consent.grantedAtMs, toMs: 8_640_000_000_000_000 }, backfill: null };
  const guarded = mcpRecordingEnv(env, context, scope);
  at("source");
  await initializeMcpSource(guarded, context, scope);
  at("head");
  const head = z.object({ sequence: z.number().int(), journal_through: z.number().int() }).parse(
    await env.ACTIVITY.prepare(`SELECT sequence,journal_through FROM device_streams
      WHERE account_id=? AND generation=? AND device_id=? AND source_domain='mcp'`)
      .bind(principal.accountId, principal.generation, principal.deviceId).first());
  const revision = head.journal_through + 1, sequence = head.sequence + 1;
  const id = crypto.randomUUID(), sessionId = context.principal.connectionId;
  const { clientName, omoSessionId } = context.observationIdentity ?? {};
  const eventRuntime = omoSessionId !== undefined || isOmoMcpClient(clientName ?? context.clientName) ? "omo" : "unknown";
  const loadId = observation.kind === "load" ? id : null;
  const row = (table: ContentRow["table"], key: string | number, values: ContentRow["values"]) =>
    contentRowSchema.parse({ table, key: JSON.stringify([key]), values, revision,
      operation: "upsert", sourceOrder: revision });
  const rows = [
    row("recording_clock", 1, { singleton: 1, domain: sessionId, position: revision }),
    row("events", id, { id, ts: now, kind: observation.kind, source: "mcp", session_id: sessionId,
      attribution_method: omoSessionId === undefined ? "runtime_id" : "vendor_meta", attribution_reason: null, runtime: eventRuntime,
      trace_id: observation.traceId, load_id: loadId, skill_uri: observation.skillUri,
      text: null, text_length: null, text_digest: null, tool_use_id: null,
      turn_key: null, call_id: null, span_id: null, source_key: id,
      recording_orders_json: JSON.stringify({ [sessionId]: revision }),
      data_json: JSON.stringify({ ...observation.data, sourceId: sessionId,
        ...(clientName === undefined ? {} : { clientName }),
        ...(omoSessionId === undefined ? {} : { conversationId: omoSessionId }) }) }),
  ];
  if (head.sequence === 0) rows.push(row("sessions", sessionId, {
    id: sessionId, runtime: eventRuntime, runtime_session_id: sessionId, conversation_id: null,
    client_name: context.clientName, cwd: null, first_prompt: null,
    started_at: now, ended_at: null, end_orders_json: "{}",
  }));
  if (loadId !== null) rows.push(row("loads", loadId, { load_id: loadId,
    trace_id: observation.traceId, uri: observation.skillUri,
    manifest_digest: observation.manifestDigest ?? "", resources_json: "[]", created_at: now }));
  const batchId = crypto.randomUUID();
  at("content-upload");
  const content = await uploadMcpContent(guarded, principal, { scope, batchId, revision,
    value: { schemaVersion: 2, rows } });
  at("content-accept");
  await acceptContentBatch(guarded, principal, { ...scope, schemaVersion: 2,
    sourceDomain: "mcp", generation: principal.generation, batchId, sequence,
    journal: { from: head.journal_through, through: revision }, metadataMutations: [], ...content });
  at("runtime-upload");
  const runtimeBatchId = crypto.randomUUID();
  const runtime = await uploadMcpContent(guarded, principal, {
    scope, batchId: runtimeBatchId, revision, value: { schemaVersion: 1, capturedAtMs: now,
      activeRequests: [], ingest: { accepted: sequence, rejected: 0, dropped: 0 }, tz: "UTC" },
  });
  at("runtime-commit");
  await commitRuntime(guarded, principal, { ...scope, schemaVersion: 1, sourceDomain: "mcp",
    generation: principal.generation, batchId: runtimeBatchId, sequence, sourceCut: revision,
    capturedAtMs: now, ...runtime });
  at("done");
  return true;
  } catch (error) {
    const failure = error as { name?: string; code?: unknown; message?: string };
    console.error("mcp_observation_failed", step, Date.now() - started, failure.name, String(failure.code ?? ""),
      failure.name === "ZodError" ? "" : String(failure.message).slice(0, 300));
    throw error;
  }
}

export function recordMcpSearch(env: ContentEnv, context: McpObservationContext, observation: McpSearchObservation) {
  return record(env, context, { kind: "search", traceId: observation.traceId, skillUri: null,
    data: observation });
}

/** Handler resolves modern app.skillar/traceId or legacy app.gisool/traceId into traceId. */
export function recordMcpRead(env: ContentEnv, context: McpObservationContext, observation: McpReadObservation) {
  return record(env, context, { kind: observation.path === "SKILL.md" ? "load" : "read_file",
    traceId: observation.traceId ?? null, skillUri: observation.skillUri,
    manifestDigest: observation.manifestDigest, data: observation });
}
