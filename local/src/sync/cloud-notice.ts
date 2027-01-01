import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { z } from "zod";
import { atomicCloudJson, cloudHome, readConnection, type CloudConnection } from "./cloud-connection.js";
import { CloudHttp, CloudRequestError } from "./cloud-http.js";
import type { CloudNotice } from "./cloud-notice-types.js";

/** What this device knows about its own uploads. It survives a reconnect of the same device. */
const uploadSchema = z.strictObject({
  deviceId: z.string(), enabled: z.boolean(), lastUploadAtMs: z.number().int().nullable(),
  revocationCheckedAtMs: z.number().int().optional(),
});
function readUpload(home: string, deviceId: string): z.infer<typeof uploadSchema> | null {
  const path = join(cloudHome(home), "upload.json");
  if (!existsSync(path)) return null;
  const saved = uploadSchema.parse(JSON.parse(readFileSync(path, "utf8")));
  return saved.deviceId === deviceId ? saved : null;
}
export function lastUploadKnown(home: string, deviceId: string): boolean {
  return (readUpload(home, deviceId)?.lastUploadAtMs ?? null) !== null;
}
export function recordUpload(home: string, deviceId: string, enabled: boolean, acceptedAtMs?: number): void {
  const saved = readUpload(home, deviceId);
  if (acceptedAtMs === undefined && saved?.enabled === enabled) return;
  atomicCloudJson(home, "upload.json", {
    deviceId, enabled, lastUploadAtMs: acceptedAtMs ?? saved?.lastUploadAtMs ?? null,
  });
}

const REVOCATION_CHECK_MS = 10 * 60_000;

/** A device revoked on the web is not told to reconnect: no approval could bring it back. */
export async function noteRevocation(home: string, connection: CloudConnection, fetcher?: typeof fetch): Promise<void> {
  const saved = readUpload(home, connection.deviceId);
  if (!(saved?.enabled ?? spoolHasAcknowledged(home))) return;
  if (Date.now() - (saved?.revocationCheckedAtMs ?? 0) < REVOCATION_CHECK_MS) return;
  const next = { deviceId: connection.deviceId, enabled: true, lastUploadAtMs: saved?.lastUploadAtMs ?? null,
    revocationCheckedAtMs: Date.now() };
  try {
    const answer = z.object({ revoked: z.boolean() }).parse(await new CloudHttp(connection.origin, null, fetcher)
      .request("/v1/devices/pending/revoked", { body: JSON.stringify({ deviceId: connection.deviceId }) }));
    atomicCloudJson(home, "upload.json", { ...next, enabled: !answer.revoked });
  } catch (error) {
    // Offline or an older server: ask again later; until then the notice stays.
    if (!(error instanceof CloudRequestError)) throw error;
  }
}

const statusSchema = z.object({
  instanceId: z.string(), phase: z.string(),
  heldBack: z.object({ count: z.number() }).optional(),
  upgradeGap: z.boolean().optional(),
});

/** An install from before upload.json existed: has its spool ever had a batch accepted? */
function spoolHasAcknowledged(home: string): boolean {
  const path = join(cloudHome(home), "spool.sqlite");
  if (!existsSync(path)) return false;
  const db = new Database(path, { readonly: true });
  try {
    return db.prepare("SELECT 1 FROM sync_streams WHERE ack_sequence>0").get() !== null;
  } finally {
    db.close();
  }
}

/** The one thing the local screens and `sync status` tell the user about uploading; null when all is well. */
export function cloudNotice(home: string, now = Date.now()): CloudNotice | null {
  const connection = readConnection(home);
  if (connection === null) return null;
  const path = join(cloudHome(home), "status.json");
  const read = existsSync(path) ? statusSchema.parse(JSON.parse(readFileSync(path, "utf8"))) : null;
  const status = read?.instanceId === connection.instanceId ? read : null;
  const expired = connection.expiresAt <= Math.floor(now / 1000);
  if (expired || status?.phase === "auth-required") {
    const saved = readUpload(home, connection.deviceId);
    const uploadedBefore = saved === null && spoolHasAcknowledged(home);
    if (!(saved?.enabled ?? uploadedBefore)) return null;
    return {
      kind: "stopped", reason: expired ? "expired" : "rejected",
      lastUploadAtMs: saved?.lastUploadAtMs ?? null,
      // Uploaded before this version wrote times down: unknown, never "none".
      lastUploadUnknown: (saved?.lastUploadAtMs ?? null) === null && spoolHasAcknowledged(home),
    };
  }
  if (status === null || status.heldBack === undefined && status.upgradeGap !== true) return null;
  const url = new URL("/dashboard/?view=settings#dashboard-management", connection.origin);
  return { kind: "held-back", count: status.upgradeGap === true ? null : status.heldBack!.count, url: url.href };
}
