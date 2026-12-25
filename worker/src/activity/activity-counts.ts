import { z } from "zod";
import { dashboardActivityCountsResultSchema, dashboardActivityWindowSchema } from "../../../shared/activity-dashboard.ts";
import { contentKinds, sourceDomainSchema } from "../../../shared/activity-schema.ts";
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
export const canonicalKey = (key: string) => /^[a-f0-9]{64}$/.test(key) ? key :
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
    const fullEventId = typeof row.values?.id === "string" ? row.values.id : null;
    return fields === null ? null : [await canonicalKey(row.key), row.revision, ...fields,
      row.counting === undefined ? 0 : 1, fullEventId] as const;
  }));
  // Keep the number of D1 statements and bound parameters independent of batch size.
  const tombstones = await Promise.all(mutations.flatMap(mutation =>
    mutation.entity === "tombstone" && mutation.target === "event" ? [
      hashContent(encoder.encode(`events\0${JSON.stringify([mutation.key])}`)).then(key =>
        [key, mutation.revision, null, null, null, 0] as const),
    ] : []));
  const payload = [...entries.filter(entry => entry !== null), ...tombstones];
  const opaqueDeletes = rows.filter(row => row.table === "events" && row.operation === "delete" &&
    /^[a-f0-9]{64}$/.test(row.key)).map(row => [row.key, row.revision]);
  if (payload.length === 0) return [];
  return [db.prepare(`INSERT INTO activity_count_events
    (account_id,generation,device_id,source_domain,event_key,revision,batch_id,kind,session_ref,timestamp_ms,partial_count,full_event_id,deleted)
    SELECT ?,?,?,?,json_extract(value,'$[0]'),json_extract(value,'$[1]'),?,
      json_extract(value,'$[2]'),json_extract(value,'$[3]'),json_extract(value,'$[4]'),json_extract(value,'$[5]'),
      json_extract(value,'$[6]'),json_extract(value,'$[2]') IS NULL
    FROM json_each(?) WHERE ${commitGuard}
    ON CONFLICT(account_id,generation,device_id,source_domain,event_key) DO UPDATE SET
      revision=excluded.revision,deleted=excluded.deleted,
      batch_id=CASE WHEN excluded.deleted=1 AND activity_count_events.kind IS NOT NULL THEN activity_count_events.batch_id ELSE excluded.batch_id END,
      kind=COALESCE(excluded.kind,activity_count_events.kind),
      full_event_id=COALESCE(excluded.full_event_id,activity_count_events.full_event_id),
      session_ref=CASE WHEN excluded.deleted=1 THEN activity_count_events.session_ref ELSE excluded.session_ref END,
      timestamp_ms=COALESCE(excluded.timestamp_ms,activity_count_events.timestamp_ms),
      partial_count=CASE WHEN excluded.deleted=1 THEN activity_count_events.partial_count ELSE excluded.partial_count END
    WHERE excluded.revision>activity_count_events.revision OR
      (excluded.revision=activity_count_events.revision AND excluded.deleted=1)`)
    .bind(...identity, stream.batchId, JSON.stringify(payload), stream.commitId),
  // A cross-grant delete sends no raw ID. Resolve it only inside this source's index.
  ...(opaqueDeletes.length === 0 ? [] : [db.prepare(`DELETE FROM event_facts
    WHERE account_id=? AND generation=? AND device_id=? AND source_domain=? AND ${commitGuard}
    AND entity_key IN (SELECT a.full_event_id FROM json_each(?) d JOIN activity_count_events a
      ON a.account_id=? AND a.generation=? AND a.device_id=? AND a.source_domain=?
      AND a.event_key=json_extract(d.value,'$[0]')
      WHERE a.deleted=1 AND a.revision=json_extract(d.value,'$[1]') AND event_facts.revision<=a.revision)`)
    .bind(...identity, stream.commitId, JSON.stringify(opaqueDeletes), ...identity)])];
}

const readRequest = z.strictObject({ sourceDomain: sourceDomainSchema, activityWindow: dashboardActivityWindowSchema, includeDailyCoverage: z.literal(true).optional() });

