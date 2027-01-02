// SPDX-License-Identifier: AGPL-3.0-only
// 스킬 화면용으로 접어 둔 행을 암호화해 저장하고 읽는다. 저장한 자료는 언제나 어느 배치까지의 완전한 계산 입력이며,
// 보고서는 그 뒤 배치만 원본에서 읽어 더한다. 자료가 없거나 맞지 않으면 null을 돌려주고 보고서가 원본을 모두 읽는다.
import { z } from "zod";
import { contentKinds } from "../../../shared/activity-schema.ts";
import { reportScopeOf } from "../../../shared/activity-query.ts";
import type { ReportRequest, SourceRevision } from "../../../shared/activity-query.ts";
import type { MigrationBegin } from "../../../shared/activity-sync.ts";
import { contentScope, requireContentConsent } from "./content-consent.ts";
import { contentDigest } from "./content-db.ts";
import { ContentStorageError, readContentKey, writeContentKey } from "./content-keys.ts";
import { deviceGrants } from "./content-retention.ts";
import { decryptContent, encryptContent, ManagedCryptoError } from "./crypto.ts";
import type { ManagedKey } from "./crypto.ts";
import { authorizeMigration } from "./migration-store.ts";
import { PARALLEL, readBatches } from "./report-batches.ts";
import {
  batchSegments, coverageOf, holdsRows, keptBatches, READ_WINDOW_MS, requireEveryKind, requireManaged, snapshotPart,
  sourceSnapshot, spend,
} from "./report-source.ts";
import type { KeptBatch, LostBatch, SourceKey } from "./report-source.ts";
import { ReportError } from "./report-types.ts";
import type { CallBudget, ReportEnv } from "./report-types.ts";
import { SCREEN_ROWS_VERSION, ScreenRows } from "./skill-screen-rows.ts";
import type { PackedRow } from "./skill-screen-rows.ts";
import { snapshotMembers } from "./snapshot-group.ts";
import type { IngestPrincipal } from "./types.ts";

export const SOURCE = "account_id=?1 AND generation=?2 AND device_id=?3 AND source_domain=?4";
/** Batches whose ages are kept as one oldest upload time; retention asks the ledger about one block only. */
const BLOCK_BATCHES = 256;
/** Text of one stored object before compression. */
const PART_CHARS = 4 * 1024 * 1024;
const encoder = new TextEncoder();
type Grants = Awaited<ReturnType<typeof deviceGrants>>;

/** Oldest upload time for each consent version. */
type Ages = Record<string, number>;
type Block = { readonly from: number; readonly through: number; readonly oldest: Ages };
export type ScreenHeader = {
  version: string; snapshotId: string;
  /** The rows hold every kept change through this batch and journal position. */
  sequence: number; cut: number;
  /** The last batch left out for its age. Nothing before it, the snapshot included, is in the rows. */
  lost: { readonly sequence: number; readonly consentVersion: number; readonly createdAt: number | null; readonly purged: boolean } | null;
  /** The parts of the first snapshot in the rows, or that it was left out for its age. */
  snapshot: { total: number; parts: { readonly consentVersion: number; readonly oldest: number }[]; expired: boolean; purged: boolean };
  blocks: Block[];
};
export type ScreenState = { readonly header: ScreenHeader; readonly rows: ScreenRows };

const rowSchema = z.object({
  state_id: z.string().nullable(), version: z.string().nullable(), snapshot_id: z.string().nullable(), ready: z.number().int(),
  parts: z.number().int(), sequence: z.number().int(), dropped_through: z.number().int(), snapshots: z.number().int(),
  purged_through: z.number().int(), snapshot_purges: z.number().int(), snapshot_purges_seen: z.number().int(), due: z.number().int(),
  failures: z.number().int(),
});
export type ScreenStateRow = z.infer<typeof rowSchema>;
export const sourceKey = (principal: IngestPrincipal, sourceDomain: string): SourceKey =>
  [principal.accountId, principal.generation, principal.deviceId, sourceDomain];

export async function findScreenState(db: D1Database, key: SourceKey): Promise<ScreenStateRow | null> {
  const row = await db.prepare(`SELECT * FROM skill_screen_states WHERE ${SOURCE}`).bind(...key).first();
  return row === null ? null : rowSchema.parse(row);
}

/** Failures of the stored copy itself. Its source is still there, so the copy is left aside and made again. */
const unusable = (error: unknown) => error instanceof ManagedCryptoError || error instanceof SyntaxError ||
  error instanceof ContentStorageError || (error instanceof ReportError && (error.code === "report_integrity" || error.code === "report_pressure"));

