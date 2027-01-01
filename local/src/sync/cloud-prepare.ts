import { randomUUID } from "node:crypto";
import {
  closeSync, existsSync, fsyncSync, mkdirSync, openSync, renameSync, unlinkSync, writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { z } from "zod";
import { openDb } from "../store/db.js";
import { CloudSyncError } from "./cloud-blobs.js";
import {
  atomicCloudJson, cloudHome, readConnection,
} from "./cloud-connection.js";
import type { CloudConnection } from "./cloud-connection.js";
import type { Consent } from "./cloud-wire.js";
import { journalHead } from "./journal.js";

export const preparedSchema = z.strictObject({
  version: z.literal(1), snapshotId: z.string().uuid(), instanceId: z.string().uuid(),
  deviceId: z.string().min(1), generation: z.number().int().positive(),
  sourceDomain: z.string().min(1), cut: z.number().int().nonnegative(),
  capturedAtMs: z.number().int(), expiresAtMs: z.number().int(),
});
export type PreparedSnapshot = z.infer<typeof preparedSchema>;

export function preparedPath(home: string, snapshotId: string): string {
  return join(cloudHome(home), "prepared", `${z.string().uuid().parse(snapshotId)}.sqlite`);
}

export const heldBackSchema = z.strictObject({
  count: z.number().int().positive(), fromMs: z.number(), toMs: z.number(),
});
export type HeldBack = z.infer<typeof heldBackSchema>;
/** Records the current consent does not cover and that never reached the server. */
export function heldBack(db: Database | ReturnType<typeof openDb>): HeldBack | null {
  const row = db.prepare<{ value: string }, []>("SELECT value FROM meta WHERE key='cloud.heldBack'").get();
  return row === null || row === undefined ? null : heldBackSchema.parse(JSON.parse(row.value));
}

/**
 * The daemon keeps tagging records with the previous grant until it learns of a new
 * one. Records made since the new grant belong to it; earlier ones are counted so
 * the user is told. Returns the new boundary cut.
 */
function carryUnsent(
  db: ReturnType<typeof openDb>, instanceId: string, grantKey: string,
  carry: { fromMs: number; uploadedThrough: number },
): number | null {
  const rows = db.prepare<{ seq: number; ts: number }, [string, string, number]>(`
    SELECT d.journal_seq AS seq, json_extract(j.row_json,'$.ts') AS ts
    FROM direct_activity d JOIN sync_journal j ON j.seq=d.journal_seq
    WHERE d.grant_key LIKE ? AND d.grant_key<>? AND d.journal_seq>? ORDER BY d.journal_seq`)
    .all(`cloud.consent:${instanceId}:%`, grantKey, carry.uploadedThrough);
  const move = db.prepare("UPDATE direct_activity SET grant_key=? WHERE journal_seq=?");
  let first: number | null = null;
  const missed: number[] = [];
  for (const row of rows) {
    if (row.ts >= carry.fromMs) {
      move.run(grantKey, row.seq);
      first ??= row.seq;
    } else {
      move.run(`held:${grantKey}`, row.seq);
      missed.push(row.ts);
    }
  }
  holdBack(db, missed);
  return first === null ? null : first - 1;
}

/**
 * An install from before direct recording (0.4.0) marked nothing, so what it had not
 * uploaded when its login died is picked here by the rule that marks records today.
 * Other records are counted so the user is told. Returns the new boundary cut.
 */
function carryUnmarked(
  db: ReturnType<typeof openDb>, grantKey: string, carry: { fromMs: number; uploadedThrough: number },
): number {
  const rows = db.prepare<{ seq: number; id: string; ts: number; direct: number }, [number]>(`
    SELECT first.seq AS seq, e.id AS id, e.ts AS ts,
      (e.source='mcp' AND e.kind IN ('search','load','read_file')) AS direct
    FROM (SELECT entity_key, min(seq) AS seq FROM sync_journal
      WHERE table_name='events' AND operation='upsert' GROUP BY entity_key HAVING min(seq)>?) first
    JOIN events e ON e.id=json_extract(first.entity_key,'$[0]') ORDER BY first.seq`).all(carry.uploadedThrough);
  const mark = db.prepare("INSERT OR IGNORE INTO direct_activity(event_id,journal_seq,grant_key) VALUES(?,?,?)");
  const missed: number[] = [];
  for (const row of rows) {
    if (row.direct === 1 && row.ts >= carry.fromMs) mark.run(row.id, row.seq, grantKey);
    else missed.push(row.ts);
  }
  holdBack(db, missed);
  return carry.uploadedThrough;
}

function holdBack(db: ReturnType<typeof openDb>, times: readonly number[]): void {
  if (times.length === 0) return;
  let held = heldBack(db);
  for (const ts of times) {
    held = { count: (held?.count ?? 0) + 1,
      fromMs: Math.min(held?.fromMs ?? ts, ts), toMs: Math.max(held?.toMs ?? ts, ts) };
  }
  db.prepare(`INSERT INTO meta(key,value) VALUES('cloud.heldBack',?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run(JSON.stringify(held));
}

const gapSchema = z.strictObject({ fromMs: z.number(), toMs: z.number() }).nullable();
export type UpgradeGap = z.infer<typeof gapSchema>;

/**
 * An install that already moved to direct recording kept no trace of how far the older
 * version had uploaded, so records from before that move may be missing and cannot be
 * counted. Looked up once, before this version writes its first boundary.
 */
export function upgradeGap(path: string, grantedAtMs: number): UpgradeGap {
  const db = openDb(path);
  try {
    const saved = db.prepare<{ value: string }, []>("SELECT value FROM meta WHERE key='cloud.upgradeGap'").get();
    if (saved !== null && saved !== undefined) return gapSchema.parse(JSON.parse(saved.value));
    const first = db.prepare<{ cut: number; fromMs: number | null }, []>(`
      SELECT json_extract(value,'$.cut') AS cut, json_extract(value,'$.counting.fromMs') AS fromMs
      FROM meta WHERE key LIKE 'cloud.consent:%' ORDER BY cut LIMIT 1`).get();
    let gap: UpgradeGap = null;
    if (first !== null && first !== undefined) {
      const found = db.prepare<{ fromMs: number | null; toMs: number | null }, [number, number]>(`
        SELECT min(e.ts) AS fromMs, max(e.ts) AS toMs
        FROM (SELECT entity_key FROM sync_journal WHERE table_name='events' AND operation='upsert'
          GROUP BY entity_key HAVING min(seq)<=?) first
        JOIN events e ON e.id=json_extract(first.entity_key,'$[0]')
        WHERE e.ts>=? AND NOT EXISTS (SELECT 1 FROM direct_activity d WHERE d.event_id=e.id)`)
        .get(first.cut, first.fromMs ?? grantedAtMs);
      if (found?.fromMs != null && found.toMs != null) gap = { fromMs: found.fromMs, toMs: found.toMs };
    }
    saveUpgradeGap(db, gap);
    return gap;
  } finally {
    db.close();
  }
}

export function saveUpgradeGap(db: ReturnType<typeof openDb>, gap: UpgradeGap): void {
  db.prepare(`INSERT INTO meta(key,value) VALUES('cloud.upgradeGap',?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run(JSON.stringify(gap));
}

/** A new device binding forks future recording, not the original row vectors. */
export function bindSource(path: string, connection: CloudConnection, consentVersion?: number, counting?: { kinds: NonNullable<Extract<Consent, { mode: "managed-content" }>["countingKinds"]>; fromMs: number }, carry?: { fromMs: number; uploadedThrough: number; everything: boolean }): void {
  const db = openDb(path);
  try {
    const readMarker = (key: string): unknown =>
      db.prepare<{ value: unknown }, [string]>("SELECT value FROM meta WHERE key=?").get(key)?.["value"];
    const instance = readMarker("cloud.binding");
    const bound = readMarker("cloud.device");
    const deviceKey = `${connection.deviceId}:${connection.generation}`;
    // Reconnects and scope upgrades of the SAME device mint a new instanceId but
    // must keep the source: fork only on a real device-identity change (or the
    // first bind, the historical behavior). A legacy install with cloud.binding
    // but no cloud.device marker adopts the current device without forking.
    const fork = bound === undefined ? instance === undefined : bound !== deviceKey;
    const boundaryKey = `cloud.consent:${connection.instanceId}:${consentVersion}`;
    const needsBoundary = consentVersion !== undefined && readMarker(boundaryKey) === undefined;
    const grantKey = consentVersion === undefined ? undefined : boundaryKey;
    if (!fork && instance === connection.instanceId && bound === deviceKey && !needsBoundary &&
        (grantKey === undefined || readMarker("cloud.directGrant") === grantKey)) return;
    if (fork && db.prepare("SELECT 1 FROM sync_outbox LIMIT 1").get() !== null) {
      throw new CloudSyncError("pending_identity_change");
    }
    db.exec("BEGIN IMMEDIATE");
    try {
      if (fork) {
        // Fork identity without moving the durable clock backwards. Existing row
        // vectors retain their original domains; future marks use this new domain.
        // The clock domain and the sync source domain stay the same value, as the
        // initial schema migration set them.
        const domain = randomUUID();
        db.prepare("UPDATE recording_clock SET domain=? WHERE singleton=1").run(domain);
        db.prepare("UPDATE sync_identity SET source_domain=? WHERE singleton=1").run(domain);
      }
      db.prepare(`INSERT INTO meta(key,value) VALUES('cloud.binding',?)
        ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run(connection.instanceId);
      db.prepare(`INSERT INTO meta(key,value) VALUES('cloud.device',?)
        ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run(deviceKey);
      if (needsBoundary) {
        // Record the committed boundary while holding the source write lock.
        // Only an install from before consent boundaries has none at all.
        const unmarked = db.prepare("SELECT 1 FROM meta WHERE key LIKE 'cloud.consent:%'").get() === null;
        const carried = carry === undefined ? null : !unmarked ?
          carryUnsent(db, connection.instanceId, boundaryKey, carry) :
          carry.everything ? null : carryUnmarked(db, boundaryKey, carry);
        db.prepare(`INSERT OR IGNORE INTO meta(key,value) SELECT ?, json_object(
          'sourceDomain', source_domain, 'cut', COALESCE(?, (SELECT MAX(seq) FROM sync_journal),0),
          'counting', json(?))
          FROM sync_identity`).run(boundaryKey, carried, JSON.stringify(counting ?? null));
      }
      if (grantKey !== undefined) {
        db.prepare(`INSERT INTO meta(key,value) VALUES('cloud.directGrant',?)
          ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run(grantKey);
      } else if (instance !== connection.instanceId || fork) {
        db.exec("DELETE FROM meta WHERE key='cloud.directGrant'");
      }
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  } finally {
    db.close();
  }
}

/**
 * A LOCAL SQLite backup, not a cloud payload or outbox. Prepare exposes only its
 * cut/lineage/id so a later browser backfill grant can bind exactly this snapshot.
 * No request serialization, token transmission or raw upload happens here.
 */
function backup(source: Database, target: string): void {
  source.exec("PRAGMA busy_timeout = 5000");
  // Serialize one committed WAL snapshot without VACUUM renumbering implicit rowids.
  writeFileSync(target, source.serialize(), { flag: "wx", mode: 0o600 });
  // Only the copy changes journal mode, so it can be opened read-only without WAL files.
  using copy = new Database(target, { create: false });
  copy.exec("PRAGMA journal_mode = DELETE");
}

export async function prepareCloudSnapshot(home: string, sourcePath: string): Promise<PreparedSnapshot> {
  const connection = readConnection(home);
  if (connection === null) throw new CloudSyncError("not_connected");
  bindSource(sourcePath, connection);
  const snapshotId = randomUUID(), target = preparedPath(home, snapshotId);
  mkdirSync(join(cloudHome(home), "prepared"), { recursive: true, mode: 0o700 });
  const temporary = `${target}.tmp`;
  const source = new Database(sourcePath, { readonly: true });
  try {
    backup(source, temporary);
  } catch (error) {
    if (existsSync(temporary)) unlinkSync(temporary);
    throw error;
  } finally {
    source.close();
  }
  renameSync(temporary, target);
  for (const path of [target, join(cloudHome(home), "prepared")]) {
    const fd = openSync(path, "r");
    try { fsyncSync(fd); } finally { closeSync(fd); }
  }
  const frozen = new Database(target, { readonly: true });
  let head: ReturnType<typeof journalHead>;
  try {
    head = journalHead(frozen);
  } finally {
    frozen.close();
  }
  const now = Date.now();
  const prepared = preparedSchema.parse({
    version: 1, snapshotId, instanceId: connection.instanceId,
    deviceId: connection.deviceId, generation: connection.generation,
    sourceDomain: head.sourceDomain, cut: head.cut, capturedAtMs: now,
    expiresAtMs: now + 86_400_000,
  });
  atomicCloudJson(home, "prepared.json", prepared);
  return prepared;
}
