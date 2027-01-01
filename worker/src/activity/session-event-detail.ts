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
import { groupComplete, snapshotMembers } from "./snapshot-group.ts";
import { migrationBeginSchema, type MigrationPage } from "../../../shared/activity-sync.ts";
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
/** Uploaders cut 128 KiB chunks, so 1 MiB over eight pages needs sixteen. */
const MAX_DETAIL_SNAPSHOT_CHUNKS = 64;

/** Rows of the first upload, or why there are none to read. */
export async function initialSnapshotRows(env: ContentEnv, principal: IngestPrincipal,
  scope: z.infer<typeof reportScopeSchema>, revision: number,
  matchesSelection: (row: ContentRow) => boolean): Promise<readonly ContentRow[] | "missing" | "expired"> {
  const saved = await env.ACTIVITY.prepare(`SELECT begin_json FROM migration_runs r
    WHERE account_id=? AND generation=? AND device_id=? AND source_domain=?
      AND state='complete' AND ${groupComplete("r")} AND purpose='initial' AND cut>=?
      AND json_extract(begin_json,'$.projectId')=? AND json_extract(begin_json,'$.rootId') IS ?`)
    .bind(principal.accountId, principal.generation, principal.deviceId, scope.sourceDomain,
      revision, scope.projectId, scope.rootId).first();
  if (saved === null) return "missing";
  const begin = migrationBeginSchema.parse(JSON.parse(z.object({ begin_json: z.string() }).parse(saved).begin_json));
  const source = { deviceId: scope.deviceId, generation: scope.generation, sourceDomain: scope.sourceDomain };
  const parts: { ref: typeof source & { snapshotId: string }; page: MigrationPage; consentVersion: number }[] = [];
  for (const member of await snapshotMembers(env.ACTIVITY,
    [principal.accountId, principal.generation, principal.deviceId, scope.sourceDomain], begin)) {
    const ref = { ...source, snapshotId: member.snapshotId };
    const snapshot = await exportMigration(env, principal, ref);
    for (const page of snapshot.stagedPages.filter(item => item.counts.events > 0)) {
      parts.push({ ref, page, consentVersion: snapshot.migration.consentVersion });
    }
  }
  // Snapshot manifests do not map entity keys to pages; bound the synchronous read.
  if (parts.length > MAX_DETAIL_SNAPSHOT_PAGES ||
      parts.reduce((bytes, { page }) => bytes + page.totalBytes, 0) > MAX_DETAIL_SNAPSHOT_BYTES ||
      parts.reduce((chunks, { page }) => chunks + page.chunks.length, 0) > MAX_DETAIL_SNAPSHOT_CHUNKS) return "missing";
  const rows: ContentRow[] = [];
  const expiry = ({ page, consentVersion }: (typeof parts)[number]) => sourceBatchExpiry(env, {
    account_id: principal.accountId, generation: principal.generation, device_id: principal.deviceId,
    source_domain: scope.sourceDomain, batch_id: page.batchId,
  }, consentVersion);
  for (const part of parts) {
    if (await expiry(part) <= Date.now()) return "expired";
    const result = await exportMigration(env, principal, { ...part.ref, page: part.page.index });
    if (result.document === null) return "missing";
    rows.push(...result.document.rows.filter(matchesSelection));
  }
  for (const part of parts) {
    if (await expiry(part) <= Date.now()) return "expired";
  }
  return rows;
}

type Selection = z.infer<typeof sessionEventSelectionSchema>;
const isEvent = (row: ContentRow, entityKey: string, revision: number) => row.table === "events" &&
  row.revision === revision && row.operation === "upsert" && row.key === JSON.stringify([entityKey]);

/** The one stored event the caller selected, checked against every field of the selection. */
export function selectedEvent(rows: readonly ContentRow[], selection: Selection, revision: number) {
  const matches = rows.filter(row => isEvent(row, selection.entityKey, revision));
  if (matches.length !== 1) return null;
  const event = eventSchema.safeParse(matches[0]?.values);
  return !event.success || event.data.id !== selection.entityKey || event.data.kind !== selection.kind ||
    event.data.session_id !== selection.sessionId || event.data.ts !== selection.timestampMs ? null : event.data;
}
/** The search text or the file address; null when it is absent, empty or over the limit, undefined when the record is broken. */
export function eventValue(kind: "search" | "read_file", dataJson: string): string | null | undefined {
  let fields: unknown;
  try { fields = JSON.parse(dataJson); } catch { return undefined; }
  const data = fieldsSchema.safeParse(fields);
  return data.success ? detailValueSchema.safeParse(kind === "search" ? data.data.query : data.data.uri).data ?? null : undefined;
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
  let rows: readonly ContentRow[];
  if (receipt.success) {
    const { sequence } = receipt.data;
    const page = await exportContent(env, principal, { ...scope,
      afterSequence: sequence - 1, throughSequence: sequence, limit: 1 });
    const entry = page.batches[0];
    if (entry === undefined || entry.batch.projectId !== request.projectId || entry.batch.rootId !== request.rootId) return unknown;
    rows = entry.document.rows;
  } else {
    const snapshot = await initialSnapshotRows(env, principal, scope, revision, row => isEvent(row, request.entityKey, revision));
    if (typeof snapshot === "string") return unknown;
    rows = snapshot;
  }
  const event = selectedEvent(rows, request, revision);
  if (event === null) return unknown;
  const kind = request.kind;
  const skillId = !includeSkillId || kind === "search" ? undefined : privateSkillIdSchema.safeParse(
    /^skill(?:ar)?:\/\/private\/([^/]+)\//.exec(event.skill_uri ?? "")?.[1],
  ).data;
  let detail;
  if (kind === "load") {
    if (skillId === undefined) return unknown;
    detail = { kind, value: null };
  } else {
    let value = eventValue(kind, event.data_json);
    if (value === null && kind === "search" && fieldsSchema.parse(JSON.parse(event.data_json)).query === "") value = "";
    if (value === undefined || (value === null && skillId === undefined)) return unknown;
    detail = { kind, value };
  }
  const current = versionSchema.safeParse(await lookup());
  await authorize();
  if (!current.success || current.data.revision !== revision) return unknown;
  return { detail, ...(skillId === undefined ? {} : { skillId }) };
}
