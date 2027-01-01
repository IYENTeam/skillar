import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { z } from "zod";
import type { Db } from "../store/db.js";
import { CloudSyncError } from "./cloud-blobs.js";
import type { CloudBlobs } from "./cloud-blobs.js";
import { cloudHome } from "./cloud-connection.js";
import type { CloudConnection } from "./cloud-connection.js";
import { coveredRows, sha256, snapshotParts, snapshotRecords } from "./cloud-documents.js";
import { liveStream, stageCdcJob, stageMigrationJob } from "./cloud-jobs.js";
import { preparedPath, preparedSchema } from "./cloud-prepare.js";
import { journalHead, readJournal } from "./journal.js";
import { readDirectActivity } from "./direct-activity.js";
import { activitySessionRef } from "./activity-session-ref.js";
import type { Mutation } from "./tables.js";
import { MAX_CONTENT_BYTES, MAX_SNAPSHOT_ROWS, snapshotPartId, usesCountingTransport } from "./cloud-wire.js";
import type { Consent, ContentRow, UploadScope } from "./cloud-wire.js";

export const CLOUD_TIME_END = 8_640_000_000_000_000;

export function liveSelection(consent: Consent) {
  const historical = consent.mode === "managed-content" && !usesCountingTransport(consent) &&
    consent.backfill?.range.toMs === CLOUD_TIME_END;
  return historical ? "full-history" : "direct-activity";
}

export function migrationPrefix(connection: CloudConnection, sourceDomain: string): string {
  return `cloud-migration:${connection.instanceId}:${sourceDomain}:`;
}

/** Whole-device transport requires its explicit browser scope, not an arbitrary project. */
export function cloudScope(
  connection: CloudConnection, consent: Consent, historical: boolean,
): UploadScope {
  if (consent.mode !== "managed-content") throw new CloudSyncError("content_consent_required");
  const projectId = `device:${connection.deviceId}`;
  if (consent.scope.deviceId !== connection.deviceId ||
      !consent.scope.projectIds.includes(projectId) || consent.scope.rootIds.length !== 0) {
    throw new CloudSyncError("whole_device_consent_required");
  }
  if (historical && consent.backfill === undefined) throw new CloudSyncError("backfill_consent_required");
  const history = historical ? consent.backfill : undefined;
  return {
    deviceId: connection.deviceId, projectId, rootId: null,
    consentVersion: consent.version, contentKinds: consent.contentKinds,
    fromMs: history?.range.fromMs ?? consent.grantedAtMs,
    toMs: history?.range.toMs ?? CLOUD_TIME_END,
    backfill: history === undefined ? null : {
      version: history.version, snapshotId: history.snapshotId, journalCut: history.journalCut,
    },
  };
}

function savedParts(source: Db, snapshotId: string): number | null {
  const row = source.prepare<{ value: string }, []>("SELECT value FROM meta WHERE key='cloud.backfillParts'").get();
  if (row === null || row === undefined) return null;
  const saved = z.strictObject({ snapshotId: z.string(), count: z.number().int() }).parse(JSON.parse(row.value));
  return saved.snapshotId === snapshotId ? saved.count : null;
}

/** Every part of this backfill has been accepted by the server. */
export function backfillComplete(source: Db, blobs: CloudBlobs, sourceDomain: string, snapshotId: string): boolean {
  const count = savedParts(source, snapshotId) ?? 1;
  return Array.from({ length: count }, (_, index) => snapshotPartId(snapshotId, index))
    .every(id => blobs.backfillAcked(sourceDomain, id));
}

