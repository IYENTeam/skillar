import { z } from "zod";
import { parseContentDocument } from "../../../shared/activity-content.ts";
import type { ContentRow } from "../../../shared/activity-content.ts";
import type { ReportRequest } from "../../../shared/activity-query.ts";
import { contentKinds } from "../../../shared/activity-schema.ts";
import { contentScope, readContentScope, requireContentConsent } from "./content-consent.ts";
import { activeFence } from "./content-db.ts";
import { readContentKey } from "./content-keys.ts";
import { openBatchContent } from "./content-service.ts";
import type { ManagedKey } from "./crypto.ts";
import { savedBatch } from "./export-service.ts";
import { ReportError } from "./report-types.ts";
import type { ReportEnv } from "./report-types.ts";
import type { IngestPrincipal } from "./types.ts";

const PAGE = 100;
/** A Worker invocation may hold six connections open while it waits for response headers. */
export const PARALLEL = 6;

type Range = { readonly sequence: number; readonly through: number; readonly journalThrough: number | null };
type Batch = {
  readonly sequence: number; readonly journal: { readonly from: number; readonly through: number };
  readonly rows: readonly ContentRow[];
};

/**
 * Hand every batch after `range.sequence` to `apply`, in order. The caller has checked that all of
 * them are kept. Each receipt, manifest, chunk and document hash is verified as in exportContent;
 * the fence, the consent and the retention state are read once before and once after the whole range,
 * and nothing may leave the caller before this function returns.
 */
export async function readBatches(
  env: ReportEnv, principal: IngestPrincipal, request: ReportRequest, range: Range, apply: (batch: Batch) => void,
): Promise<void> {
  const identity = [principal.accountId, principal.generation, principal.deviceId, request.sourceDomain];
  const authorize = async () => {
    await activeFence(env.ACTIVITY, principal);
    return requireContentConsent(env.ACCOUNTS, principal, contentScope(request, contentKinds));
  };
  const consent = await authorize();
  const keys = new Map<number, Promise<ManagedKey>>();
  const readKey = (version: number) => {
    let key = keys.get(version);
    if (key === undefined) keys.set(version, key = readContentKey(env.ACTIVITY, principal, env.CONTENT_KEYRING, version));
    return key;
  };
  const read = async (raw: unknown): Promise<Batch> => {
    const { batch, manifestJson } = await savedBatch(raw, principal, request.sourceDomain);
    const document = parseContentDocument(await openBatchContent(env, principal, manifestJson, readKey),
      consent, readContentScope(consent, contentScope(batch, consent.contentKinds)));
    return { sequence: batch.sequence, journal: batch.journal, rows: document.rows };
  };
  let { sequence, journalThrough: previous } = range;
  while (sequence < range.through) {
    const page = (await env.ACTIVITY.prepare(`SELECT r.metadata_json,m.manifest_json,
        r.batch_id AS batchId,r.payload_hash AS payloadHash,r.sequence,r.durable_at AS durableAt,
        r.projected_through AS projectedThrough,r.change_seq AS changeSeq,r.state
      FROM ingest_receipts r LEFT JOIN content_manifests m
        ON m.account_id=r.account_id AND m.generation=r.generation AND m.device_id=r.device_id
        AND m.source_domain=r.source_domain AND m.batch_id=r.batch_id AND m.commit_id=r.commit_id
      WHERE r.account_id=? AND r.generation=? AND r.device_id=? AND r.source_domain=?
        AND r.sequence>? AND r.sequence<=? AND r.state='projected' ORDER BY r.sequence LIMIT ?`)
      .bind(...identity, sequence, range.through, PAGE).all()).results;
    if (page.length === 0) throw new ReportError("source_gap");
    for (let start = 0; start < page.length; start += PARALLEL) {
      for (const batch of await Promise.all(page.slice(start, start + PARALLEL).map(read))) {
        if (batch.sequence !== sequence + 1 || (previous !== null && batch.journal.from !== previous)) {
          throw new ReportError("source_gap");
        }
        apply(batch);
        sequence = batch.sequence;
        previous = batch.journal.through;
      }
    }
  }
  const purged = z.object({ purged: z.number() }).parse(await env.ACTIVITY.prepare(`SELECT EXISTS(
      SELECT 1 FROM ingest_receipts r JOIN content_uploads u USING (account_id,generation,device_id,source_domain,batch_id)
      WHERE r.account_id=? AND r.generation=? AND r.device_id=? AND r.source_domain=?
        AND r.sequence>? AND r.sequence<=? AND u.state IN ('purging','purged')) AS purged`)
    .bind(...identity, range.sequence, range.through).first());
  // A grant or a record changed while the range was read: start again from the new state.
  if (purged.purged === 1 || (await authorize()).version !== consent.version) throw new ReportError("report_busy", 503);
}
