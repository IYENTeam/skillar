import { z } from "zod";
import { parseContentDocument } from "../../../shared/activity-content.ts";
import type { ContentRow } from "../../../shared/activity-content.ts";
import type { ReportScope } from "../../../shared/activity-query.ts";
import { contentKinds } from "../../../shared/activity-schema.ts";
import { contentScope, readContentScope, requireContentConsent } from "./content-consent.ts";
import type { GrantedContentConsent } from "./content-consent.ts";
import { activeFence } from "./content-db.ts";
import { readContentKey } from "./content-keys.ts";
import { openBatchContent } from "./content-service.ts";
import type { ManagedKey } from "./crypto.ts";
import { savedBatch } from "./export-service.ts";
import { ReportError } from "./report-types.ts";
import type { ReportEnv } from "./report-types.ts";
import { openRange } from "./report-range.ts";
import type { IngestPrincipal } from "./types.ts";

const PAGE = 100;
/** A Worker invocation may hold six connections open while it waits for response headers. */
export const PARALLEL = 6;
/** Batches read ahead of the one applied next, so that one slow object does not leave the other connections idle. */
const READ_AHEAD = 64;
/** An isolate has 128 MB, and one batch may have 16 MB. */
const READ_AHEAD_BYTES = 32 * 1024 * 1024;

/** Map in order with at most `parallel` calls at a time; results that wait for an earlier one stay within the limits above. */
async function* inOrder<T extends { readonly bytes: number }, R>(
  items: readonly T[], read: (item: T, index: number) => Promise<R>, parallel = PARALLEL,
): AsyncGenerator<R> {
  const started: { readonly result: Promise<R>; readonly bytes: number }[] = [], active = new Set<Promise<unknown>>();
  let next = 0, held = 0;
  const room = () => next < items.length && (started.length === 0 ||
    (started.length < READ_AHEAD && held + items[next]!.bytes <= READ_AHEAD_BYTES));
  for (;;) {
    while (active.size < parallel && room()) {
      const index = next++, item = items[index]!, result = read(item, index);
      const ended: Promise<unknown> = result.then(() => active.delete(ended), () => active.delete(ended));
      active.add(ended);
      started.push({ result, bytes: item.bytes });
      held += item.bytes;
    }
    const first = started[0];
    if (first === undefined) return;
    // Either the next result is there, or a connection is free for another read.
    const ready = await Promise.race([first.result.then(() => true), ...(room() ? [...active].map(item => item.then(() => false)) : [])]);
    if (!ready) continue;
    started.shift();
    held -= first.bytes;
    yield first.result;
  }
}

export type BatchRange = { readonly sequence: number; readonly through: number; readonly journalThrough: number | null };
/** Consecutive pieces of a range, each read by an invocation with six connections of its own. */
export type BatchSegment = BatchRange & { readonly bytes: number };
/** Pieces read at the same time. */
export const READERS = 16;
export type Batch = {
  readonly sequence: number; readonly journal: { readonly from: number; readonly through: number };
  readonly rows: readonly ContentRow[];
};

/**
 * Hand every batch after `range.sequence` to `apply`, in order. The caller has checked that all of
 * them are kept. Each receipt, manifest, chunk and document hash is verified as in exportContent;
 * the fence, the consent and the retention state are read once before and once after the whole range,
 * and nothing may leave the caller before this function returns. `progress` runs after every batch.
 * With segments other invocations do the reading and verifying, each with the same checks around its own
 * part. The order of all batches and the state after the whole range are still checked here.
 */
