import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { openDb } from "../store/db.js";
import { CloudBlobs, CloudSyncError } from "./cloud-blobs.js";
import { atomicCloudJson, cloudHome, currentCloudDevice, readConnection } from "./cloud-connection.js";
import { deliverCloudJob } from "./cloud-delivery.js";
import { exportPageSchema } from "./cloud-export.js";
import { CloudHttp, CloudRequestError } from "./cloud-http.js";
import { liveStream, requireJob } from "./cloud-jobs.js";
import { bindSource } from "./cloud-prepare.js";
import { cloudScope, consentBoundary, liveSelection, stageBaseline, stageLive } from "./cloud-stage.js";
import { journalHead } from "./journal.js";
import { SyncError } from "./tables.js";
import { contractDiagnostic } from "./contract-diagnostic.js";
import { ActivityContractError, authorizeUpload, parseContentBatch } from "./cloud-wire.js";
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
  consent: Consent, sequence: number,
) {
  if (consent.mode !== "managed-content" || consent.backfill !== undefined) {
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
  options: { readonly backfill?: boolean; readonly resume?: boolean; readonly fetcher?: typeof fetch } = {},
): Promise<CloudProgress> {
  const connection = readConnection(home);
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
    const self = await currentCloudDevice(connection, options.fetcher, same?.attempts ?? 0);
    if (self.consent.mode === "local-only") return save("local-only");
    if (self.consent.mode === "metadata") return save("metadata-only", { code: "raw_transport_not_enabled" });
    if (!self.ingestEnabled) return save("disabled");
    blobs.prune();
    bindSource(sourcePath, connection, self.consent.version);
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
      if (pending !== null && cursor !== null) {
        const job = requireJob(pending.payload);
        if (job.kind !== "cdc") throw new CloudSyncError("invalid_spool_job");
        const old = parseContentBatch(JSON.parse(job.body));
        if (old.consentVersion < self.consent.version) {
          const page = await readCommittedCursor(blobs, http, connection, head.sourceDomain, self.consent, cursor.ack_sequence);
          const remote = page.head;
          if (page.start?.sequence !== cursor.ack_sequence || page.start.journalThrough !== cursor.ack_cut ||
              remote === null || !((remote.sequence === cursor.ack_sequence && remote.journalThrough === cursor.ack_cut) ||
                (remote.sequence === pending.sequence && remote.journalThrough === pending.journal_through))) {
            throw new CloudSyncError("consent_pending_boundary_unverified");
          }
          blobs.discardPendingLive(streamId, pending.sequence, remote);
          cursor = blobs.cursor(streamId);
          blobs.prune();
        }
      }
      if (cursor === null && migration !== null) {
        const staged = requireJob(migration.payload);
        if (staged.kind === "migration" && staged.begin.purpose === "initial" &&
            staged.begin.consentVersion < self.consent.version) {
          const { head: remote, start } = await readCommittedCursor(blobs, http, connection, head.sourceDomain, self.consent, 0);
          if (remote !== null) {
            if (remote.sequence !== 0 || start?.sequence !== 0 ||
                start.journalThrough !== staged.begin.cut || remote.journalThrough !== staged.begin.cut ||
                remote.journalThrough > boundary.cut) {
              throw new CloudSyncError("consent_pending_boundary_unverified");
            }
            blobs.initialize({ streamId, deviceId: connection.deviceId, sourceDomain: head.sourceDomain,
              sequence: remote.sequence, cut: remote.journalThrough });
            cursor = blobs.cursor(streamId);
          } else if (start !== null) {
            throw new CloudSyncError("consent_pending_boundary_unverified");
          }
          blobs.discardStream(migration.stream_id);
          migration = null;
          blobs.prune();
        }
      }
      if (cursor !== null && migration !== null) {
        const staged = requireJob(migration.payload);
        const stagedCursor = blobs.cursor(migration.stream_id);
        if (staged.kind === "migration" && staged.begin.purpose === "backfill" &&
            staged.begin.consentVersion < self.consent.version) {
          // Unlike an initial snapshot, a backfill cannot create or move the live
          // cursor, even if its completion response was lost. Verify that the
          // live stream can resume before discarding the obsolete spool copy.
          const { head: remote, start } = await readCommittedCursor(
            blobs, http, connection, head.sourceDomain, self.consent, cursor.ack_sequence);
          if (start?.sequence !== cursor.ack_sequence || start.journalThrough !== cursor.ack_cut ||
              remote?.sequence !== cursor.ack_sequence || remote.journalThrough !== cursor.ack_cut) {
            throw new CloudSyncError("consent_pending_boundary_unverified");
          }
          blobs.discardStream(migration.stream_id);
          migration = null;
          blobs.prune();
        } else if (staged.kind === "migration" && staged.begin.purpose === "initial" &&
            (stagedCursor?.ack_sequence ?? 0) === 0) {
          // Staged by an earlier reconnect of this same device; the server must
          // reject a second initial epoch (migration_epoch_required). It was
          // never accepted, so drop the local spool entry and resume live.
          blobs.discardStream(migration.stream_id);
          migration = null;
        }
      }
      const historical = self.consent.backfill;
      const backfillDone = historical !== undefined &&
        blobs.backfillAcked(head.sourceDomain, historical.snapshotId);
      if (cursor === null && migration === null) {
        await stageBaseline(home, source, blobs, connection, self.consent, "initial");
        migration = blobs.pendingMigration(connection.deviceId, head.sourceDomain);
      } else if (cursor !== null && migration === null && !backfillDone &&
          (options.backfill || historical !== undefined)) {
        await stageBaseline(home, source, blobs, connection, self.consent, "backfill");
        migration = blobs.pendingMigration(connection.deviceId, head.sourceDomain);
      }
      let batch = blobs.pending(streamId);
      const migrationTurn = migration !== null && (cursor === null || (same?.liveTurns ?? 0) >= 5);
      if (cursor !== null && batch === null && !migrationTurn) {
        await stageLive(source, blobs, connection, self.consent);
        batch = blobs.pending(streamId);
      }
      batch = migrationTurn ? migration : batch ?? migration;
      if (batch === null) return save("caught-up", {
        sourceDomain: head.sourceDomain, acknowledgedCut: cursor?.ack_cut ?? 0,
        ...(liveSelection(self.consent) === "direct-activity" ? { code: "eligible_activity_confirmed" } : {}),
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
        sourceDomain: head.sourceDomain, acknowledgedCut: blobs.cursor(streamId)?.ack_cut ?? 0,
        excluded: (same?.excluded ?? 0) + (result.accepted ? result.excluded : 0),
        liveTurns: result.kind === "cdc" ? (same?.liveTurns ?? 0) + 1 : 0,
      });
    } finally {
      source.close();
    }
  } catch (error) {
    if (error instanceof CloudRequestError) return save(
      error.state === "quarantined" ? "quarantine" : error.state, {
      code: error.code, retryAtMs: error.retryAtMs ?? undefined, attempts: (same?.attempts ?? 0) + 1,
    });
    if (error instanceof z.ZodError) return save("quarantine", { code: contractDiagnostic(error) });
    if (error instanceof CloudSyncError || error instanceof SyncError || error instanceof ActivityContractError) return save(
      /consent/.test(error.code) ? "consent-required" :
        /credentials|identity/.test(error.code) ? "auth-required" : "quarantine",
      { code: error.code });
    throw error;
  } finally {
    blobs.close();
  }
}
