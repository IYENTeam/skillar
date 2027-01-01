import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Database } from "bun:sqlite";
import { z } from "zod";
import { atomicCloudJson, cloudHome, readConnection } from "./cloud-connection.js";
import type { CloudNotice } from "./cloud-notice-types.js";

/** What this device knows about its own uploads. It survives a reconnect of the same device. */
const uploadSchema = z.strictObject({
  deviceId: z.string(), enabled: z.boolean(), lastUploadAtMs: z.number().int().nullable(),
});
function readUpload(home: string, deviceId: string): z.infer<typeof uploadSchema> | null {
  const path = join(cloudHome(home), "upload.json");
  if (!existsSync(path)) return null;
  const saved = uploadSchema.parse(JSON.parse(readFileSync(path, "utf8")));
  return saved.deviceId === deviceId ? saved : null;
}
export function recordUpload(home: string, deviceId: string, enabled: boolean, acceptedAtMs?: number): void {
  const saved = readUpload(home, deviceId);
  if (acceptedAtMs === undefined && saved?.enabled === enabled) return;
  atomicCloudJson(home, "upload.json", {
    deviceId, enabled, lastUploadAtMs: acceptedAtMs ?? saved?.lastUploadAtMs ?? null,
  });
}

const statusSchema = z.object({
  instanceId: z.string(), phase: z.string(),
  heldBack: z.object({ count: z.number() }).optional(),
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
      lastUploadAtMs: saved?.lastUploadAtMs ?? null, lastUploadUnknown: uploadedBefore,
    };
  }
  if (status?.heldBack === undefined) return null;
  const url = new URL("/dashboard/?view=settings#dashboard-management", connection.origin);
  return { kind: "held-back", count: status.heldBack.count, url: url.href };
}