async function squeeze(bytes: Uint8Array, stream: CompressionStream | DecompressionStream): Promise<Uint8Array<ArrayBuffer>> {
  return new Uint8Array(await new Response(new Blob([bytes as Uint8Array<ArrayBuffer>]).stream().pipeThrough(stream)).arrayBuffer());
}
async function inParallel<T, R>(items: readonly T[], run: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results: R[] = [];
  for (let at = 0; at < items.length; at += PARALLEL) {
    results.push(...await Promise.all(items.slice(at, at + PARALLEL).map((item, index) => run(item, at + index))));
  }
  return results;
}
const context = (principal: IngestPrincipal, objectKey: string, part: number) =>
  ({ accountId: principal.accountId, generation: principal.generation, objectKey, revision: part, schemaVersion: 1 });

/** Null when the stored copy cannot be used. Any other failure is worth another attempt and is thrown. */
export async function readScreenState(
  env: ReportEnv, principal: IngestPrincipal, key: SourceKey, row: ScreenStateRow, history: boolean,
): Promise<ScreenState | null> {
  try {
    const objects = z.array(z.object({ object_key: z.string(), key_version: z.number().int() })).parse((await env.ACTIVITY.prepare(
      `SELECT object_key,key_version FROM skill_screen_objects WHERE ${SOURCE} AND state_id=?5 ORDER BY part`)
      .bind(...key, row.state_id).all()).results);
    if (objects.length !== row.parts || objects.length === 0) return null;
    const keys = new Map<number, Promise<ManagedKey>>();
    const texts = await inParallel(objects, async (object, part) => {
      const stored = await env.ACTIVITY_RAW.get(object.object_key);
      if (stored === null) throw new ReportError("report_integrity");
      let managed = keys.get(object.key_version);
      if (managed === undefined) {
        keys.set(object.key_version, managed = readContentKey(env.ACTIVITY, principal, env.CONTENT_KEYRING, object.key_version));
      }
      const bytes = await decryptContent(await managed, context(principal, object.object_key, part), await stored.json());
      return new TextDecoder("utf-8", { fatal: true }).decode(await squeeze(bytes, new DecompressionStream("gzip")));
    });
    const header = JSON.parse(texts[0]!) as ScreenHeader, rows = new ScreenRows(history);
    if (header.version !== SCREEN_ROWS_VERSION || header.sequence !== row.sequence) return null;
    for (const [part, text] of texts.entries()) if (part > 0) rows.unpack(JSON.parse(text) as PackedRow[]);
    return { header, rows };
  } catch (error) {
    if (unusable(error)) return null;
    throw error;
  }
}

/** The header, then the rows in pieces. */
function* documents({ header, rows }: ScreenState): Generator<string> {
  yield JSON.stringify(header);
  let piece: string[] = [], size = 0;
  for (const row of rows.pack()) {
    const text = JSON.stringify(row);
    piece.push(text);
    size += text.length + 1;
    if (size < PART_CHARS) continue;
    yield `[${piece.join(",")}]`;
    piece = [];
    size = 0;
  }
  if (piece.length > 0) yield `[${piece.join(",")}]`;
}

/**
 * Store a new copy beside the old one and switch to it in one statement. Every object has its ledger row before its PUT, so
 * account deletion and the sweep find it whatever happens. False when another run switched first, or when a record of
 * the source was purged meanwhile: then this copy may still hold it and is discarded.
 */
export async function saveScreenState(
  env: ReportEnv, principal: IngestPrincipal, key: SourceKey, before: ScreenStateRow, state: ScreenState,
  values: { readonly ready: boolean; readonly due: boolean; readonly snapshots: number; readonly expiresAt: number },
): Promise<boolean> {
  const stateId = crypto.randomUUID(), managed = await writeContentKey(env.ACTIVITY, principal, env.CONTENT_KEYRING);
  const namespace = await contentDigest(encoder.encode(JSON.stringify([principal.deviceId, key[3]])));
  const prefix = `activity/${encodeURIComponent(principal.accountId)}/${principal.generation}/skill-screen/${namespace}/${stateId}`;
  let parts = 0;
  const { header } = state;
  for (const text of documents(state)) {
    const part = parts++, objectKey = `${prefix}/${part}`;
    await env.ACTIVITY.prepare(`INSERT INTO skill_screen_objects
      (account_id,generation,device_id,source_domain,state_id,part,object_key,key_version,created_at) VALUES(?,?,?,?,?,?,?,?,?)`)
      .bind(...key, stateId, part, objectKey, managed.version, Date.now()).run();
    const bytes = await squeeze(encoder.encode(text), new CompressionStream("gzip"));
    await env.ACTIVITY_RAW.put(objectKey, JSON.stringify(await encryptContent(managed.key, context(principal, objectKey, part), bytes)),
      { httpMetadata: { contentType: "application/json" } });
  }
  const droppedThrough = header.lost?.sequence ?? (header.snapshot.expired ? 0 : -1);
  const [switched] = await env.ACTIVITY.batch([
    env.ACTIVITY.prepare(`UPDATE skill_screen_states SET state_id=?5,version=?6,snapshot_id=?7,ready=?8,parts=?9,sequence=?10,
        dropped_through=?11,snapshots=?12,expires_at=?13,snapshot_purges_seen=snapshot_purges,due=?14,retry_at=0,failures=0
      WHERE ${SOURCE} AND state_id IS ?15 AND purged_through=?16 AND snapshot_purges=?17`)
      .bind(...key, stateId, header.version, header.snapshotId, values.ready ? 1 : 0, parts, header.sequence, droppedThrough,
        values.snapshots, values.expiresAt, values.due ? 1 : 0, before.state_id, before.purged_through, before.snapshot_purges),
    // Whichever copy is not the current one now is garbage. A report may still be reading the old one.
    env.ACTIVITY.prepare(`UPDATE skill_screen_objects SET retired_at=?5 WHERE ${SOURCE} AND retired_at IS NULL AND state_id IN (?6,?7)
      AND state_id IS NOT (SELECT s.state_id FROM skill_screen_states s WHERE s.account_id=?1 AND s.generation=?2
        AND s.device_id=?3 AND s.source_domain=?4)`).bind(...key, Date.now(), stateId, before.state_id),
  ]);
  return switched?.meta.changes === 1;
}

