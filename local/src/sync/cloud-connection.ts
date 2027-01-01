import { randomUUID } from "node:crypto";
import {
  closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync,
  renameSync, unlinkSync, writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { dbPath } from "../config.js";
import { bindSource } from "./cloud-prepare.js";
import { z } from "zod";
import { CloudSyncError } from "./cloud-blobs.js";
import { CloudHttp, cloudOriginSchema } from "./cloud-http.js";
import { consentSchema } from "./cloud-wire.js";

export const deviceSelfSchema = z.strictObject({
  accountId: z.string().min(1), deviceId: z.string().min(1),
  generation: z.number().int().positive(), shardId: z.literal("activity-00"),
  scopes: z.array(z.enum(["activity:read", "activity:ingest", "skills:read", "skills:write"])).min(1),
  ingestEnabled: z.boolean(), version: z.number().int().nonnegative(),
  consent: consentSchema,
  lastUploadAtMs: z.number().int().nullable().optional(),
});
export const connectionSchema = z.strictObject({
  version: z.literal(1), instanceId: z.string().uuid(), origin: cloudOriginSchema,
  accountId: z.string().min(1), deviceId: z.string().min(1),
  generation: z.number().int().positive(), token: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  expiresAt: z.number().int().positive(),
  // Last scopes the server confirmed for this device; absent in files written
  // before scopes were persisted, where the caller probes or assumes instead.
  scopes: z.array(z.enum(["activity:read", "activity:ingest", "skills:read", "skills:write"]))
    .min(1).optional(),
});
export type CloudConnection = z.infer<typeof connectionSchema>;

export function cloudHome(home: string): string {
  return join(home, "cloud");
}
export function atomicCloudJson(home: string, name: string, value: unknown): void {
  if (!/^[a-z0-9-]+\.json$/.test(name)) throw new CloudSyncError("invalid_state_path");
  const directory = cloudHome(home);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const target = join(directory, name), temporary = `${target}.${randomUUID()}.tmp`;
  const fd = openSync(temporary, "wx", 0o600);
  try {
    writeFileSync(fd, JSON.stringify(value));
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(temporary, target);
  const parent = openSync(directory, "r");
  try { fsyncSync(parent); } finally { closeSync(parent); }
}
export function readConnection(home: string): CloudConnection | null {
  const path = join(cloudHome(home), "connection.json");
  if (!existsSync(path)) return null;
  const input: unknown = JSON.parse(readFileSync(path, "utf8"));
  return connectionSchema.parse(input);
}
export const RENEW_BEFORE_SECONDS = 7 * 24 * 60 * 60;
const RENEW_RETRY_MS = 10 * 60 * 1000;
export const renewalFailureSchema = z.strictObject({
  instanceId: z.string(), code: z.string(), failedAtMs: z.number().int(),
});
/** The last failed renewal of the current connection; null once one succeeds or the device reconnects. */
export function renewalFailure(home: string): z.infer<typeof renewalFailureSchema> | null {
  const path = join(cloudHome(home), "renewal.json");
  if (!existsSync(path)) return null;
  const saved = renewalFailureSchema.parse(JSON.parse(readFileSync(path, "utf8")));
  return saved.instanceId === readConnection(home)?.instanceId ? saved : null;
}
/** True from the reconnect of a dead login until the daemon has settled what was recorded meanwhile. */
export function isRevived(home: string, connection: CloudConnection): boolean {
  const path = join(cloudHome(home), "revived.json");
  return existsSync(path) && z.strictObject({ instanceId: z.string() })
    .parse(JSON.parse(readFileSync(path, "utf8"))).instanceId === connection.instanceId;
}
export function clearCloudJson(home: string, name: string): void {
  const path = join(cloudHome(home), name);
  if (existsSync(path)) unlinkSync(path);
}

/**
 * Extends the login during its last week. The server is the judge of whether it
 * is still live: a lost answer can leave the local expiry behind the real one.
 */
export async function renewCloudCredential(
  home: string, connection: CloudConnection, fetcher: typeof fetch = fetch, now = Date.now(),
): Promise<CloudConnection> {
  if (connection.expiresAt - Math.floor(now / 1000) > RENEW_BEFORE_SECONDS) return connection;
  const failed = renewalFailure(home);
  if (failed !== null && now - failed.failedAtMs < RENEW_RETRY_MS) return connection;
  try {
    const { expiresAt } = z.strictObject({ expiresAt: z.number().int().positive() })
      .parse(await new CloudHttp(connection.origin, connection.token, fetcher).request("/v1/devices/renew", { body: "{}" }));
    // A disconnect or reconnect during the request wins over this answer.
    if (readConnection(home)?.token !== connection.token) return connection;
    const renewed = { ...connection, expiresAt };
    atomicCloudJson(home, "connection.json", renewed);
    clearCloudJson(home, "renewal.json");
    return renewed;
  } catch (error) {
    if (!(error instanceof CloudSyncError || error instanceof z.ZodError)) throw error;
    atomicCloudJson(home, "renewal.json", {
      instanceId: connection.instanceId,
      code: error instanceof CloudSyncError ? error.code : "invalid_response", failedAtMs: now,
    });
    return connection;
  }
}

export function disconnectCloud(home: string): void {
  const path = join(cloudHome(home), "connection.json");
  if (existsSync(path)) unlinkSync(path);
  // Source journal, immutable pending requests, blobs and local backups survive.
}

/** Connection exchanges a browser-issued grant; it never grants upload consent. */
export async function connectCloud(
  home: string, input: { readonly origin: string; readonly grant: string; readonly replaceDeviceId?: string;
    /** The login being replaced was refused or had expired. */
    readonly revived?: boolean },
  fetcher: typeof fetch = fetch,
): Promise<Omit<CloudConnection, "token">> {
  const existing = readConnection(home);
  if (existing !== null &&
      (input.replaceDeviceId === undefined || existing.deviceId !== input.replaceDeviceId)) {
    throw new CloudSyncError("already_connected");
  }
  const exchange = new CloudHttp(input.origin, null, fetcher);
  const credential = z.strictObject({
    token: z.string().regex(/^[A-Za-z0-9_-]{43}$/), deviceId: z.string().min(1),
    expiresAt: z.number().int().positive(),
  }).parse(await exchange.request("/v1/devices/exchange", {
    body: JSON.stringify({ grant: z.string().min(32).max(128).parse(input.grant) }),
  }));
  const self = deviceSelfSchema.parse(await new CloudHttp(input.origin, credential.token, fetcher)
    .request("/v1/devices/self"));
  if (self.deviceId !== credential.deviceId) throw new CloudSyncError("device_identity_mismatch");
  // A scope upgrade must land on the device it was approved for, nothing else.
  if (input.replaceDeviceId !== undefined && credential.deviceId !== input.replaceDeviceId) {
    throw new CloudSyncError("device_identity_mismatch");
  }
  // Reconnecting the same device keeps its instanceId: activity recorded while the
  // login was dead is tagged with it, and a new one would leave that behind.
  const sameDevice = existing !== null && existing.deviceId === self.deviceId &&
    existing.accountId === self.accountId && existing.generation === self.generation &&
    existing.origin === input.origin;
  const connection = connectionSchema.parse({
    version: 1, instanceId: sameDevice ? existing.instanceId : randomUUID(), origin: input.origin, accountId: self.accountId,
    deviceId: self.deviceId, generation: self.generation,
    token: credential.token, expiresAt: credential.expiresAt, scopes: [...self.scopes],
  });
  const revived = sameDevice && (input.revived === true || existing.expiresAt <= Math.floor(Date.now() / 1000));
  // After a dead login the daemon binds instead: it knows how far the server got.
  if (revived) atomicCloudJson(home, "revived.json", { instanceId: connection.instanceId });
  else if (self.consent.mode === "managed-content") {
    bindSource(dbPath(home), connection, self.consent.version, self.consent.countingKinds === undefined ? undefined : {
      kinds: self.consent.countingKinds, fromMs: self.consent.grantedAtMs,
    });
  }
  // A stopped state (auth-required, quarantine) belongs to the replaced login.
  clearCloudJson(home, "status.json");
  clearCloudJson(home, "renewal.json");
  atomicCloudJson(home, "connection.json", connection);
  // A fresh browser approval is the explicit act that (re)starts sync. A pause
  // flag left over from an earlier `sync pause`/`sync rollback`/`sync disconnect`
  // belongs to the previous connection; without this reset the new connection
  // would sit at phase "paused" with zero attempts until a separate `--resume`.
  atomicCloudJson(home, "control.json", { paused: false });
  const { token: _secret, ...visible } = connection;
  return visible;
}

export async function currentCloudDevice(
  connection: CloudConnection, fetcher: typeof fetch = fetch, attempt = 0, askLastUpload = false,
) {
  if (connection.expiresAt <= Math.floor(Date.now() / 1000)) {
    throw new CloudSyncError("credentials_expired");
  }
  const self = deviceSelfSchema.parse(await new CloudHttp(connection.origin, connection.token, fetcher, 30_000, attempt)
    .request(askLastUpload ? "/v1/devices/self?lastUpload=1" : "/v1/devices/self"));
  if (self.deviceId !== connection.deviceId || self.accountId !== connection.accountId ||
      self.generation !== connection.generation) throw new CloudSyncError("device_identity_mismatch");
  return self;
}
