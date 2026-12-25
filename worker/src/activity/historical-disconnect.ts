import { z } from "zod";
import { isDeploymentOrigin } from "../../../shared/deployment-origin.ts";
import { deviceIdSchema } from "../../../shared/activity-schema.ts";
import { dashboardBrowserSchema } from "./dashboard-profiles.ts";
import type { DeviceDisconnect } from "../../../shared/activity-dashboard.ts";
import type { ContentEnv } from "./content-env.ts";
import { ActivityLedgerError } from "./types.ts";

type Disconnect = { account_id: string; generation: number; device_id: string; disconnect_requested_at: number };

/** Persist the authenticated disconnect intent before changing either device or token access.
 *  The stored row is the acceptance: without it nothing happened, with it the scheduled retry finishes the rest. */
export async function disconnectHistoricalDevice(
  env: ContentEnv, identity: unknown, input: unknown,
): Promise<DeviceDisconnect | "not_found"> {
  const principal = dashboardBrowserSchema.parse(identity);
  const { deviceId } = z.strictObject({ deviceId: deviceIdSchema }).parse(input);
  if (!principal.scopes.includes("device:manage") || !isDeploymentOrigin(principal.issuer, env)) {
    throw new ActivityLedgerError("forbidden");
  }
  const { accountId, generation } = principal;
  const readJob = () => env.ACTIVITY.prepare(`SELECT account_id,generation,device_id,disconnect_requested_at
    FROM historical_projection_blocks WHERE account_id=? AND generation=? AND device_id=?`)
    .bind(accountId, generation, deviceId).first<Disconnect>();
  let stored: boolean;
  try {
    stored = await storeDisconnect(env, principal, deviceId);
  } catch (error) {
    console.warn("historical disconnect not stored", error instanceof Error ? error.name : "unknown");
    // The write may have landed although its answer was lost, or an earlier request was accepted.
    // When this read fails as well, the caller learns that the outcome is unknown, never "not accepted".
    return await readJob() === null ? "not_accepted" : "processing";
  }
  if (!stored) return "not_found";
  try {
    const job = await readJob();
    if (job === null) return "not_found";
    return await finishDisconnect(env, job) ? "completed" : "not_found";
  } catch (error) {
    console.warn("historical disconnect deferred", error instanceof Error ? error.name : "unknown");
    return "processing";
  }
}

async function storeDisconnect(env: ContentEnv, principal: z.infer<typeof dashboardBrowserSchema>, deviceId: string) {
  const { accountId, generation, sessionId } = principal;
  const now = Math.floor(Date.now() / 1000);
  const device = await env.ACCOUNTS.prepare(`SELECT 1 FROM devices d
    JOIN accounts a USING(account_id) JOIN sessions s ON s.user_sub=a.user_sub
    WHERE d.account_id=? AND a.auth_generation=? AND d.device_id=?
      AND a.state='active' AND s.id=? AND s.expires_at>?`)
    .bind(accountId, generation, deviceId, sessionId, now).first();
  if (device === null) return false;
  // A closed generation must not acquire new rows after account erasure.
  await env.ACTIVITY.prepare(`INSERT OR IGNORE INTO historical_projection_blocks
    (account_id,generation,device_id,disconnect_requested_at)
    SELECT ?,?,?,? WHERE NOT EXISTS (SELECT 1 FROM tenant_fences
      WHERE account_id=? AND generation>=? AND state='closed')`)
    .bind(accountId, generation, deviceId, now, accountId, generation).run();
  return true;
}

async function finishDisconnect(env: ContentEnv, job: Disconnect): Promise<boolean> {
  const { account_id: accountId, generation, device_id: deviceId, disconnect_requested_at: requestedAt } = job;
  const active = `EXISTS (SELECT 1 FROM accounts WHERE account_id=? AND auth_generation=? AND state='active')`;
  const target = [accountId, deviceId, accountId, generation];
  // An accepted operation is owned by the account generation, not the initiating browser session.
  const [, , result] = await env.ACCOUNTS.batch<{ revoked_at: number | null }>([
    env.ACCOUNTS.prepare(`UPDATE devices SET revoked_at=? WHERE account_id=? AND device_id=?
      AND ${active} AND revoked_at IS NULL`).bind(requestedAt, ...target),
    env.ACCOUNTS.prepare(`UPDATE api_tokens SET revoked_at=? WHERE account_id=? AND device_id=?
      AND ${active} AND revoked_at IS NULL`).bind(requestedAt, ...target),
    env.ACCOUNTS.prepare(`SELECT revoked_at FROM devices WHERE account_id=? AND device_id=? AND ${active}`).bind(...target),
  ]);
  const revoked = result?.results[0]?.revoked_at;
  // A missing target is terminal too (erased or no longer in the authorized generation).
  if (revoked === null) throw new Error("disconnect_not_committed");
  await env.ACTIVITY.prepare(`UPDATE historical_projection_blocks SET disconnect_completed_at=?
    WHERE account_id=? AND generation=? AND device_id=? AND disconnect_completed_at IS NULL`)
    .bind(Math.floor(Date.now() / 1000), accountId, generation, deviceId).run();
  return revoked !== undefined;
}

export async function retryHistoricalDisconnects(env: ContentEnv): Promise<void> {
  const jobs = await env.ACTIVITY.prepare(`SELECT account_id,generation,device_id,disconnect_requested_at
    FROM historical_projection_blocks WHERE disconnect_completed_at IS NULL
    ORDER BY disconnect_attempts,disconnect_requested_at LIMIT 10`).all<Disconnect>();
  for (const job of jobs.results) {
    try {
      await env.ACTIVITY.prepare(`UPDATE historical_projection_blocks SET disconnect_attempts=disconnect_attempts+1
        WHERE account_id=? AND generation=? AND device_id=? AND disconnect_completed_at IS NULL`)
        .bind(job.account_id, job.generation, job.device_id).run();
      await finishDisconnect(env, job);
    } catch (error) {
      console.warn("historical disconnect deferred", error instanceof Error ? error.name : "unknown");
    }
  }
}