export async function stageBaseline(
  home: string, source: Db, blobs: CloudBlobs, connection: CloudConnection,
  consent: Consent, purpose: "initial" | "backfill", partRows?: number,
) {
  const head = journalHead(source);
  const historical = consent.mode === "managed-content" && consent.backfill !== undefined;
  const scope = cloudScope(connection, consent, historical);
  let snapshotId: string = randomUUID();
  const boundary = consentBoundary(source, connection, consent, head);
  let cut = historical ? 0 : boundary.cut;
  let records: readonly Mutation[] = [];
  if (historical) {
    const prepared = preparedSchema.parse(JSON.parse(
      readFileSync(join(cloudHome(home), "prepared.json"), "utf8")));
    if (prepared.instanceId !== connection.instanceId || prepared.deviceId !== connection.deviceId ||
        prepared.generation !== connection.generation || prepared.sourceDomain !== head.sourceDomain ||
        prepared.snapshotId !== scope.backfill?.snapshotId || prepared.cut !== scope.backfill.journalCut ||
        // A group that has started may finish after the day the snapshot was prepared for.
        (prepared.expiresAtMs <= Date.now() && !blobs.backfillAcked(head.sourceDomain, prepared.snapshotId))) {
      throw new CloudSyncError("prepared_snapshot_mismatch");
    }
    snapshotId = prepared.snapshotId;
    cut = prepared.cut;
    const frozen = new Database(preparedPath(home, snapshotId), { readonly: true });
    try {
      const frozenHead = journalHead(frozen);
      if (frozenHead.cut !== cut || frozenHead.sourceDomain !== head.sourceDomain) {
        throw new CloudSyncError("prepared_snapshot_mismatch");
      }
      records = snapshotRecords(frozen, cut);
    } finally {
      frozen.close();
    }
  } else if (purpose === "backfill") {
    throw new CloudSyncError("backfill_consent_required");
  }
  const saved = savedParts(source, snapshotId);
  // Parts already accepted are never sent again; the next missing one goes out.
  let index = 0;
  while (index < (saved ?? 1) && blobs.backfillAcked(head.sourceDomain, snapshotPartId(snapshotId, index))) index++;
  if (index >= (saved ?? 1)) return null;
  const transformed = await coveredRows(consent, scope, records);
  const parts = historical ? snapshotParts(transformed.rows, partRows) : [transformed.rows];
  if (parts.length > 1) {
    source.prepare(`INSERT INTO meta(key,value) VALUES('cloud.backfillParts',?)
      ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run(JSON.stringify({ snapshotId, count: parts.length }));
  }
  const partId = snapshotPartId(snapshotId, index);
  return stageMigrationJob(blobs, {
    streamId: `${migrationPrefix(connection, head.sourceDomain)}${partId}`,
    reference: {
      deviceId: connection.deviceId, generation: connection.generation,
      sourceDomain: head.sourceDomain, snapshotId: partId, cut,
      // Only the first part opens the live stream.
      purpose: index === 0 ? purpose : "backfill",
    },
    consent, scope, boundary, rows: parts[index]!, excluded: index === 0 ? transformed.excluded : 0,
    ...(parts.length > 1 ? { part: { index, count: parts.length } } : {}),
  });
}

export function consentBoundary(source: Db, connection: CloudConnection, consent: Consent,
  head: ReturnType<typeof journalHead>) {
  if (consent.mode !== "managed-content") throw new CloudSyncError("content_consent_required");
  const key = `cloud.consent:${connection.instanceId}:${consent.version}`;
  const row = source.prepare<{ value: string }, [string]>("SELECT value FROM meta WHERE key=?").get(key);
  if (row === null) throw new CloudSyncError("consent_boundary_missing");
  const boundary = z.object({ sourceDomain: z.string(), cut: z.number().int().nonnegative() })
    .parse(JSON.parse(row.value));
  if (boundary.sourceDomain !== head.sourceDomain || boundary.cut > head.cut) {
    throw new CloudSyncError("consent_boundary_mismatch");
  }
  return { instanceId: connection.instanceId, cut: boundary.cut };
}

export async function stageLive(
  source: Db, blobs: CloudBlobs, connection: CloudConnection, consent: Consent,
) {
  const head = journalHead(source);
  // Same device+source resolution as the sync loop: a re-approval mints a new
  // instanceId, and the live cursor belongs to the device, not the instance.
  const streamId = blobs.liveStreamFor(connection.deviceId, head.sourceDomain)
    ?? liveStream(connection.instanceId, head.sourceDomain);
  const cursor = blobs.cursor(streamId);
  if (cursor === null) throw new CloudSyncError("baseline_required");
  if (head.cut < cursor.ack_cut) throw new CloudSyncError("source_history_rewound");
  if (head.cut === cursor.ack_cut) return null;
  const selection = liveSelection(consent);
  const scope = cloudScope(connection, consent, selection === "full-history");
  const boundary = consentBoundary(source, connection, consent, head);
  const stage = (cut: number, rows: ContentRow[], excluded: number) => stageCdcJob(blobs, {
    streamId, deviceId: connection.deviceId, sourceDomain: head.sourceDomain,
    generation: connection.generation, consent, scope, boundary, after: cursor.ack_cut,
    selection, cut, rows, excluded,
  });
  if (selection === "full-history") {
    // A long backlog goes out in several batches, each ending on a journal revision.
    const rows: ContentRow[] = [];
    let after = cursor.ack_cut, excluded = 0, bytes = Buffer.byteLength('{"schemaVersion":2,"rows":[]}');
    for (;;) {
      const page = readJournal(source, { after, through: head.cut });
      if (page.length === 0) return stage(head.cut, rows, excluded);
      const covered = await coveredRows(consent, scope, page);
      const size = covered.rows.reduce((total, row) => total + Buffer.byteLength(JSON.stringify(row)) + 1, 0);
      if (after > cursor.ack_cut && (rows.length + covered.rows.length > MAX_SNAPSHOT_ROWS ||
          bytes + size > MAX_CONTENT_BYTES)) return stage(after, rows, excluded);
      rows.push(...covered.rows);
      bytes += size;
      excluded += covered.excluded;
      after = page[page.length - 1]!.revision;
    }
  }
  const after = cursor.ack_cut;
  const page = readDirectActivity(source, `cloud.consent:${connection.instanceId}:${scope.consentVersion}`, after, head.cut,
    { domain: head.sourceDomain, grantCut: boundary.cut });
  const rows: ContentRow[] = [];
  let excluded = 0, cut = after, bytes = Buffer.byteLength('{"schemaVersion":2,"rows":[]}');
  let processed = 0;
  const sessionRefFor = (id: string) => activitySessionRef(source, connection.deviceId, head.sourceDomain, id);
  for (const { priorGrant, ...event } of page) {
    const { rows: documents, excluded: omitted } = priorGrant ? {
      // A deletion carries no before-image or newly consented fields.
      rows: [{ table: event.table, operation: "delete", key: sha256(`events\0${event.key}`),
        revision: event.revision, sourceOrder: null, values: null }] satisfies ContentRow[], excluded: 0,
    } : await coveredRows(consent, scope, [event], sessionRefFor);
    const size = documents.reduce((total, row) => total + Buffer.byteLength(JSON.stringify(row)) + 1, 0);
    if (bytes + size > MAX_CONTENT_BYTES && processed > 0) break;
    rows.push(...documents);
    bytes += size;
    excluded += omitted;
    cut = event.revision;
    processed++;
  }
  if (processed === page.length && page.length < 100) cut = head.cut;
  return stage(cut, rows, excluded);
}