export function emptyState(
  begin: MigrationBegin, history: boolean, at: { readonly sequence: number; readonly cut: number }, lost: LostBatch | null,
  snapshot: ScreenHeader["snapshot"],
): ScreenState {
  return { rows: new ScreenRows(history), header: {
    version: SCREEN_ROWS_VERSION, snapshotId: begin.snapshotId, sequence: at.sequence, cut: at.cut,
    lost: lost === null ? null : lostOf(lost), snapshot, blocks: [],
  } };
}
const lostOf = ({ sequence, consentVersion, createdAt, purged }: LostBatch) => ({ sequence, consentVersion, createdAt, purged });

/** Remember the ages of batches that were added, oldest first. */
export function addBlocks(header: ScreenHeader, batches: readonly KeptBatch[]): void {
  for (const batch of batches) {
    const last = header.blocks.at(-1), version = String(batch.consentVersion);
    if (last === undefined || last.through - last.from + 1 >= BLOCK_BATCHES) {
      header.blocks.push({ from: batch.sequence, through: batch.sequence, oldest: { [version]: batch.createdAt } });
    } else {
      header.blocks[header.blocks.length - 1] = { from: last.from, through: batch.sequence,
        oldest: { ...last.oldest, [version]: Math.min(last.oldest[version] ?? Infinity, batch.createdAt) } };
    }
  }
}

/**
 * Apply retention to a stored copy as a full read would: leave out everything up to the last expired batch, or an expired
 * snapshot. Only the block that holds that batch is looked up. Null when the copy left out something that is kept again.
 */
export async function retainScreenState(
  env: ReportEnv, principal: IngestPrincipal, key: SourceKey, state: ScreenState, members: readonly MigrationBegin[],
  row: Pick<ScreenStateRow, "purged_through" | "snapshot_purges" | "snapshot_purges_seen">, grants: Grants, horizon: number,
): Promise<{ readonly expired: boolean; readonly expiresAt: number; readonly changed: boolean } | null> {
  const { header, rows } = state;
  let expiresAt = 8_640_000_000_000_000;
  if (header.lost !== null && !header.lost.purged && grants.expiry(header.lost.consentVersion, header.lost.createdAt) > horizon) return null;
  for (let at = header.blocks.length - 1; at >= 0; at--) {
    const block = header.blocks[at]!;
    let expired = block.from <= row.purged_through && row.purged_through <= block.through, earliest = Infinity;
    for (const [version, oldest] of Object.entries(block.oldest)) {
      const expires = grants.expiry(Number(version), oldest);
      requireManaged(grants, Number(version), expires);
      expired ||= expires <= horizon;
      earliest = Math.min(earliest, expires);
    }
    if (!expired) {
      for (const version of Object.keys(block.oldest)) requireEveryKind(grants, Number(version));
      expiresAt = Math.min(expiresAt, earliest);
      continue;
    }
    const { kept, lost, expiresAt: keptUntil } = await keptBatches(env, key, { after: block.from - 1, through: block.through }, grants, horizon);
    expiresAt = Math.min(expiresAt, keptUntil);
    if (lost === null) continue;
    rows.dropThrough(lost.sequence);
    const later = header.blocks.slice(at + 1);
    header.blocks = [];
    addBlocks(header, [...kept].reverse());
    header.blocks.push(...later);
    header.lost = lostOf(lost);
    return { expired: true, expiresAt, changed: true };
  }
  if (header.lost !== null) return { expired: true, expiresAt, changed: false };
  const { snapshot } = header;
  const old = snapshot.parts.some(part => grants.expiry(part.consentVersion, part.oldest) <= horizon);
  if (snapshot.expired) return !snapshot.purged && !old ? null : { expired: holdsRows(members), expiresAt, changed: false };
  let expired = old, purged = false;
  if (row.snapshot_purges !== row.snapshot_purges_seen) {
    for (const member of members) {
      const part = await snapshotPart(env, principal, member, grants, horizon);
      expired ||= part.expired;
      purged ||= part.purged;
    }
  }
  if (!expired) {
    for (const [index, part] of snapshot.parts.entries()) {
      const expires = grants.expiry(part.consentVersion, part.oldest);
      requireManaged(grants, part.consentVersion, expires);
      if (holdsRows(members.slice(index, index + 1))) requireEveryKind(grants, part.consentVersion);
      expiresAt = Math.min(expiresAt, expires);
    }
    return { expired: false, expiresAt, changed: false };
  }
  rows.dropThrough(0);
  snapshot.expired = true;
  snapshot.purged = purged;
  return { expired: holdsRows(members), expiresAt, changed: true };
}

