// SPDX-License-Identifier: AGPL-3.0-only
import { z } from "zod";
import { mcpDevices } from "../../../site/lib/mcp-devices.ts";
import type { ContentEnv } from "./content-env.ts";
import { dashboardProfiles } from "./dashboard-profiles.ts";
import { ActivityLedgerError } from "./types.ts";

const sessionSchema = z.strictObject({ sub: z.string().min(1), sid: z.string().min(32), issuer: z.string().url() });

/**
 * The whole settings and overview profiles read, next to D1, so Pages asks once.
 * Pages has checked the cookie signature; whether that session still stands is decided here.
 * An account that does not exist yet is refused: Pages creates it on its own path.
 */
export async function sessionProfiles(env: ContentEnv, identity: unknown, input: unknown) {
  const session = sessionSchema.parse(identity);
  const { activityWindow, mcp, uploads } = z.strictObject({
    activityWindow: z.unknown().optional(), mcp: z.boolean(), uploads: z.literal(true).optional(),
  }).parse(input);
  const account = () => env.ACCOUNTS.prepare(`SELECT a.account_id AS accountId,
    a.auth_generation AS generation, a.shard_id AS shardId FROM accounts a
    JOIN sessions s ON s.user_sub=a.user_sub
    WHERE s.id=? AND s.user_sub=? AND s.expires_at>? AND a.state='active'`)
    .bind(session.sid, session.sub, Math.floor(Date.now() / 1000))
    .first<{ accountId: string; generation: number; shardId: string }>();
  const before = await account();
  if (before === null) throw new ActivityLedgerError("forbidden");
  const [profiles, rows, attached] = await Promise.all([
    dashboardProfiles(env, {
      ...before, kind: "browser", sessionId: session.sid, deviceId: null,
      issuer: session.issuer, scopes: ["activity:read", "device:manage"],
    }, { disconnects: true, ...(uploads ? { uploads } : {}), ...(activityWindow === undefined ? {} : { activityWindow }) }),
    env.ACCOUNTS.prepare(`SELECT device_id, label, last_used_at FROM devices WHERE account_id=? AND revoked_at IS NULL`)
      .bind(before.accountId).all<{ device_id: string; label: string | null; last_used_at: number | null }>(),
    mcp ? mcpDevices(env.ACCOUNTS, before.accountId) : new Map<string, string>(),
  ]);
  // Nothing read above leaves unless the same session still names the same account.
  const after = await account();
  if (after === null || after.accountId !== before.accountId || after.generation !== before.generation) {
    throw new ActivityLedgerError("forbidden");
  }
  const byDevice = new Map(rows.results.map(row => [row.device_id, row]));
  return {
    ...profiles,
    devices: profiles.devices.map(device => {
      const local = byDevice.get(device.deviceId), mcpConnectionId = attached.get(device.deviceId);
      const named = local === undefined ? device : { ...device, label: local.label, lastUsedAt: local.last_used_at };
      return mcpConnectionId === undefined ? named : { ...named, mcpConnectionId };
    }),
  };
}
