// SPDX-License-Identifier: AGPL-3.0-only
import { z } from "zod";
import { sessionEventSelectionSchema } from "../../../shared/activity-dashboard.ts";
import { reportScopeSchema } from "../../../shared/activity-query.ts";
import { contentKinds } from "../../../shared/activity-schema.ts";
import { activeFence } from "./content-db.ts";
import { contentScope, requireContentReadConsent } from "./content-consent.ts";
import type { ContentEnv } from "./content-env.ts";
import { exportContent } from "./export-service.ts";
import { ActivityLedgerError, type IngestPrincipal } from "./types.ts";

const requestSchema = reportScopeSchema.extend(sessionEventSelectionSchema.shape);
const versionSchema = z.object({ revision: z.number().int() });
const receiptSchema = z.object({ sequence: z.number().int().positive() });
const eventSchema = z.object({ id: z.string(), kind: z.string(), ts: z.number(),
  session_id: z.string(), data_json: z.string() });
const fieldsSchema = z.object({ query: z.unknown().optional(), uri: z.unknown().optional() });
const detailValueSchema = z.string().min(1).max(16_384);
const unknown = { detail: null } as const;

export async function readSessionEventDetail(env: ContentEnv, principal: IngestPrincipal, input: unknown) {
  const request = requestSchema.parse(input);
  if (principal.deviceId !== request.deviceId || principal.generation !== request.generation ||
      !principal.scopes.includes("activity:read") || principal.scopes.includes("device:manage")) {
    throw new ActivityLedgerError("forbidden");
  }
  const authorize = async () => {
    await activeFence(env.ACTIVITY, principal);
    await requireContentReadConsent(env.ACCOUNTS, principal, contentScope(request, contentKinds));
  };
  await authorize();
  const identity = [principal.accountId, principal.generation, principal.deviceId, request.sourceDomain];
  const lookup = () => env.ACTIVITY.prepare(`SELECT revision FROM event_facts
    WHERE account_id=? AND generation=? AND device_id=? AND source_domain=?
      AND entity_key=? AND session_id=? AND timestamp_ms=? AND kind=?`)
    .bind(...identity, request.entityKey, request.sessionId, request.timestampMs, request.kind).first();
  const fact = versionSchema.safeParse(await lookup());
  if (!fact.success) return unknown;
  const { revision } = fact.data;
  const receipt = receiptSchema.safeParse(await env.ACTIVITY.prepare(`SELECT sequence FROM ingest_receipts
    WHERE account_id=? AND generation=? AND device_id=? AND source_domain=? AND state='projected'
      AND journal_from<=? AND journal_through>=?
      AND json_extract(metadata_json,'$.projectId')=? AND json_extract(metadata_json,'$.rootId') IS ? LIMIT 1`)
    .bind(...identity, revision, revision, request.projectId, request.rootId).first());
  // A snapshot row has no CDC receipt for its revision. Do not scan or guess a source page.
  if (!receipt.success) return unknown;
  const { sequence } = receipt.data;
  const { sessionId: _sessionId, entityKey: _entityKey, timestampMs: _timestampMs, kind: _kind, ...scope } = request;
  const page = await exportContent(env, principal, { ...scope,
    afterSequence: sequence - 1, throughSequence: sequence, limit: 1 });
  const entry = page.batches[0];
  if (entry === undefined || entry.batch.projectId !== request.projectId || entry.batch.rootId !== request.rootId) return unknown;
  const matches = entry.document.rows.filter(row => row.table === "events" && row.revision === revision &&
    row.operation === "upsert" && row.key === JSON.stringify([request.entityKey]));
  if (matches.length !== 1) return unknown;
  const event = eventSchema.safeParse(matches[0]?.values);
  if (!event.success || event.data.id !== request.entityKey || event.data.kind !== request.kind ||
      event.data.session_id !== request.sessionId || event.data.ts !== request.timestampMs) return unknown;
  let fields: unknown;
  try { fields = JSON.parse(event.data.data_json); } catch { return unknown; }
  const data = fieldsSchema.safeParse(fields);
  if (!data.success) return unknown;
  const value = detailValueSchema.safeParse(request.kind === "search" ? data.data.query : data.data.uri);
  if (!value.success) return unknown;
  const current = versionSchema.safeParse(await lookup());
  await authorize();
  return current.success && current.data.revision === revision ?
    { detail: { kind: request.kind, value: value.data } } : unknown;
}