/**
 * The rows of a skill screen from the stored copy and the batches after it: the same answer as `loadFactRows` gives for
 * this query, without reading the source again. Null when there is no copy for exactly this source and revision.
 */
export async function loadScreenRows(
  env: ReportEnv, principal: IngestPrincipal, request: ReportRequest, revision: SourceRevision, asOf: number,
  budget: CallBudget, progress: () => Promise<void>,
) {
  const key = sourceKey(principal, request.sourceDomain), horizon = asOf + READ_WINDOW_MS, scope = reportScopeOf(request);
  const [row, begin] = await Promise.all([findScreenState(env.ACTIVITY, key),
    sourceSnapshot(env, key, request, revision.journalThrough)]);
  if (row === null || begin === null || row.state_id === null || row.ready !== 1 || row.version !== SCREEN_ROWS_VERSION ||
      row.snapshot_id !== begin.snapshotId || row.sequence > revision.sequence) return null;
  const consent = await requireContentConsent(env.ACCOUNTS, principal, contentScope(scope, contentKinds));
  spend(budget, row.parts);
  const state = await readScreenState(env, principal, key, row, begin.backfill !== null);
  if (state === null) {
    await env.ACTIVITY.prepare(`UPDATE skill_screen_states SET due=1 WHERE ${SOURCE} AND state_id=?5`).bind(...key, row.state_id).run();
    return null;
  }
  await progress();
  const { header, rows } = state;
  const [members, grants] = await Promise.all([snapshotMembers(env.ACTIVITY, key, begin), deviceGrants(env, principal)]);
  const { kept, lost, expiresAt } = await keptBatches(env, key, { after: header.sequence, through: revision.sequence }, grants, horizon);
  // Everything in the copy is past retention: a full read starts after this batch and is as short.
  if (lost !== null) return null;
  const retained = await retainScreenState(env, principal, key, state, members, row, grants, horizon);
  if (retained === null) return null;
  // Rows of the snapshot need the grant they were read under, as when they are read again.
  if (header.lost === null) for (const member of members) await authorizeMigration(env, principal, member, true);
  let { sequence, cut } = header;
  const first = header.blocks[0];
  // Nothing was kept after what expired.
  if (retained.expired && first === undefined && sequence === revision.sequence) throw new ReportError("report_expired", 410);
  try {
    const range = { sequence, through: revision.sequence, journalThrough: first === undefined && header.lost === null ? null : cut };
    await readBatches(env, principal, scope, range, batch => {
      if (batch.sequence !== sequence + 1 || batch.journal.from > cut) throw new ReportError("source_gap");
      sequence = batch.sequence;
      if (batch.journal.through <= cut) return;
      for (const item of batch.rows) if (item.revision > cut) rows.apply(item, sequence);
      cut = batch.journal.through;
    }, progress, batchSegments(env, kept, range, budget));
  } catch (error) {
    if (error instanceof ReportError && error.code === "report_pressure") return null;
    throw error;
  }
  if (sequence !== revision.sequence || cut !== revision.journalThrough) throw new ReportError("source_gap");
  // A record of the copy was purged, or a grant changed, while the copy was read: start again from the new state.
  const [after, granted] = await Promise.all([findScreenState(env.ACTIVITY, key),
    requireContentConsent(env.ACCOUNTS, principal, contentScope(scope, contentKinds))]);
  if (after === null || after.purged_through !== row.purged_through || after.snapshot_purges !== row.snapshot_purges ||
      granted.version !== consent.version) throw new ReportError("report_busy", 503);
  return {
    rows: () => rows.rows(), expiresAt: Math.min(expiresAt, retained.expiresAt),
    expiredThroughMs: retained.expired ? asOf : null, history: begin.backfill !== null, coverage: coverageOf(begin),
  };
}
