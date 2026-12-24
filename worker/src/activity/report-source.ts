import { z } from "zod";
import { consentSchema } from "../../../shared/activity-consent.ts";
import { contentKinds } from "../../../shared/activity-schema.ts";
import type { ActivityQuery, ReportRequest, SourceRevision } from "../../../shared/activity-query.ts";
import { contentTables } from "../../../shared/activity-content.ts";
import type { ContentRow } from "../../../shared/activity-content.ts";
import { migrationBeginSchema, summarizeSnapshot } from "../../../shared/activity-sync.ts";
import { exportMigration } from "./migrations.ts";
import { ReportError } from "./report-types.ts";
import type { ReportEnv } from "./report-types.ts";
import type { IngestPrincipal } from "./types.ts";
import { deviceGrants, sourceBatchExpiry } from "./content-retention.ts";
import { readBatches } from "./report-batches.ts";
import { factSets } from "./report-facts.ts";

const MIN_TIME = -8_640_000_000_000_000, MAX_TIME = 8_640_000_000_000_000;
/** Longer than one processing step: a record this close to expiry would take the finished report with it. */
const READ_WINDOW_MS = 30 * 60_000;
/** Leaves room under the 10,000 calls one Worker invocation may make by default. A batch object takes one call. */
const MAX_CALLS = 9_000;
const SNAPSHOT_PAGE_CALLS = 25;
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
  revision: SourceRevision, asOf: number, progress: () => Promise<void>,
) {
  const raw = await env.ACTIVITY.prepare(`SELECT begin_json FROM migration_runs
    WHERE account_id=? AND generation=? AND device_id=? AND source_domain=? AND state='complete' AND cut<=?
      AND json_extract(begin_json,'$.projectId')=? AND json_extract(begin_json,'$.rootId') IS ?
    ORDER BY cut DESC,json_extract(begin_json,'$.counts.recording_clock') DESC,snapshot_id LIMIT 1`)
    .bind(principal.accountId, principal.generation, principal.deviceId, request.sourceDomain,
      revision.journalThrough, request.projectId, request.rootId).first();
  if (raw === null) throw new ReportError("source_missing", 404);
  const begin = migrationBeginSchema.parse(JSON.parse(z.object({ begin_json: z.string() }).parse(raw).begin_json));
  const reference = {
    deviceId: request.deviceId, sourceDomain: request.sourceDomain, generation: request.generation,
    snapshotId: begin.snapshotId,
  };
  const identity = [principal.accountId, principal.generation, principal.deviceId, request.sourceDomain];
  const horizon = asOf + READ_WINDOW_MS;
  let expiresAt = MAX_TIME;
  const anchor = await env.ACTIVITY.prepare(`SELECT COALESCE(max(sequence),0) AS sequence FROM ingest_receipts
    WHERE account_id=? AND generation=? AND device_id=? AND source_domain=?
      AND state='projected' AND projected_through<=? AND sequence<=?`)
    .bind(...identity, begin.cut, revision.sequence).first();
  let sequence = z.object({ sequence: z.number().int() }).parse(anchor).sequence, cut = begin.cut;
  let calls = 0;
  const lost = await lastExpiredBatch();
  let expiredThroughMs: number | null = null;
  const facts = factSets(queries);
  if (lost !== null) {
    sequence = lost.sequence;
    cut = lost.journalThrough;
    expiredThroughMs = lost.uploadedAt;
  } else {
    const snapshot = await snapshotRows();
    for (const row of snapshot.rows) facts.apply(row);
    expiredThroughMs = snapshot.expiredThroughMs;
  }
  if (expiredThroughMs !== null && sequence === revision.sequence) throw new ReportError("report_expired", 410);
  await readBatches(env, principal, request, { sequence, through: revision.sequence, journalThrough: lost?.journalThrough ?? null }, batch => {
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
  }, progress);
  if (sequence !== revision.sequence || cut !== revision.journalThrough) throw new ReportError("source_gap");
  return {
    /** Throws when the rows of this query alone were too many. */
    rows: facts.rows,
    expiresAt,
    /** What this invocation may still spend on writing the result. */
    callsLeft: MAX_CALLS - calls,
    /** Latest upload time of anything left out; null when every record is still kept. */
    expiredThroughMs,
    coverage: {
      complete: begin.backfill !== null && begin.range.fromMs === MIN_TIME && begin.range.toMs === MAX_TIME,
      fromMs: begin.range.fromMs, toMs: begin.range.toMs,
    },
  };

  /** Walk back from the pinned revision; stop at the first batch that is no longer kept. */
  async function lastExpiredBatch() {
    const grants = await deviceGrants(env, principal);
    for (let before = revision.sequence + 1; before > sequence + 1;) {
      const batches = z.array(uploadSchema.extend({
        sequence: z.number().int(), journal_through: z.number().int(), consent_version: z.number().int(),
        created_at: z.number().nullable(), objects: z.number().int(),
      })).parse((await env.ACTIVITY.prepare(`SELECT r.sequence,r.journal_through,
          json_extract(r.metadata_json,'$.consentVersion') AS consent_version,min(u.created_at) AS created_at,count(u.object_key) AS objects,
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
        // Stop with a reason before the platform stops the invocation without one.
        if ((calls += batch.objects) > MAX_CALLS) throw new ReportError("report_pressure");
        expiresAt = Math.min(expiresAt, expires);
        before = batch.sequence;
      }
    }
    return null;
  }

  async function snapshotRows(): Promise<{ readonly rows: ContentRow[]; readonly expiredThroughMs: number | null }> {
    const status = await exportMigration(env, principal, reference);
    if (!status.accepted || status.migration.snapshotHash !== begin.snapshotHash) throw new ReportError("source_gap");
    let earliest = MAX_TIME, uploadedAt = MIN_TIME, expired = false;
    for (let page = 0; page < begin.pageCount; page++) {
      const declared = status.stagedPages[page];
      if (declared === undefined) throw new ReportError("source_gap");
      const expires = await inputBatchExpiry(env, principal, request.sourceDomain,
        declared.batchId, begin.consentVersion, Object.values(declared.counts).some(count => count > 0));
      const upload = uploadSchema.parse(await env.ACTIVITY.prepare(`SELECT max(created_at) AS uploaded_at,
          COALESCE(max(state IN ('purging','purged')),0) AS purged FROM content_uploads
        WHERE account_id=? AND generation=? AND device_id=? AND source_domain=? AND batch_id=?`)
        .bind(...identity, declared.batchId).first());
      expired ||= upload.purged === 1 || expires <= horizon;
      uploadedAt = Math.max(uploadedAt, upload.uploaded_at ?? asOf);
      earliest = Math.min(earliest, expires);
    }
    if (expired) {
      // A live-only baseline holds no rows, so its expiry loses nothing.
      return { rows: [], expiredThroughMs: contentTables.some(table => (begin.counts[table] ?? 0) > 0) ? uploadedAt : null };
    }
    if ((calls += begin.pageCount * SNAPSHOT_PAGE_CALLS) > MAX_CALLS) throw new ReportError("report_pressure");
    const rows: ContentRow[] = [];
    for (let page = 0; page < begin.pageCount; page++) {
      const exported = await exportMigration(env, principal, { ...reference, page });
      if (exported.document === null || exported.migration.snapshotHash !== begin.snapshotHash) {
        throw new ReportError("source_gap");
      }
      rows.push(...exported.document.rows);
    }
    const summary = await summarizeSnapshot(rows);
    if (summary.snapshotHash !== begin.snapshotHash ||
        contentTables.some(table => summary.counts[table] !== begin.counts[table])) {
      throw new ReportError("report_integrity");
    }
    expiresAt = Math.min(expiresAt, earliest);
    return { rows, expiredThroughMs: null };
  }
}
