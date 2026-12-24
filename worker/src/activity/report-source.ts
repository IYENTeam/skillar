import { z } from "zod";
import { consentSchema } from "../../../shared/activity-consent.ts";
import { contentKinds } from "../../../shared/activity-schema.ts";
import type { ReportRequest, SourceRevision } from "../../../shared/activity-query.ts";
import { contentTables } from "../../../shared/activity-content.ts";
import type { ContentRow } from "../../../shared/activity-content.ts";
import { migrationBeginSchema, summarizeSnapshot } from "../../../shared/activity-sync.ts";
import { exportContent } from "./export-service.ts";
import { exportMigration } from "./migrations.ts";
import { ReportError } from "./report-types.ts";
import type { ReportEnv } from "./report-types.ts";
import type { IngestPrincipal } from "./types.ts";
import { sourceBatchExpiry } from "./content-retention.ts";

const key = (row: ContentRow) => `${row.table}\0${row.key}`;
const MIN_TIME = -8_640_000_000_000_000, MAX_TIME = 8_640_000_000_000_000;
/** Longer than one processing step: a record this close to expiry would take the finished report with it. */
const READ_WINDOW_MS = 30 * 60_000;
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
 */
export async function loadFactRows(
  env: ReportEnv, principal: IngestPrincipal, request: ReportRequest, revision: SourceRevision, asOf: number,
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
  const lost = await lastExpiredBatch();
  let expiredThroughMs: number | null = null;
  let facts = new Map<string, ContentRow>();
  if (lost !== null) {
    sequence = lost.sequence;
    cut = lost.journalThrough;
    expiredThroughMs = lost.uploadedAt;
  } else {
    const snapshot = await snapshotRows();
    facts = new Map(snapshot.rows.map(row => [key(row), row]));
    expiredThroughMs = snapshot.expiredThroughMs;
  }
  if (expiredThroughMs !== null && sequence === revision.sequence) throw new ReportError("report_expired", 410);
  for (;;) {
    const page = await exportContent(env, principal, {
      deviceId: request.deviceId, sourceDomain: request.sourceDomain, generation: request.generation,
      consentVersion: request.consentVersion, projectId: request.projectId, rootId: request.rootId,
      range: request.range, backfill: request.backfill,
      afterSequence: sequence, throughSequence: revision.sequence, limit: 4,
    });
    if (page.start === null || page.start.sequence !== sequence || page.start.journalThrough > cut) {
      throw new ReportError("source_gap");
    }
    let previous = page.start.journalThrough;
    for (const { batch, document } of page.batches) {
      if (batch.sequence !== sequence + 1 || batch.journal.from !== previous) throw new ReportError("source_gap");
      sequence = batch.sequence;
      previous = batch.journal.through;
      if (previous <= cut) continue;
      // A later full read grant cannot recreate columns or original keys omitted
      // by an earlier selected-field upload. Require a new full baseline instead.
      for (const row of document.rows) {
        if (row.revision <= cut) continue;
        if (row.operation === "delete") facts.delete(key(row));
        else facts.set(key(row), row);
      }
      cut = previous;
    }
    if (page.cursor?.sequence !== sequence || page.cursor.journalThrough !== previous ||
        (page.hasMore && page.batches.length === 0)) throw new ReportError("source_gap");
    if (!page.hasMore) break;
  }
  if (sequence !== revision.sequence || cut !== revision.journalThrough) throw new ReportError("source_gap");
  return {
    rows: [...facts.values()],
    expiresAt,
    /** Latest upload time of anything left out; null when every record is still kept. */
    expiredThroughMs,
    coverage: {
      complete: begin.backfill !== null && begin.range.fromMs === MIN_TIME && begin.range.toMs === MAX_TIME,
      fromMs: begin.range.fromMs, toMs: begin.range.toMs,
    },
  };

  /** Walk back from the pinned revision; stop at the first batch that is no longer kept. */
  async function lastExpiredBatch() {
    for (let before = revision.sequence + 1; before > sequence + 1;) {
      const batches = z.array(uploadSchema.extend({
        sequence: z.number().int(), batch_id: z.string(), journal_through: z.number().int(), consent_version: z.number().int(),
      })).parse((await env.ACTIVITY.prepare(`SELECT r.sequence,r.batch_id,r.journal_through,
          json_extract(r.metadata_json,'$.consentVersion') AS consent_version,
          max(u.created_at) AS uploaded_at,COALESCE(max(u.state IN ('purging','purged')),0) AS purged
        FROM ingest_receipts r LEFT JOIN content_uploads u USING (account_id,generation,device_id,source_domain,batch_id)
        WHERE r.account_id=? AND r.generation=? AND r.device_id=? AND r.source_domain=?
          AND r.sequence>? AND r.sequence<? GROUP BY r.sequence ORDER BY r.sequence DESC LIMIT 50`)
        .bind(...identity, sequence, before).all()).results);
      if (batches.length === 0) return null;
      for (const batch of batches) {
        const expires = await inputBatchExpiry(env, principal, request.sourceDomain,
          batch.batch_id, batch.consent_version, true);
        if (batch.purged === 1 || expires <= horizon) {
          return { sequence: batch.sequence, journalThrough: batch.journal_through, uploadedAt: batch.uploaded_at ?? asOf };
        }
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
