import { z } from "zod";
import { consentSchema } from "../../../shared/activity-consent.ts";
import { contentKinds } from "../../../shared/activity-schema.ts";
import { reportScopeOf } from "../../../shared/activity-query.ts";
import type { ActivityQuery, ReportRequest, SourceRevision } from "../../../shared/activity-query.ts";
import { contentTables } from "../../../shared/activity-content.ts";
import { migrationBeginSchema } from "../../../shared/activity-sync.ts";
import type { MigrationBegin } from "../../../shared/activity-sync.ts";
import { exportMigration } from "./migrations.ts";
import { readMigrationRun } from "./migration-pages.ts";
import { authorizeMigration } from "./migration-store.ts";
import { digestSnapshot } from "./snapshot-digest.ts";
import { ReportError } from "./report-types.ts";
import type { CallBudget, ReportEnv } from "./report-types.ts";
import type { IngestPrincipal } from "./types.ts";
import { deviceGrants, sourceBatchExpiry } from "./content-retention.ts";
import { READERS, readBatches } from "./report-batches.ts";
import type { BatchSegment } from "./report-batches.ts";
import { factSets } from "./report-facts.ts";
import { groupComplete, snapshotMembers } from "./snapshot-group.ts";

const MIN_TIME = -8_640_000_000_000_000, MAX_TIME = 8_640_000_000_000_000;
/** Longer than one processing step: a record this close to expiry would take the finished report with it. */
export const READ_WINDOW_MS = 30 * 60_000;
/** Leaves room under the 10,000 calls one Worker invocation may make by default. A batch object takes one call. */
export const MAX_CALLS = 9_000;
/** Fewer objects than this are read by the run itself, which is as fast and wakes no other object. */
const FAN_OUT_OBJECTS = 200;
/** Several readers share the calls, but one run still has to hold and walk what they find. */
const MAX_FAN_OUT_OBJECTS = 60_000;
/** Two pieces per reader, so that a slow one does not hold up the end; small enough to keep some in memory. */
const SEGMENTS = 2 * READERS, SEGMENT_BYTES = 4 * 1024 * 1024;
/** What one part of a snapshot costs besides one call for each of its chunks. */
const SNAPSHOT_PART_CALLS = 30;
const uploadSchema = z.object({ uploaded_at: z.number().nullable(), purged: z.number() });
export async function inputBatchExpiry(
  env: ReportEnv, principal: IngestPrincipal, sourceDomain: string, batchId: string,
  consentVersion: number, full: boolean,
) {
  const saved = await env.ACCOUNTS.prepare(`SELECT consent_json FROM device_consents
      WHERE account_id=? AND device_id=? AND generation=? AND version=?`)
      .bind(principal.accountId, principal.deviceId, principal.generation, consentVersion).first();
  if (saved === null) throw new ReportError("source_gap");
  const grant = consentSchema.parse(JSON.parse(z.object({ consent_json: z.string() }).parse(saved).consent_json));
  if (grant.mode !== "managed-content") throw new ReportError("source_gap");
  const expires = await sourceBatchExpiry(env, {
    account_id: principal.accountId, generation: principal.generation,
    device_id: principal.deviceId, source_domain: sourceDomain, batch_id: batchId,
  }, consentVersion);
  // Zero means missing upload evidence or grant, not a retention period that passed.
  if (expires === 0) throw new ReportError("source_gap");
  // Expired input is never read, so a narrower grant on it no longer matters.
  if (full && expires > Date.now() && !contentKinds.every(kind => grant.contentKinds.includes(kind))) {
    throw new ReportError("source_gap");
  }
  return expires;
}

/** Account, generation, device and source: the key of everything one source owns. */
export type SourceKey = readonly [string, number, string, string];
export type KeptBatch = {
  readonly sequence: number; readonly journalThrough: number; readonly objects: number; readonly bytes: number;
  readonly consentVersion: number; readonly createdAt: number;
};
export type LostBatch = {
  readonly sequence: number; readonly journalThrough: number; readonly uploadedAt: number | null;
  readonly consentVersion: number; readonly createdAt: number | null; readonly purged: boolean;
};
type Grants = Awaited<ReturnType<typeof deviceGrants>>;

