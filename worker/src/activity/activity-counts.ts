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
    return fields === null ? null : [await canonicalKey(row.key), row.revision, ...fields] as const;
  }));
  // Keep the number of D1 statements and bound parameters independent of batch size.
  const tombstones = await Promise.all(mutations.flatMap(mutation =>
    mutation.entity === "tombstone" && mutation.target === "event" ? [
      hashContent(encoder.encode(`events\0${JSON.stringify([mutation.key])}`)).then(key =>
        [key, mutation.revision, null, null, null] as const),
    ] : []));
  const payload = [...entries.filter(entry => entry !== null), ...tombstones];
  if (payload.length === 0) return [];
  return [db.prepare(`INSERT INTO activity_count_events
    (account_id,generation,device_id,source_domain,event_key,revision,batch_id,kind,session_ref,timestamp_ms)
    SELECT ?,?,?,?,json_extract(value,'$[0]'),json_extract(value,'$[1]'),?,
      json_extract(value,'$[2]'),json_extract(value,'$[3]'),json_extract(value,'$[4]')
    FROM json_each(?) WHERE ${commitGuard}
    ON CONFLICT(account_id,generation,device_id,source_domain,event_key) DO UPDATE SET
      revision=excluded.revision,batch_id=excluded.batch_id,kind=excluded.kind,
      session_ref=excluded.session_ref,timestamp_ms=excluded.timestamp_ms
    WHERE excluded.revision>activity_count_events.revision OR
      (excluded.revision=activity_count_events.revision AND excluded.kind IS NULL)`)
    .bind(...identity, stream.batchId, JSON.stringify(payload), stream.commitId)];
}
