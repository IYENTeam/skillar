// SPDX-License-Identifier: AGPL-3.0-only
import { z } from "zod";
import { sessionEventSelectionSchema } from "../../../shared/activity-dashboard.ts";
import { reportScopeSchema } from "../../../shared/activity-query.ts";
import { privateSkillIdSchema } from "../../../shared/private-skills.ts";
import { contentKinds } from "../../../shared/activity-schema.ts";
import { activeFence } from "./content-db.ts";
import { contentScope, requireContentReadConsent } from "./content-consent.ts";
import type { ContentEnv } from "./content-env.ts";
import { exportContent } from "./export-service.ts";
import type { ContentRow } from "../../../shared/activity-content.ts";
import { sourceBatchExpiry } from "./content-retention.ts";
import { exportMigration } from "./migrations.ts";
import { ActivityLedgerError, type IngestPrincipal } from "./types.ts";

const requestSchema = reportScopeSchema.extend({ ...sessionEventSelectionSchema.shape, includeSkillId: z.literal(true).optional() });
const versionSchema = z.object({ revision: z.number().int() });
const receiptSchema = z.object({ sequence: z.number().int().positive() });
const eventSchema = z.object({ id: z.string(), kind: z.string(), ts: z.number(),
  session_id: z.string(), skill_uri: z.string().nullish(), data_json: z.string() });
const fieldsSchema = z.object({ query: z.unknown().optional(), uri: z.unknown().optional() });
const detailValueSchema = z.string().min(1).max(16_384);
const unknown = { detail: null } as const;
const MAX_DETAIL_SNAPSHOT_PAGES = 8;
const MAX_DETAIL_SNAPSHOT_BYTES = 1024 * 1024;

async function initialSnapshotRows(env: ContentEnv, principal: IngestPrincipal,
  scope: z.infer<typeof reportScopeSchema>, revision: number,
  matchesSelection: (row: ContentRow) => boolean): Promise<readonly ContentRow[]> {
  const saved = await env.ACTIVITY.prepare(`SELECT snapshot_id FROM migration_runs
    WHERE account_id=? AND generation=? AND device_id=? AND source_domain=?
      AND state='complete' AND purpose='initial' AND cut>=?
      AND json_extract(begin_json,'$.projectId')=? AND json_extract(begin_json,'$.rootId') IS ?`)
    .bind(principal.accountId, principal.generation, principal.deviceId, scope.sourceDomain,
      revision, scope.projectId, scope.rootId).first();
  if (saved === null) return [];
  const { snapshot_id: snapshotId } = z.object({ snapshot_id: z.string() }).parse(saved);
  const ref = { deviceId: scope.deviceId, generation: scope.generation, sourceDomain: scope.sourceDomain, snapshotId };
  const snapshot = await exportMigration(env, principal, ref);
  const pages = snapshot.stagedPages.filter(page => page.counts.events > 0);
  // Snapshot manifests do not map entity keys to pages; bound the synchronous read.
  if (pages.length > MAX_DETAIL_SNAPSHOT_PAGES ||
      pages.reduce((bytes, page) => bytes + page.totalBytes, 0) > MAX_DETAIL_SNAPSHOT_BYTES) return [];
  const rows: ContentRow[] = [];
  const expiry = (batchId: string) => sourceBatchExpiry(env, {
    account_id: principal.accountId, generation: principal.generation, device_id: principal.deviceId,
    source_domain: scope.sourceDomain, batch_id: batchId,
  }, snapshot.migration.consentVersion);
  for (const page of pages) {
    if (await expiry(page.batchId) <= Date.now()) return [];
    const result = await exportMigration(env, principal, { ...ref, page: page.index });
    if (result.document === null) return [];
    rows.push(...result.document.rows.filter(matchesSelection));
  }
  for (const page of pages) {
    if (await expiry(page.batchId) <= Date.now()) return [];
  }
  return rows;
}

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
  const { sessionId: _sessionId, entityKey: _entityKey, timestampMs: _timestampMs, kind: _kind, includeSkillId, ...scope } = request;
  const matchesSelection = (row: ContentRow) => row.table === "events" && row.revision === revision &&
    row.operation === "upsert" && row.key === JSON.stringify([request.entityKey]);
  let rows: readonly ContentRow[];
  if (receipt.success) {
    const { sequence } = receipt.data;
    const page = await exportContent(env, principal, { ...scope,
      afterSequence: sequence - 1, throughSequence: sequence, limit: 1 });
    const entry = page.batches[0];
    if (entry === undefined || entry.batch.projectId !== request.projectId || entry.batch.rootId !== request.rootId) return unknown;
    rows = entry.document.rows;
  } else {
    rows = await initialSnapshotRows(env, principal, scope, revision, matchesSelection);
  }
  const matches = rows.filter(matchesSelection);
  if (matches.length !== 1) return unknown;
  const event = eventSchema.safeParse(matches[0]?.values);
  if (!event.success || event.data.id !== request.entityKey || event.data.kind !== request.kind ||
      event.data.session_id !== request.sessionId || event.data.ts !== request.timestampMs) return unknown;
  const kind = request.kind;
  const skillId = !includeSkillId || kind === "search" ? undefined : privateSkillIdSchema.safeParse(
    /^skill(?:ar)?:\/\/private\/([^/]+)\//.exec(event.data.skill_uri ?? "")?.[1],
  ).data;
  let detail;
  if (kind === "load") {
    if (skillId === undefined) return unknown;
    detail = { kind, value: null };
  } else {
    let fields: unknown;
    try { fields = JSON.parse(event.data.data_json); } catch { return unknown; }
    const data = fieldsSchema.safeParse(fields);
    if (!data.success) return unknown;
    const value = detailValueSchema.safeParse(kind === "search" ? data.data.query : data.data.uri);
    if (!value.success && skillId === undefined) return unknown;
    detail = { kind, value: value.data ?? null };
  }
  const current = versionSchema.safeParse(await lookup());
  await authorize();
  if (!current.success || current.data.revision !== revision) return unknown;
  return { detail, ...(skillId === undefined ? {} : { skillId }) };
}
