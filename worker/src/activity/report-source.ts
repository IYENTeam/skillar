import { z } from "zod";
import { consentSchema } from "../../../shared/activity-consent.ts";
import { contentKinds } from "../../../shared/activity-schema.ts";
import { reportScopeOf } from "../../../shared/activity-query.ts";
import type { ActivityQuery, ReportRequest, SourceRevision } from "../../../shared/activity-query.ts";
import { contentTables } from "../../../shared/activity-content.ts";
import { migrationBeginSchema } from "../../../shared/activity-sync.ts";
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
  const raw = await env.ACTIVITY.prepare(`SELECT begin_json FROM migration_runs r
    WHERE ${groupComplete("r")} AND account_id=? AND generation=? AND device_id=? AND source_domain=? AND state='complete' AND cut<=?
      AND json_extract(begin_json,'$.projectId')=? AND json_extract(begin_json,'$.rootId') IS ?
    ORDER BY cut DESC,json_extract(begin_json,'$.counts.recording_clock') DESC,snapshot_id LIMIT 1`)
    .bind(principal.accountId, principal.generation, principal.deviceId, request.sourceDomain,
      revision.journalThrough, request.projectId, request.rootId).first();
  if (raw === null) throw new ReportError("source_missing", 404);
  const begin = migrationBeginSchema.parse(JSON.parse(z.object({ begin_json: z.string() }).parse(raw).begin_json));
  const reference = {
    deviceId: request.deviceId, sourceDomain: request.sourceDomain, generation: request.generation,
  };
  const identity = [principal.accountId, principal.generation, principal.deviceId, request.sourceDomain];
  const members = await snapshotMembers(env.ACTIVITY, identity, begin);
  const horizon = asOf + READ_WINDOW_MS;
  let expiresAt = MAX_TIME;
  const anchor = await env.ACTIVITY.prepare(`SELECT COALESCE(max(sequence),0) AS sequence FROM ingest_receipts
    WHERE account_id=? AND generation=? AND device_id=? AND source_domain=?
      AND state='projected' AND projected_through<=? AND sequence<=?`)
    .bind(...identity, begin.cut, revision.sequence).first();
  let sequence = z.object({ sequence: z.number().int() }).parse(anchor).sequence, cut = begin.cut;
  // Stop with a reason before the platform stops the invocation without one.
  const spend = (calls: number) => { if ((budget.left -= calls) < 0) throw new ReportError("report_pressure"); };
  /** The kept batches after the last expired one, newest first. */
  const kept: { readonly sequence: number; readonly journalThrough: number; readonly objects: number; readonly bytes: number }[] = [];
  const lost = await lastExpiredBatch();
  let expiredThroughMs: number | null = null;
  const facts = factSets(queries);
  if (lost !== null) {
    sequence = lost.sequence;
    cut = lost.journalThrough;
    expiredThroughMs = lost.uploadedAt;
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
  }, progress, segmentsOf(range));
  if (sequence !== revision.sequence || cut !== revision.journalThrough) throw new ReportError("source_gap");
  return {
    /** Throws when the rows of this query alone were too many. */
    rows: facts.rows,
    expiresAt,
    /** Latest upload time of anything left out; null when every record is still kept. */
    expiredThroughMs,
    /** The source was published under the history grant, so its sessions arrive with their own rows. */
    history: begin.backfill !== null,
    coverage: {
      complete: begin.backfill !== null && begin.range.fromMs === MIN_TIME && begin.range.toMs === MAX_TIME,
      fromMs: begin.range.fromMs, toMs: begin.range.toMs,
    },
  };

  /** Empty when the run reads the range itself. Every call is counted where it is made. */
  function segmentsOf(range: { readonly sequence: number; readonly journalThrough: number | null }): BatchSegment[] {
    const total = kept.reduce((sum, batch) => sum + batch.objects, 0);
    if (env.ACCOUNT_HUB === undefined || total < FAN_OUT_OBJECTS) {
      spend(total);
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
    for (const batch of kept.reverse()) {
      if (batch.objects > MAX_CALLS) throw new ReportError("report_pressure");
      if (objects + batch.objects > size || bytes + batch.bytes > SEGMENT_BYTES) cut();
      objects += batch.objects;
      bytes += batch.bytes;
      through = batch.sequence;
      journalThrough = batch.journalThrough;
    }
    cut();
    spend(segments.length);
    return segments;
  }

  /** Walk back from the pinned revision; stop at the first batch that is no longer kept. */
  async function lastExpiredBatch() {
    const grants = await deviceGrants(env, principal);
    for (let before = revision.sequence + 1; before > sequence + 1;) {
      const batches = z.array(uploadSchema.extend({
        sequence: z.number().int(), journal_through: z.number().int(), consent_version: z.number().int(),
        created_at: z.number().nullable(), objects: z.number().int(), bytes: z.number().int(),
      })).parse((await env.ACTIVITY.prepare(`SELECT r.sequence,r.journal_through,
          json_extract(r.metadata_json,'$.consentVersion') AS consent_version,min(u.created_at) AS created_at,count(u.object_key) AS objects,COALESCE(sum(u.bytes),0) AS bytes,
          max(u.created_at) AS uploaded_at,COALESCE(max(u.state IN ('purging','purged')),0) AS purged
        FROM ingest_receipts r LEFT JOIN content_uploads u USING (account_id,generation,device_id,source_domain,batch_id)
        WHERE r.account_id=? AND r.generation=? AND r.device_id=? AND r.source_domain=?
          AND r.sequence>? AND r.sequence<? GROUP BY r.sequence ORDER BY r.sequence DESC LIMIT 1000`)
        .bind(...identity, sequence, before).all()).results);
      if (batches.length === 0) return null;
      for (const batch of batches) {
        const grant = grants.consent(batch.consent_version), expires = grants.expiry(batch.consent_version, batch.created_at);
        // Zero means missing upload evidence or grant, not a retention period that passed.
        if (grant?.mode !== "managed-content" || expires === 0) throw new ReportError("source_gap");
        // Expired input is never read, so a narrower grant on it no longer matters.
        if (batch.purged === 1 || expires <= horizon) {
          return { sequence: batch.sequence, journalThrough: batch.journal_through, uploadedAt: batch.uploaded_at ?? asOf };
        }
        if (!contentKinds.every(kind => grant.contentKinds.includes(kind))) throw new ReportError("source_gap");
        kept.push({ sequence: batch.sequence, journalThrough: batch.journal_through, objects: batch.objects, bytes: batch.bytes });
        expiresAt = Math.min(expiresAt, expires);
        before = batch.sequence;
      }
    }
    return null;
  }

  /**
   * Feed the snapshot into the facts, one part at a time: a part is at most 16 MB, the whole source is not bounded by it.
   * A part is read like its completion read it, with a fixed number of calls besides its chunks.
   * Returns the latest upload time of records left out by retention.
   */
  async function applySnapshot(): Promise<number | null> {
    let earliest = MAX_TIME, uploadedAt = MIN_TIME, expired = false, chunks = 0;
    const grants = await deviceGrants(env, principal), parts = [];
    for (const member of members) {
      const status = await exportMigration(env, principal, { ...reference, snapshotId: member.snapshotId });
      if (!status.accepted || status.migration.snapshotHash !== member.snapshotHash ||
          status.stagedPages.length !== member.pageCount) throw new ReportError("source_gap");
      const uploads = new Map(z.array(uploadSchema.extend({ batch_id: z.string(), created_at: z.number().nullable() }))
        .parse((await env.ACTIVITY.prepare(`SELECT u.batch_id,min(u.created_at) AS created_at,max(u.created_at) AS uploaded_at,
            COALESCE(max(u.state IN ('purging','purged')),0) AS purged
          FROM content_uploads u WHERE u.account_id=?1 AND u.generation=?2 AND u.device_id=?3 AND u.source_domain=?4
            AND u.batch_id IN (SELECT batch_id FROM migration_pages WHERE account_id=?1 AND generation=?2
              AND device_id=?3 AND source_domain=?4 AND snapshot_id=?5)
          GROUP BY u.batch_id`).bind(...identity, member.snapshotId).all()).results)
        .map(upload => [upload.batch_id, upload]));
      for (const declared of status.stagedPages) {
        const upload = uploads.get(declared.batchId);
        const grant = grants.consent(member.consentVersion);
        const expires = grants.expiry(member.consentVersion, upload?.created_at ?? null);
        // Zero means missing upload evidence or grant, not a retention period that passed.
        if (upload === undefined || grant?.mode !== "managed-content" || expires === 0) throw new ReportError("source_gap");
        // Expired input is never read, so a narrower grant on it no longer matters.
        if (Object.values(declared.counts).some(count => count > 0) && expires > Date.now() &&
            !contentKinds.every(kind => grant.contentKinds.includes(kind))) throw new ReportError("source_gap");
        expired ||= upload.purged === 1 || expires <= horizon;
        uploadedAt = Math.max(uploadedAt, upload.uploaded_at ?? asOf);
        earliest = Math.min(earliest, expires);
        chunks += declared.chunks.length;
      }
      parts.push({ member, pages: status.stagedPages });
      await progress();
    }
    if (expired) {
      // A live-only baseline holds no rows, so its expiry loses nothing.
      const held = members.some(member => contentTables.some(table => (member.counts[table] ?? 0) > 0));
      return held ? uploadedAt : null;
    }
    spend(chunks + members.length * SNAPSHOT_PART_CALLS);
    for (const { member, pages } of parts) {
      const rows = await readMigrationRun(env, principal, member, pages, true, progress);
      // A consent withdrawn while the part was read must not reach the report.
      await authorizeMigration(env, principal, member, true);
      const summary = await digestSnapshot(rows);
      if (summary.snapshotHash !== member.snapshotHash ||
          contentTables.some(table => summary.counts[table] !== member.counts[table])) {
        throw new ReportError("report_integrity");
      }
      for (const row of rows) facts.apply(row);
      await progress();
    }
    expiresAt = Math.min(expiresAt, earliest);
    return null;
  }
}