/** The newest complete snapshot that the revision includes. */
export async function sourceSnapshot(
  env: ReportEnv, identity: SourceKey, scope: Pick<ReportRequest, "projectId" | "rootId">, cut: number,
): Promise<MigrationBegin | null> {
  const raw = await env.ACTIVITY.prepare(`SELECT begin_json FROM migration_runs r
    WHERE ${groupComplete("r")} AND account_id=? AND generation=? AND device_id=? AND source_domain=? AND state='complete' AND cut<=?
      AND json_extract(begin_json,'$.projectId')=? AND json_extract(begin_json,'$.rootId') IS ?
    ORDER BY cut DESC,json_extract(begin_json,'$.counts.recording_clock') DESC,snapshot_id LIMIT 1`)
    .bind(...identity, cut, scope.projectId, scope.rootId).first();
  return raw === null ? null :
    migrationBeginSchema.parse(JSON.parse(z.object({ begin_json: z.string() }).parse(raw).begin_json));
}

/** The last batch the snapshot already includes; the batches after it are applied on top. */
export async function snapshotAnchor(env: ReportEnv, identity: SourceKey, begin: MigrationBegin, sequence: number): Promise<number> {
  const anchor = await env.ACTIVITY.prepare(`SELECT COALESCE(max(sequence),0) AS sequence FROM ingest_receipts
    WHERE account_id=? AND generation=? AND device_id=? AND source_domain=?
      AND state='projected' AND projected_through<=? AND sequence<=?`)
    .bind(...identity, begin.cut, sequence).first();
  return z.object({ sequence: z.number().int() }).parse(anchor).sequence;
}

/**
 * Walk back from `through` and stop at the first batch that is no longer kept, or at `after`.
 * `kept` holds the batches behind it, newest first.
 */
export async function keptBatches(
  env: ReportEnv, identity: SourceKey, range: { readonly after: number; readonly through: number }, grants: Grants, horizon: number,
): Promise<{ readonly kept: KeptBatch[]; readonly lost: LostBatch | null; readonly expiresAt: number }> {
  const kept: KeptBatch[] = [];
  let expiresAt = MAX_TIME;
  for (let before = range.through + 1; before > range.after + 1;) {
    const batches = z.array(uploadSchema.extend({
      sequence: z.number().int(), journal_through: z.number().int(), consent_version: z.number().int(),
      created_at: z.number().nullable(), objects: z.number().int(), bytes: z.number().int(),
    })).parse((await env.ACTIVITY.prepare(`SELECT r.sequence,r.journal_through,
        json_extract(r.metadata_json,'$.consentVersion') AS consent_version,min(u.created_at) AS created_at,count(u.object_key) AS objects,COALESCE(sum(u.bytes),0) AS bytes,
        max(u.created_at) AS uploaded_at,COALESCE(max(u.state IN ('purging','purged')),0) AS purged
      FROM ingest_receipts r LEFT JOIN content_uploads u USING (account_id,generation,device_id,source_domain,batch_id)
      WHERE r.account_id=? AND r.generation=? AND r.device_id=? AND r.source_domain=?
        AND r.sequence>? AND r.sequence<? GROUP BY r.sequence ORDER BY r.sequence DESC LIMIT 1000`)
      .bind(...identity, range.after, before).all()).results);
    if (batches.length === 0) break;
    for (const batch of batches) {
      const expires = grants.expiry(batch.consent_version, batch.created_at), purged = batch.purged === 1;
      requireManaged(grants, batch.consent_version, expires);
      // Expired input is never read, so a narrower grant on it no longer matters.
      if (purged || expires <= horizon) {
        return { kept, expiresAt, lost: { sequence: batch.sequence, journalThrough: batch.journal_through, uploadedAt: batch.uploaded_at,
          consentVersion: batch.consent_version, createdAt: batch.created_at, purged } };
      }
      requireEveryKind(grants, batch.consent_version);
      kept.push({ sequence: batch.sequence, journalThrough: batch.journal_through, objects: batch.objects, bytes: batch.bytes,
        consentVersion: batch.consent_version, createdAt: batch.created_at ?? 0 });
      expiresAt = Math.min(expiresAt, expires);
      before = batch.sequence;
    }
  }
  return { kept, lost: null, expiresAt };
}
/** Zero means missing upload evidence or grant, not a retention period that passed. */
export function requireManaged(grants: Grants, version: number, expires: number): void {
  if (grants.consent(version)?.mode !== "managed-content" || expires === 0) throw new ReportError("source_gap");
}
export function requireEveryKind(grants: Grants, version: number): void {
  const grant = grants.consent(version);
  if (grant?.mode !== "managed-content" || !contentKinds.every(kind => grant.contentKinds.includes(kind))) {
    throw new ReportError("source_gap");
  }
}