export async function readCountingActivity(env: ContentEnv, principal: IngestPrincipal, input: unknown) {
  if (!principal.scopes.includes("activity:read")) throw new ActivityLedgerError("forbidden");
  const { sourceDomain, includeDailyCoverage, activityWindow: { fromMs, toMs } } = readRequest.parse(input);
  await activeFence(env.ACTIVITY, principal);
  const consent = await currentContentConsent(env.ACCOUNTS, principal, principal);
  const full = contentKinds.every(kind => consent.contentKinds.includes(kind));
  if ((!full && !usesCountingTransport(consent)) || consent.scope.deviceId !== principal.deviceId ||
      !consent.scope.projectIds.includes(`device:${principal.deviceId}`) || consent.scope.rootIds.length !== 0) {
    throw new ActivityLedgerError("forbidden");
  }
  const dayMs = 86_400_000;
  const cutoff = Date.now() - Math.min(consent.retention.contentDays, consent.retention.projectionDays) * dayMs;
  // Grant history flags incomplete coverage, including legacy rows without a kind or session.
  const priorPartial = full && fromMs < consent.grantedAtMs ? (await env.ACCOUNTS.prepare(`WITH grants AS (
    SELECT consent_json, json_extract(consent_json,'$.grantedAtMs') AS starts,
      LEAD(json_extract(consent_json,'$.grantedAtMs')) OVER (ORDER BY version) AS ends
    FROM device_consents WHERE account_id=? AND generation=? AND device_id=? AND version<=?
  ) SELECT starts, ends FROM grants WHERE starts<=? AND (ends>? OR ends IS NULL)
    AND json_extract(consent_json,'$.mode')='managed-content'
    AND json_array_length(consent_json,'$.contentKinds')<?`)
    .bind(principal.accountId, principal.generation, principal.deviceId, consent.version, toMs, fromMs, contentKinds.length)
    .all<{ starts: number; ends: number | null }>()).results : [];
  const args = [principal.accountId, principal.generation, principal.deviceId, sourceDomain,
    Math.max(cutoff, fromMs), toMs, ...(["search", "load"] as const).map(kind => full || consent.countingKinds?.includes(kind) ? kind : "")];
  // An older full projection can coexist with a newer count-only revision.
  const where = `account_id=? AND generation=? AND device_id=? AND source_domain=?
    AND partial_count=1 AND timestamp_ms BETWEEN ? AND ? AND kind IN (?,?)${full ? `
    AND NOT EXISTS (SELECT 1 FROM event_facts e JOIN session_activity s
      ON s.account_id=e.account_id AND s.generation=e.generation AND s.device_id=e.device_id
      AND s.source_domain=e.source_domain AND s.session_id=e.session_id
      WHERE e.account_id=c.account_id
      AND e.generation=c.generation AND e.device_id=c.device_id AND e.source_domain=c.source_domain
      AND e.entity_key=c.full_event_id AND e.session_id IS NOT NULL
      AND e.timestamp_ms BETWEEN ? AND ? AND e.kind IN ('search','load'))` : ""}`;
  if (full) args.push(fromMs, toMs);
  const counts = `COUNT(CASE WHEN deleted=0 AND kind='search' THEN 1 END) AS searches,
    COUNT(CASE WHEN deleted=0 AND kind='load' THEN 1 END) AS reads`;
  const [totals, sessions] = await env.ACTIVITY.batch<Record<string, unknown>>([
    env.ACTIVITY.prepare(`SELECT ${counts}, COUNT(*) AS retained FROM activity_count_events c WHERE ${where}`).bind(...args),
    env.ACTIVITY.prepare(`SELECT session_ref AS sessionRef, MAX(timestamp_ms) AS lastEventMs, ${counts}
      FROM activity_count_events c WHERE ${where} AND session_ref IS NOT NULL
      GROUP BY session_ref ORDER BY lastEventMs DESC,sessionRef LIMIT 51`).bind(...args),
  ]);
  const { retained, ...activity } = totals.results[0]!;
  const coverageStart = Math.max(cutoff, consent.grantedAtMs);
  const omitted = full ? priorPartial.length > 0 || fromMs < cutoff : fromMs < coverageStart;
  const incompleteDays = [];
  if (full && includeDailyCoverage) {
    for (let day = 0, start = fromMs; start <= toMs; day++, start += dayMs) {
      const end = Math.min(start + dayMs - 1, toMs);
      if (start < cutoff || priorPartial.some(grant => grant.starts <= end && (grant.ends === null || grant.ends > start))) {
        incompleteDays.push(day);
      }
    }
  }
  return dashboardActivityCountsResultSchema.parse({ ...activity, omitted,
    hasCoverage: !omitted || toMs >= coverageStart || Number(retained) > 0,
    ...(full && includeDailyCoverage ? { incompleteDays } : {}),
    sessions: sessions.results.slice(0, 50), moreSessions: sessions.results.length > 50 });
}
