import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { openDb } from "../store/db.js";
import { CloudBlobs, CloudSyncError } from "./cloud-blobs.js";
import { atomicCloudJson, clearCloudJson, cloudHome, currentCloudDevice, isRevived, readConnection, renewCloudCredential } from "./cloud-connection.js";
import { lastUploadKnown, recordUpload, noteRevocation } from "./cloud-notice.js";
import { deliverCloudJob } from "./cloud-delivery.js";
import { exportPageSchema } from "./cloud-export.js";
import { CloudHttp, CloudRequestError } from "./cloud-http.js";
import { liveStream, requireJob } from "./cloud-jobs.js";
import { bindSource, heldBack, heldBackSchema, saveUpgradeGap, upgradeGap } from "./cloud-prepare.js";
import { backfillComplete, cloudScope, consentBoundary, liveSelection, stageBaseline, stageLive } from "./cloud-stage.js";
import { journalHead } from "./journal.js";
import { SyncError } from "./tables.js";
import { contractDiagnostic } from "./contract-diagnostic.js";
import { ActivityContractError, authorizeUpload, parseContentBatch, contentKinds, MigrationContractError } from "./cloud-wire.js";
import type { CloudConnection } from "./cloud-connection.js";
import type { Consent, UploadScope } from "./cloud-wire.js";

export const cloudProgressSchema = z.strictObject({
  version: z.literal(1), instanceId: z.string(), updatedAtMs: z.number().int(),
  phase: z.enum(["disconnected", "local-only", "metadata-only", "disabled", "busy",
    "queued", "caught-up", "auth-required", "consent-required", "retry", "quarantine", "paused"]),
  sourceDomain: z.string().optional(), acknowledgedCut: z.number().int().nonnegative().optional(),
  excluded: z.number().int().nonnegative().default(0),
  attempts: z.number().int().nonnegative().default(0),
  retryAtMs: z.number().int().optional(), code: z.string().optional(),
  liveTurns: z.number().int().nonnegative().default(0),
  heldBack: heldBackSchema.optional(),
  /** Records from before the upgrade may be missing; how many cannot be known. */
  upgradeGap: z.boolean().optional(),
});
export type CloudProgress = z.infer<typeof cloudProgressSchema>;

export function cloudStatus(home: string): CloudProgress | null {
  const path = join(cloudHome(home), "status.json");
  return existsSync(path) ? cloudProgressSchema.parse(JSON.parse(readFileSync(path, "utf8"))) : null;
}

export function pauseCloud(home: string, paused = true): void {
  atomicCloudJson(home, "control.json", { paused });
}
function isPaused(home: string): boolean {
  const path = join(cloudHome(home), "control.json");
  return existsSync(path) && z.strictObject({ paused: z.boolean() })
    .parse(JSON.parse(readFileSync(path, "utf8"))).paused;
}

function validatePending(consent: Consent, payload: string): void {
  const job = requireJob(payload);
  const common = job.kind === "migration" ? job.begin : parseContentBatch(JSON.parse(job.body));
  if (consent.mode !== "managed-content") throw new CloudSyncError("content_consent_required");
  const scope: UploadScope = {
    deviceId: common.deviceId, projectId: common.projectId, rootId: common.rootId,
    consentVersion: common.consentVersion, fromMs: common.range.fromMs, toMs: common.range.toMs,
    contentKinds: consent.contentKinds, backfill: common.backfill,
  };
  authorizeUpload(consent, scope);
}

async function readCommittedCursor(
  blobs: CloudBlobs, http: CloudHttp, connection: CloudConnection, sourceDomain: string,
  consent: Consent, sequence: number, unbounded = false,
) {
  if (consent.mode !== "managed-content" || (consent.backfill !== undefined && !unbounded)) {
    throw new CloudSyncError("consent_pending_boundary_unverified");
  }
  const scope = cloudScope(connection, consent, false);
  // An empty export reads the committed cursor without requesting old content.
  blobs.renew();
  const page = exportPageSchema.parse(await http.request("/v1/activity/export", { body: JSON.stringify({
    deviceId: connection.deviceId, sourceDomain, generation: connection.generation,
    consentVersion: scope.consentVersion, projectId: scope.projectId, rootId: scope.rootId,
    range: { fromMs: scope.fromMs, toMs: scope.toMs }, backfill: null,
    afterSequence: sequence, throughSequence: sequence,
  }) }));
  blobs.renew();
  if (page.deviceId !== connection.deviceId || page.generation !== connection.generation ||
      page.sourceDomain !== sourceDomain || page.batches.length !== 0) {
    throw new CloudSyncError("consent_pending_boundary_unverified");
  }
  return page;
}

