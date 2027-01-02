import { z } from "zod";
import {
  snapshotPageDocumentSchema, summarizeSnapshot,
} from "../../../shared/activity-sync.ts";
import type { MigrationBegin, MigrationPage } from "../../../shared/activity-sync.ts";
import { parseContentDocument } from "../../../shared/activity-content.ts";
import type { ContentRow } from "../../../shared/activity-content.ts";
import { contentScope, contentScopeHash, readContentScope } from "./content-consent.ts";
import type { GrantedContentConsent } from "./content-consent.ts";
import { activeFence, contentDigest, storedChunkSchema, uploadedChunks } from "./content-db.ts";
import type { StoredChunk } from "./content-db.ts";
import type { ContentEnv } from "./content-env.ts";
import { ContentStorageError, readContentKey } from "./content-keys.ts";
import { openChunk, readChunkBytes } from "./content-objects.ts";
import { deviceGrants } from "./content-retention.ts";
import type { ManagedKey } from "./crypto.ts";
import { authorizeMigration, MigrationError } from "./migration-store.ts";
import type { IngestPrincipal } from "./types.ts";

export async function readMigrationPage(
  env: ContentEnv, principal: IngestPrincipal, begin: MigrationBegin, page: MigrationPage,
  readOnly = false, progress?: () => Promise<void>,
) {
  const consent = await authorizeMigration(env, principal, begin, readOnly);
  if (page.index >= begin.pageCount) throw new MigrationError("migration_conflict");
  // P5 uploadedChunks intentionally requires ingest. Export must NOT synthesize
  // that scope on a read-only principal; use the same stored-row parser and
  // exact account/device namespace, after the caller's read authorization.
  const stored = readOnly ? z.array(storedChunkSchema).parse((await env.ACTIVITY.prepare(
    `SELECT chunk_index,revision,plaintext_hash,bytes,scope_hash,object_key,key_version,state
     FROM content_uploads WHERE account_id=? AND generation=? AND device_id=? AND source_domain=?
       AND batch_id=? ORDER BY chunk_index`,
  ).bind(principal.accountId, principal.generation, principal.deviceId, begin.sourceDomain,
    page.batchId).all()).results) :
    await uploadedChunks(env.ACTIVITY, principal, { ...begin, batchId: page.batchId });
  return verifyPage(begin, page, consent, stored, async object => {
    const value = await readChunkBytes(env, principal, object);
    // One page may have all 128 chunks of a snapshot, read one after another.
    await progress?.();
    return value;
  }, readOnly);
}

const runChunkSchema = storedChunkSchema.and(z.object({ batch_id: z.string(), created_at: z.number() }));
/** One Worker may keep six outbound connections open. */
const PAGE_READERS = 6;

/**
 * Verify every staged page of one run for completion. The fence, consent and retention
 * checks cover all pages at once, before and after the R2 reads, so the D1 calls of one
 * request stay the same however many pages there are.
 */