export async function readBatches(
  env: ReportEnv, principal: IngestPrincipal, scope: ReportScope, range: BatchRange, apply: (batch: Batch) => void,
  progress: () => Promise<void>, segments: readonly BatchSegment[] = [],
): Promise<void> {
  const authorize = async () => {
    await activeFence(env.ACTIVITY, principal);
    return requireContentConsent(env.ACCOUNTS, principal, contentScope(scope, contentKinds));
  };
  const consent = await authorize();
  let { sequence, journalThrough: previous } = range;
  const accept = async (batch: Batch) => {
    if (batch.sequence !== sequence + 1 || (previous !== null && batch.journal.from !== previous)) {
      throw new ReportError("source_gap");
    }
    apply(batch);
    sequence = batch.sequence;
    previous = batch.journal.through;
    await progress();
  };
  if (segments.length === 0) await readHere(env, principal, scope, range, consent, accept);
  else {
    const stop = new AbortController();
    try {
      const read = (segment: BatchSegment, index: number) => openRange(env, principal, scope, segment, index % READERS, stop.signal, progress);
      for await (const batches of inOrder(segments, read, READERS)) for (const batch of batches()) await accept(batch);
    } catch (error) {
      // A reader names only reasons of its own. Whether the consent or the account changed is decided here.
      await authorize();
      throw error;
    } finally { stop.abort(); }
  }
  if (sequence !== range.through) throw new ReportError("source_gap");
  const purged = z.object({ purged: z.number() }).parse(await env.ACTIVITY.prepare(`SELECT EXISTS(
      SELECT 1 FROM ingest_receipts r JOIN content_uploads u USING (account_id,generation,device_id,source_domain,batch_id)
      WHERE r.account_id=? AND r.generation=? AND r.device_id=? AND r.source_domain=?
        AND r.sequence>? AND r.sequence<=? AND u.state IN ('purging','purged')) AS purged`)
    .bind(principal.accountId, principal.generation, principal.deviceId, scope.sourceDomain, range.sequence, range.through).first());
  // A grant or a record changed while the range was read: start again from the new state.
  if (purged.purged === 1 || (await authorize()).version !== consent.version) throw new ReportError("report_busy", 503);
}

/** Read and verify a range over the six connections of this invocation. */
async function readHere(
  env: ReportEnv, principal: IngestPrincipal, scope: ReportScope, range: BatchRange, consent: GrantedContentConsent,
  accept: (batch: Batch) => Promise<void>,
) {
  const keys = new Map<number, Promise<ManagedKey>>();
  const readKey = (version: number) => {
    let key = keys.get(version);
    if (key === undefined) keys.set(version, key = readContentKey(env.ACTIVITY, principal, env.CONTENT_KEYRING, version));
    return key;
  };
  const read = async (raw: unknown): Promise<Batch> => {
    const { batch, manifestJson } = await savedBatch(raw, principal, scope.sourceDomain);
    const document = parseContentDocument(await openBatchContent(env, principal, manifestJson, readKey),
      consent, readContentScope(consent, contentScope(batch, consent.contentKinds)));
    return { sequence: batch.sequence, journal: batch.journal, rows: document.rows };
  };
  for (let { sequence } = range; sequence < range.through;) {
    const page = (await env.ACTIVITY.prepare(`SELECT r.metadata_json,m.manifest_json,COALESCE(m.total_bytes,0) AS bytes,
        r.batch_id AS batchId,r.payload_hash AS payloadHash,r.sequence,r.durable_at AS durableAt,
        r.projected_through AS projectedThrough,r.change_seq AS changeSeq,r.state
      FROM ingest_receipts r LEFT JOIN content_manifests m
        ON m.account_id=r.account_id AND m.generation=r.generation AND m.device_id=r.device_id
        AND m.source_domain=r.source_domain AND m.batch_id=r.batch_id AND m.commit_id=r.commit_id
      WHERE r.account_id=? AND r.generation=? AND r.device_id=? AND r.source_domain=?
        AND r.sequence>? AND r.sequence<=? AND r.state='projected' ORDER BY r.sequence LIMIT ?`)
      .bind(principal.accountId, principal.generation, principal.deviceId, scope.sourceDomain, sequence, range.through, PAGE).all()).results;
    if (page.length === 0) throw new ReportError("source_gap");
    for await (const batch of inOrder(page.map(row => ({ row, bytes: Number(row["bytes"]) })), item => read(item.row))) {
      await accept(batch);
      sequence = batch.sequence;
    }
  }
}