/** One bounded background step. Network backoff is persisted, never slept through. */
export async function runCloudStep(
  home: string, sourcePath: string,
  options: { readonly backfill?: boolean; readonly resume?: boolean; readonly fetcher?: typeof fetch;
    /** Lowers the rows per backfill part, so tests can split a small history. */
    readonly partRows?: number } = {},
): Promise<CloudProgress> {
  const stored = readConnection(home);
  // Renewal runs even while upload is paused or backing off: the login must outlive both.
  const connection = stored === null ? null : await renewCloudCredential(home, stored, options.fetcher);
  const previous = cloudStatus(home);
  const same = connection !== null && previous?.instanceId === connection.instanceId ? previous : null;
  const save = (phase: CloudProgress["phase"], fields: Partial<CloudProgress> = {}) => {
    const progress = cloudProgressSchema.parse({
      version: 1, instanceId: connection?.instanceId ?? "", updatedAtMs: Date.now(),
      excluded: same?.excluded ?? 0, liveTurns: same?.liveTurns ?? 0, ...fields, phase,
    });
    atomicCloudJson(home, "status.json", progress);
    return progress;
  };
  if (connection === null) return save("disconnected");
  if (options.resume) pauseCloud(home, false);
  if (isPaused(home)) return save("paused");
  if (!options.resume && same?.phase === "quarantine") return same;
  if (!options.resume && same?.phase === "retry" && (same.retryAtMs ?? 0) > Date.now()) return same;
  const blobs = new CloudBlobs(join(cloudHome(home), "spool.sqlite"));
  if (!blobs.acquire()) {
    blobs.close();
    return { version: 1, instanceId: connection.instanceId, updatedAtMs: Date.now(),
      phase: "busy", attempts: 0, excluded: 0, liveTurns: 0 };
  }
  try {
    const self = await currentCloudDevice(connection, options.fetcher, same?.attempts ?? 0,
      !lastUploadKnown(home, connection.deviceId));
    recordUpload(home, connection.deviceId, self.consent.mode === "managed-content",
      self.lastUploadAtMs ?? undefined);
    if (self.consent.mode === "local-only") return save("local-only");
    if (self.consent.mode === "metadata") return save("metadata-only", { code: "raw_transport_not_enabled" });
    if (!self.ingestEnabled) return save("disabled");
    blobs.prune();
    const consent = self.consent;
    const revived = isRevived(home, connection);
    let uploaded: ReturnType<CloudBlobs["cursor"]> = null;
    let fromPreBoundary = false;
    const before = openDb(sourcePath);
    try {
      // An install from before consent boundaries still has to say what it had sent,
      // even when its login never died.
      const preBoundary = before.prepare("SELECT 1 FROM meta WHERE key LIKE 'cloud.consent:%'").get() === null;
      if (revived || preBoundary) {
        const domain = journalHead(before).sourceDomain;
        uploaded = blobs.cursor(blobs.liveStreamFor(connection.deviceId, domain)
          ?? liveStream(connection.instanceId, domain));
        // A sent position with no boundary only comes from that older version. Remembered,
        // so its queued batch is still rebuilt after a failed attempt.
        if (preBoundary && uploaded !== null) {
          before.prepare("INSERT OR IGNORE INTO meta(key,value) VALUES('cloud.preBoundary','1')").run();
        }
      }
      fromPreBoundary = before.prepare("SELECT 1 FROM meta WHERE key='cloud.preBoundary'").get() !== null;
    } finally {
      before.close();
    }
    let gap = upgradeGap(sourcePath, consent.grantedAtMs);
    bindSource(sourcePath, connection, consent.version, {
      kinds: contentKinds.every(kind => consent.contentKinds.includes(kind)) ? ["search", "load"] :
        consent.countingKinds ?? [],
      fromMs: consent.grantedAtMs,
    }, uploaded === null ? undefined : { fromMs: consent.grantedAtMs, uploadedThrough: uploaded.ack_cut,
      everything: liveSelection(consent) === "full-history" });
    const source = openDb(sourcePath);
    try {
      const head = journalHead(source);
      const boundary = consentBoundary(source, connection, self.consent, head);
      // A re-approval of the same device mints a new instanceId; resolve the
      // stream by device+source so the existing epoch is resumed, not rebuilt.
      const streamId = blobs.liveStreamFor(connection.deviceId, head.sourceDomain)
        ?? liveStream(connection.instanceId, head.sourceDomain);
      let migration = blobs.pendingMigration(connection.deviceId, head.sourceDomain);
      let cursor = blobs.cursor(streamId);
      const http = new CloudHttp(connection.origin, connection.token, options.fetcher, 30_000, same?.attempts ?? 0);
      const pending = blobs.pending(streamId);
      const pendingJob = pending === null ? null : requireJob(pending.payload);
      if (pendingJob !== null && pendingJob.kind !== "cdc") throw new CloudSyncError("invalid_spool_job");
      const staged = migration === null ? null : requireJob(migration.payload);
      // A batch staged by an install from before consent boundaries can never be resent as
      // is. Approving the dead login again is what lets it be rebuilt.
      // The same holds with a living login: the batch is only rebuilt once the server's
      // cursor shows whether it was already accepted.
      const unbounded = (revived || fromPreBoundary) && pendingJob !== null && pendingJob.boundary === undefined;
      // Kept until that batch is gone, so a failed attempt is retried.
      if (revived && !unbounded) clearCloudJson(home, "revived.json");
      const oldLive = pendingJob !== null && (unbounded ||
        parseContentBatch(JSON.parse(pendingJob.body)).consentVersion < self.consent.version);
      const oldSnapshot = staged?.kind === "migration" &&
        (fromPreBoundary && staged.boundary === undefined || staged.begin.consentVersion < self.consent.version);
      if (oldLive || oldSnapshot) {
        const { head: remote, start } = await readCommittedCursor(
          blobs, http, connection, head.sourceDomain, self.consent, cursor?.ack_sequence ?? 0, unbounded);
        if (cursor === null) {
          if (oldLive || !oldSnapshot || staged.begin.purpose !== "initial" ||
              (remote === null ? start !== null : remote.sequence !== 0 || start?.sequence !== 0 ||
                start.journalThrough !== staged.begin.cut || remote.journalThrough !== staged.begin.cut ||
                remote.journalThrough > boundary.cut)) {
            throw new CloudSyncError("consent_pending_boundary_unverified");
          }
          if (remote !== null) {
            blobs.initialize({ streamId, deviceId: connection.deviceId, sourceDomain: head.sourceDomain,
              sequence: remote.sequence, cut: remote.journalThrough });
            cursor = blobs.cursor(streamId);
          }
        } else {
          // A backfill never moves the live cursor. Only the known pending live
          // batch can explain a server position ahead of our last receipt.
          if (start?.sequence !== cursor.ack_sequence || start.journalThrough !== cursor.ack_cut ||
              remote === null || !((remote.sequence === cursor.ack_sequence && remote.journalThrough === cursor.ack_cut) ||
                (oldLive && pending !== null && remote.sequence === pending.sequence &&
                  remote.journalThrough === pending.journal_through))) {
            throw new CloudSyncError("consent_pending_boundary_unverified");
          }
          if (oldLive && pending !== null) {
            blobs.discardPendingLive(streamId, pending.sequence, remote);
            cursor = blobs.cursor(streamId);
          }
        }
        if (oldSnapshot && migration !== null) {
          blobs.discardStream(migration.stream_id);
          migration = null;
        }
        blobs.prune();
      }
      if (cursor !== null && migration !== null && staged?.kind === "migration" &&
          staged.begin.purpose === "initial" && (blobs.cursor(migration.stream_id)?.ack_sequence ?? 0) === 0) {
        // A second initial epoch for a stream already initialized by this device
        // cannot be accepted. This also handles a reconnect without reapproval.
        blobs.discardStream(migration.stream_id);
        migration = null;
      }
      const historical = self.consent.backfill;
      const backfillDone = historical !== undefined &&
        backfillComplete(source, blobs, head.sourceDomain, historical.snapshotId);
      let held = heldBack(source);
      // A backfill that cannot fit one snapshot must not stop newer records or hide what is missing.
      const tooLargeRow = source.prepare<{ value: string }, []>(
        "SELECT value FROM meta WHERE key='cloud.backfillTooLarge'").get();
      let tooLarge = historical !== undefined && tooLargeRow?.value === historical.snapshotId;
      if (held !== null && backfillDone && historical.range.fromMs <= held.fromMs &&
          historical.range.toMs > held.toMs) {
        source.prepare("DELETE FROM meta WHERE key='cloud.heldBack'").run();
        held = null;
      }
      if (cursor === null && migration === null) {
        await stageBaseline(home, source, blobs, connection, self.consent, "initial", options.partRows);
        migration = blobs.pendingMigration(connection.deviceId, head.sourceDomain);
      } else if (cursor !== null && migration === null && !backfillDone && !tooLarge &&
          (options.backfill || historical !== undefined)) {
        try {
          await stageBaseline(home, source, blobs, connection, self.consent, "backfill", options.partRows);
        } catch (error) {
          if (historical === undefined || !(error instanceof CloudSyncError || error instanceof MigrationContractError) ||
              !["snapshot_pressure", "snapshot_limit"].includes(error.code)) throw error;
          source.prepare(`INSERT INTO meta(key,value) VALUES('cloud.backfillTooLarge',?)
            ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run(historical.snapshotId);
          tooLarge = true;
        }
        migration = blobs.pendingMigration(connection.deviceId, head.sourceDomain);
      }
      let batch = blobs.pending(streamId);
      const migrationTurn = migration !== null && (cursor === null || (same?.liveTurns ?? 0) >= 5);
      if (cursor !== null && batch === null && !migrationTurn) {
        await stageLive(source, blobs, connection, self.consent);
        batch = blobs.pending(streamId);
      }
      batch = migrationTurn ? migration : batch ?? migration;
      if (gap !== null && backfillDone && historical.range.fromMs <= gap.fromMs && historical.range.toMs > gap.toMs) {
        saveUpgradeGap(source, null);
        gap = null;
      }
      const notice = { ...(held === null ? {} : { heldBack: held }), ...(gap === null ? {} : { upgradeGap: true }) };
      if (batch === null) return save("caught-up", {
        ...notice,
        sourceDomain: head.sourceDomain, acknowledgedCut: cursor?.ack_cut ?? 0,
        ...(tooLarge ? { code: "backfill_too_large" } :
          liveSelection(self.consent) === "direct-activity" ? { code: "eligible_activity_confirmed" } : {}),
      });
      if (isPaused(home)) return save("paused");
      const job = requireJob(batch.payload);
      if (job.boundary?.instanceId !== boundary.instanceId || job.boundary.cut !== boundary.cut ||
          (job.kind === "cdc" && job.selection !== liveSelection(self.consent))) {
        // The server may already have committed a pending batch. Do not resend
        // its chunks or replace its sequence without reconciling that receipt.
        throw new CloudSyncError("consent_pending_boundary_unverified");
      }
      validatePending(self.consent, batch.payload);
      const result = await deliverCloudJob(blobs, http, batch);
      if (result.accepted) {
        recordUpload(home, connection.deviceId, true, Date.now());
        if (result.kind === "migration" && job.kind === "migration" && job.begin.purpose === "initial") {
          blobs.initialize({
            streamId, deviceId: connection.deviceId, sourceDomain: head.sourceDomain,
            sequence: result.status.cursor.sequence, cut: result.status.cursor.journalThrough,
          });
        }
        blobs.acknowledge({
          streamId: batch.stream_id, sequence: batch.sequence, payloadHash: batch.payload_hash,
        });
        blobs.prune();
      }
      return save("queued", {
        ...notice,
        sourceDomain: head.sourceDomain, acknowledgedCut: blobs.cursor(streamId)?.ack_cut ?? 0,
        excluded: (same?.excluded ?? 0) + (result.accepted ? result.excluded : 0),
        liveTurns: result.kind === "cdc" ? (same?.liveTurns ?? 0) + 1 : 0,
      });
    } finally {
      source.close();
    }
  } catch (error) {
    if (error instanceof CloudRequestError) {
      if (error.state === "auth-required") await noteRevocation(home, connection, options.fetcher);
      return save(error.state === "quarantined" ? "quarantine" : error.state, {
        code: error.code, retryAtMs: error.retryAtMs ?? undefined, attempts: (same?.attempts ?? 0) + 1,
      });
    }
    if (error instanceof z.ZodError) return save("quarantine", { code: contractDiagnostic(error) });
    if (error instanceof CloudSyncError || error instanceof SyncError || error instanceof ActivityContractError) {
      if (error.code === "credentials_expired") await noteRevocation(home, connection, options.fetcher);
      return save(/consent/.test(error.code) ? "consent-required" :
        /credentials|identity/.test(error.code) ? "auth-required" : "quarantine", { code: error.code });
    }
    throw error;
  } finally {
    blobs.close();
  }
}