/** Empty when the run reads the range itself. Every call is counted where it is made. */
export function batchSegments(
  env: ReportEnv, kept: readonly KeptBatch[], range: { readonly sequence: number; readonly journalThrough: number | null }, budget: CallBudget,
): BatchSegment[] {
  const total = kept.reduce((sum, batch) => sum + batch.objects, 0);
  if (env.ACCOUNT_HUB === undefined || total < FAN_OUT_OBJECTS) {
    spend(budget, total);
    return [];
  }
  if (total > MAX_FAN_OUT_OBJECTS) throw new ReportError("report_pressure");
  const segments: BatchSegment[] = [], size = Math.ceil(total / SEGMENTS);
  let start = range, through = range.sequence, journalThrough = range.journalThrough, objects = 0, bytes = 0;
  const cut = () => {
    if (through > start.sequence) segments.push({ ...start, through, bytes });
    start = { sequence: through, journalThrough };
    objects = bytes = 0;
  };
  for (const batch of [...kept].reverse()) {
    if (batch.objects > MAX_CALLS) throw new ReportError("report_pressure");
    if (objects + batch.objects > size || bytes + batch.bytes > SEGMENT_BYTES) cut();
    objects += batch.objects;
    bytes += batch.bytes;
    through = batch.sequence;
    journalThrough = batch.journalThrough;
  }
  cut();
  spend(budget, segments.length);
  return segments;
}
/** Stop with a reason before the platform stops the invocation without one. */
export function spend(budget: CallBudget, calls: number): void {
  if ((budget.left -= calls) < 0) throw new ReportError("report_pressure");
}

/** What retention says about one part of a snapshot, without reading it. */
export async function snapshotPart(env: ReportEnv, principal: IngestPrincipal, member: MigrationBegin, grants: Grants, horizon: number) {
  const status = await exportMigration(env, principal, { deviceId: member.deviceId, sourceDomain: member.sourceDomain,
    generation: member.generation, snapshotId: member.snapshotId });
  if (!status.accepted || status.migration.snapshotHash !== member.snapshotHash ||
      status.stagedPages.length !== member.pageCount) throw new ReportError("source_gap");
  const uploads = new Map(z.array(uploadSchema.extend({ batch_id: z.string(), created_at: z.number().nullable() }))
    .parse((await env.ACTIVITY.prepare(`SELECT u.batch_id,min(u.created_at) AS created_at,max(u.created_at) AS uploaded_at,
        COALESCE(max(u.state IN ('purging','purged')),0) AS purged
      FROM content_uploads u WHERE u.account_id=?1 AND u.generation=?2 AND u.device_id=?3 AND u.source_domain=?4
        AND u.batch_id IN (SELECT batch_id FROM migration_pages WHERE account_id=?1 AND generation=?2
          AND device_id=?3 AND source_domain=?4 AND snapshot_id=?5)
      GROUP BY u.batch_id`).bind(principal.accountId, principal.generation, principal.deviceId, member.sourceDomain, member.snapshotId).all()).results)
    .map(upload => [upload.batch_id, upload]));
  let oldest = MAX_TIME, uploadedAt: number | null = null, expired = false, purged = false, chunks = 0;
  for (const declared of status.stagedPages) {
    const upload = uploads.get(declared.batchId);
    const expires = grants.expiry(member.consentVersion, upload?.created_at ?? null);
    requireManaged(grants, member.consentVersion, expires);
    // Expired input is never read, so a narrower grant on it no longer matters.
    if (Object.values(declared.counts).some(count => count > 0) && expires > Date.now()) requireEveryKind(grants, member.consentVersion);
    purged ||= upload!.purged === 1;
    expired ||= upload!.purged === 1 || expires <= horizon;
    uploadedAt = Math.max(uploadedAt ?? MIN_TIME, upload!.uploaded_at ?? MIN_TIME);
    oldest = Math.min(oldest, upload!.created_at!);
    chunks += declared.chunks.length;
  }
  return { member, pages: status.stagedPages, oldest, uploadedAt, expired, purged, calls: chunks + SNAPSHOT_PART_CALLS };
}
export type SnapshotPart = Awaited<ReturnType<typeof snapshotPart>>;
/** A live-only baseline holds no rows, so its expiry loses nothing. */
export const holdsRows = (members: readonly MigrationBegin[]) =>
  members.some(member => contentTables.some(table => (member.counts[table] ?? 0) > 0));

/** A part is at most 16 MB. It is read like its completion read it, with a fixed number of calls besides its chunks. */
export async function readSnapshotPart(
  env: ReportEnv, principal: IngestPrincipal, { member, pages }: SnapshotPart, progress: () => Promise<void>,
) {
  const rows = await readMigrationRun(env, principal, member, pages, true, progress);
  // A consent withdrawn while the part was read must not reach the report.
  await authorizeMigration(env, principal, member, true);
  const summary = await digestSnapshot(rows);
  if (summary.snapshotHash !== member.snapshotHash ||
      contentTables.some(table => summary.counts[table] !== member.counts[table])) {
    throw new ReportError("report_integrity");
  }
  return rows;
}