export async function readMigrationRun(
  env: ContentEnv, principal: IngestPrincipal, begin: MigrationBegin, pages: readonly MigrationPage[],
  readOnly = false, progress?: () => Promise<void>,
  // Applied to each row as its page is read, so that a long run holds only what the caller will use.
  keep: (row: ContentRow) => ContentRow | null = row => row,
) {
  const consent = await authorizeMigration(env, principal, begin, readOnly);
  const retained = async () => {
    await activeFence(env.ACTIVITY, principal);
    const grants = await deviceGrants(env, principal);
    const rows = z.array(runChunkSchema).parse((await env.ACTIVITY.prepare(
      `SELECT batch_id,created_at,chunk_index,revision,plaintext_hash,bytes,scope_hash,object_key,
         key_version,state
       FROM content_uploads WHERE account_id=?1 AND generation=?2 AND device_id=?3 AND source_domain=?4
         AND batch_id IN (SELECT batch_id FROM migration_pages WHERE account_id=?1 AND generation=?2
           AND device_id=?3 AND source_domain=?4 AND snapshot_id=?5)
       ORDER BY batch_id,chunk_index`,
    ).bind(principal.accountId, principal.generation, principal.deviceId, begin.sourceDomain,
      begin.snapshotId).all()).results);
    const batches = new Map<string, z.infer<typeof runChunkSchema>[]>();
    for (const row of rows) batches.set(row.batch_id, [...batches.get(row.batch_id) ?? [], row]);
    for (const page of pages) {
      const chunks = batches.get(page.batchId);
      if (chunks === undefined) continue;
      const created = Math.min(...chunks.map(chunk => chunk.created_at));
      if (grants.expiry(begin.consentVersion, created) <= Date.now()) {
        throw new ContentStorageError("content_expired", 409);
      }
    }
    return batches;
  };
  const batches = await retained();
  const keys = new Map<number, Promise<ManagedKey>>();
  const readKey = (version: number) => {
    let key = keys.get(version);
    if (key === undefined) {
      keys.set(version, key = readContentKey(env.ACTIVITY, principal, env.CONTENT_KEYRING, version));
    }
    return key;
  };
  const rows: ContentRow[] = [];
  for (let offset = 0; offset < pages.length; offset += PAGE_READERS) {
    const documents = await Promise.all(pages.slice(offset, offset + PAGE_READERS).map(page =>
      verifyPage(begin, page, consent, batches.get(page.batchId) ?? [],
        async object => {
          const value = await openChunk(env, principal, object, readKey);
          // One page may have all 128 chunks of a snapshot, read one after another.
          await progress?.();
          return value;
        }, readOnly)));
    for (const document of documents) {
      for (const row of document.rows) {
        const kept = keep(row);
        if (kept !== null) rows.push(kept);
      }
    }
  }
  const after = await retained();
  if (pages.some(page => after.get(page.batchId)?.some(
    chunk => chunk.state === "purging" || chunk.state === "purged") ?? true)) {
    throw new ContentStorageError("content_expired", 409);
  }
  return rows;
}

async function verifyPage(
  begin: MigrationBegin, page: MigrationPage, consent: GrantedContentConsent,
  stored: readonly StoredChunk[], read: (object: StoredChunk) => Promise<Uint8Array>, readOnly = false,
) {
  if (page.index >= begin.pageCount) throw new MigrationError("migration_conflict");
  const scopeHash = await contentScopeHash(begin);
  if (stored.length !== page.chunks.length) throw new MigrationError("migration_content_missing");
  const bytes = new Uint8Array(page.totalBytes);
  let offset = 0;
  for (const [index, part] of page.chunks.entries()) {
    const object = stored[index];
    if (object === undefined || !["stored", "committed"].includes(object.state) ||
        object.scope_hash !== scopeHash || object.chunk_index !== part.index ||
        object.revision !== begin.cut || part.revision !== begin.cut ||
        object.plaintext_hash !== part.plaintextHash || object.bytes !== part.bytes) {
      throw new MigrationError("migration_content_missing");
    }
    const value = await read(object);
    bytes.set(value, offset);
    offset += value.length;
  }
  if (offset !== bytes.length || await contentDigest(bytes) !== page.contentHash) {
    throw new MigrationError("migration_conflict");
  }
  const raw: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  const scope = contentScope(begin, consent.contentKinds);
  const document = snapshotPageDocumentSchema.parse(
    parseContentDocument(raw, consent, readOnly ? readContentScope(consent, scope) : scope),
  );
  if (document.rows.some(row => row.revision > begin.cut || row.operation !== "upsert")) {
    throw new MigrationError("migration_conflict");
  }
  const summary = await summarizeSnapshot(document.rows);
  if (JSON.stringify(summary.counts) !== JSON.stringify(page.counts)) {
    throw new MigrationError("migration_conflict");
  }
  return document;
}
