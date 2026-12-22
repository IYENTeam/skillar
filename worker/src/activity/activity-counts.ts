import { z } from "zod";
import { dashboardActivityCountsResultSchema, dashboardActivityWindowSchema } from "../../../shared/activity-dashboard.ts";
import { sourceDomainSchema } from "../../../shared/activity-schema.ts";
import { usesCountingTransport } from "../../../shared/activity-content.ts";
import { currentContentConsent } from "./content-consent.ts";
import { activeFence } from "./content-db.ts";
import type { ContentEnv } from "./content-env.ts";
import { ActivityLedgerError, type IngestPrincipal } from "./types.ts";
import { hashContent, type ContentRow } from "../../../shared/activity-content.ts";
import type { MetadataMutation } from "../../../shared/activity-schema.ts";
import { commitGuard } from "./projections.ts";
import type { StreamIdentity } from "./types.ts";

const encoder = new TextEncoder();
const canonicalKey = (key: string) => /^[a-f0-9]{64}$/.test(key) ? key :
  hashContent(encoder.encode(`events\0${key}`));

function countFields(row: ContentRow) {
  if (row.operation === "delete") return [null, null, null] as const;
  if (row.counting !== undefined) return [row.counting.kind, row.counting.sessionRef, row.counting.ts] as const;
  const { kind, session_id: session, ts } = row.values ?? {};
  if ((kind !== "search" && kind !== "load") || typeof ts !== "number" || !Number.isSafeInteger(ts)) return null;
  return [kind, typeof session === "string" ? session : null, ts] as const;
}

export async function activityCountStatements(
  db: D1Database,
  stream: StreamIdentity & { readonly commitId: string; readonly batchId: string },
  rows: readonly ContentRow[], mutations: readonly MetadataMutation[],
): Promise<D1PreparedStatement[]> {
  const identity = [stream.accountId, stream.generation, stream.deviceId, stream.sourceDomain];
  const entries = await Promise.all(rows.filter(row => row.table === "events").map(async row => {
    const fields = countFields(row);
    return fields === null ? null : [await canonicalKey(row.key), row.revision, ...fields, row.counting === undefined ? 0 : 1] as const;
  }));
  // Keep the number of D1 statements and bound parameters independent of batch size.
  const tombstones = await Promise.all(mutations.flatMap(mutation =>
    mutation.entity === "tombstone" && mutation.target === "event" ? [
      hashContent(encoder.encode(`events\0${JSON.stringify([mutation.key])}`)).then(key =>
        [key, mutation.revision, null, null, null, 0] as const),
    ] : []));
  const payload = [...entries.filter(entry => entry !== null), ...tombstones];
  if (payload.length === 0) return [];
  return [db.prepare(`INSERT INTO activity_count_events
    (account_id,generation,device_id,source_domain,event_key,revision,batch_id,kind,session_ref,timestamp_ms,partial_count)
    SELECT ?,?,?,?,json_extract(value,'$[0]'),json_extract(value,'$[1]'),?,
      json_extract(value,'$[2]'),json_extract(value,'$[3]'),json_extract(value,'$[4]'),json_extract(value,'$[5]')
    FROM json_each(?) WHERE ${commitGuard}
    ON CONFLICT(account_id,generation,device_id,source_domain,event_key) DO UPDATE SET
      revision=excluded.revision,batch_id=excluded.batch_id,kind=excluded.kind,
      session_ref=excluded.session_ref,timestamp_ms=excluded.timestamp_ms,partial_count=excluded.partial_count
    WHERE excluded.revision>activity_count_events.revision OR
      (excluded.revision=activity_count_events.revision AND excluded.kind IS NULL)`)
    .bind(...identity, stream.batchId, JSON.stringify(payload), stream.commitId)];
}

const readRequest = z.strictObject({ sourceDomain: sourceDomainSchema, activityWindow: dashboardActivityWindowSchema });

export async function readPartialActivityCounts(env: ContentEnv, principal: IngestPrincipal, input: unknown) {
  if (!principal.scopes.includes("activity:read")) throw new ActivityLedgerError("forbidden");
  const { sourceDomain, activityWindow: { fromMs, toMs } } = readRequest.parse(input);
  await activeFence(env.ACTIVITY, principal);
  const consent = await currentContentConsent(env.ACCOUNTS, principal, principal);
  if (!usesCountingTransport(consent) || consent.scope.deviceId !== principal.deviceId ||
      !consent.scope.projectIds.includes(`device:${principal.deviceId}`) || consent.scope.rootIds.length !== 0) {
    throw new ActivityLedgerError("forbidden");
  }
  const cutoff = Math.max(consent.grantedAtMs, Date.now() - Math.min(consent.retention.contentDays, consent.retention.projectionDays) * 86_400_000);
  const args = [principal.accountId, principal.generation, principal.deviceId, sourceDomain,
    Math.max(cutoff, fromMs), toMs, ...(["search", "load"] as const).map(kind => consent.countingKinds?.includes(kind) ? kind : "")];
  const where = `account_id=? AND generation=? AND device_id=? AND source_domain=?
    AND partial_count=1 AND timestamp_ms BETWEEN ? AND ? AND kind IN (?,?)`;
  const counts = `COUNT(CASE WHEN kind='search' THEN 1 END) AS searches,
    COUNT(CASE WHEN kind='load' THEN 1 END) AS reads`;
  const [totals, sessions] = await env.ACTIVITY.batch<Record<string, unknown>>([
    env.ACTIVITY.prepare(`SELECT ${counts} FROM activity_count_events WHERE ${where}`).bind(...args),
    env.ACTIVITY.prepare(`SELECT session_ref AS sessionRef, MAX(timestamp_ms) AS lastEventMs, ${counts}
      FROM activity_count_events WHERE ${where} AND session_ref IS NOT NULL
      GROUP BY session_ref ORDER BY lastEventMs DESC,sessionRef LIMIT 51`).bind(...args),
  ]);
  return dashboardActivityCountsResultSchema.parse({ ...totals.results[0], omitted: fromMs < cutoff,
    sessions: sessions.results.slice(0, 50), moreSessions: sessions.results.length > 50 });
}