export const coverageOf = (begin: MigrationBegin) => ({
  complete: begin.backfill !== null && begin.range.fromMs === MIN_TIME && begin.range.toMs === MAX_TIME,
  fromMs: begin.range.fromMs, toMs: begin.range.toMs,
});

/**
 * One source namespace and one fixed accepted cut; never joins equal IDs across devices.
 * Every change carries its whole row, so the unbroken run of kept batches after the last
 * expired one is correct without the snapshot. Nothing older crosses that gap: the lost
 * batch may have changed or deleted it. A partly expired snapshot fails its whole-document
 * hash, so it is used complete or not at all. `asOf` is fixed per job, so retries write equal parts.
 * `request` supplies the scope, which is the same for every query of the pass.
 */
export async function loadFactRows(
  env: ReportEnv, principal: IngestPrincipal, request: ReportRequest, queries: readonly ActivityQuery[],
  revision: SourceRevision, asOf: number, budget: CallBudget, progress: () => Promise<void>,
) {
  const identity: SourceKey = [principal.accountId, principal.generation, principal.deviceId, request.sourceDomain];
  const begin = await sourceSnapshot(env, identity, request, revision.journalThrough);
  if (begin === null) throw new ReportError("source_missing", 404);
  const members = await snapshotMembers(env.ACTIVITY, identity, begin);
  const horizon = asOf + READ_WINDOW_MS;
  let sequence = await snapshotAnchor(env, identity, begin, revision.sequence), cut = begin.cut;
  const grants = await deviceGrants(env, principal);
  const { kept, lost, expiresAt: batchesExpireAt } = await keptBatches(env, identity,
    { after: sequence, through: revision.sequence }, grants, horizon);
  let expiresAt = batchesExpireAt, expiredThroughMs: number | null = null;
  const facts = factSets(queries);
  if (lost !== null) {
    sequence = lost.sequence;
    cut = lost.journalThrough;
    expiredThroughMs = lost.uploadedAt ?? asOf;
  } else {
    expiredThroughMs = await applySnapshot();
  }
  if (expiredThroughMs !== null && sequence === revision.sequence) throw new ReportError("report_expired", 410);
  const range = { sequence, through: revision.sequence, journalThrough: lost?.journalThrough ?? null };
  await readBatches(env, principal, reportScopeOf(request), range, batch => {
    if (batch.sequence !== sequence + 1) throw new ReportError("source_gap");
    if (batch.journal.from > cut) throw new ReportError("source_gap");
    sequence = batch.sequence;
    if (batch.journal.through <= cut) return;
    // A later full read grant cannot recreate columns or original keys omitted
    // by an earlier selected-field upload. Require a new full baseline instead.
    for (const row of batch.rows) {
      if (row.revision > cut) facts.apply(row);
    }
    cut = batch.journal.through;
  }, progress, batchSegments(env, kept, range, budget));
  if (sequence !== revision.sequence || cut !== revision.journalThrough) throw new ReportError("source_gap");
  return {
    /** Throws when the rows of this query alone were too many. */
    rows: facts.rows,
    expiresAt,
    /** Latest upload time of anything left out; null when every record is still kept. */
    expiredThroughMs,
    /** The source was published under the history grant, so its sessions arrive with their own rows. */
    history: begin.backfill !== null,
    coverage: coverageOf(begin),
  };

  /**
   * Feed the snapshot into the facts, one part at a time: the whole source is not bounded by the size of a part.
   * Returns the latest upload time of records left out by retention.
   */
  async function applySnapshot(): Promise<number | null> {
    const parts: SnapshotPart[] = [];
    for (const member of members) {
      parts.push(await snapshotPart(env, principal, member, grants, horizon));
      await progress();
    }
    if (parts.some(part => part.expired)) {
      return holdsRows(members) ? Math.max(...parts.map(part => part.uploadedAt ?? asOf)) : null;
    }
    spend(budget, parts.reduce((sum, part) => sum + part.calls, 0));
    for (const part of parts) {
      for (const row of await readSnapshotPart(env, principal, part, progress)) facts.apply(row);
      await progress();
    }
    expiresAt = Math.min(expiresAt, ...parts.map(part => grants.expiry(part.member.consentVersion, part.oldest)));
    return null;
  }
}
