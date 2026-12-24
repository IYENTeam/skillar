import { z } from "zod";
import { contentDigest } from "./content-db.ts";
import { readContentKey, writeContentKey } from "./content-keys.ts";
import { decryptContent, encryptContent } from "./crypto.ts";
import { authorizeReport, referenceOf, REPORT_PART_BYTES, reportWrite } from "./report-store.ts";
import { ReportError, reportIdentity } from "./report-types.ts";
import type { ReportEnv, ReportJob } from "./report-types.ts";
import type { IngestPrincipal } from "./types.ts";

const objectSchema = z.object({
  role: z.enum(["request", "result"]), part: z.number().int().nonnegative(),
  plaintext_hash: z.string(), bytes: z.number().int().positive(),
  object_key: z.string(), key_version: z.number().int().positive(),
  state: z.enum(["writing", "stored", "committed", "purging", "purged"]),
});
type StoredObject = z.infer<typeof objectSchema>;
const identity = (principal: IngestPrincipal, job: ReportJob, role: string, part: number) =>
  [...reportIdentity(principal, referenceOf(job)), role, part];
const context = (principal: IngestPrincipal, job: ReportJob, object: StoredObject) => ({
  accountId: principal.accountId, generation: principal.generation,
  objectKey: object.object_key, revision: job.input_cut, schemaVersion: 1,
});
async function readObject(
  env: ReportEnv, principal: IngestPrincipal, job: ReportJob, object: StoredObject,
) {
  if (object.state === "purging" || object.state === "purged") throw new ReportError("report_expired", 410);
  const [envelope, key] = await Promise.all([
    env.ACTIVITY_RAW.get(object.object_key).then(stored => {
      if (stored === null) throw new ReportError("report_integrity");
      return stored.json();
    }),
    readContentKey(env.ACTIVITY, principal, env.CONTENT_KEYRING, object.key_version),
  ]);
  const bytes = await decryptContent(key, context(principal, job, object), envelope);
  if (bytes.length !== object.bytes || await contentDigest(bytes) !== object.plaintext_hash) {
    throw new ReportError("report_integrity");
  }
  return bytes;
}
/** Parts written together: twice what the six connections take at once. */
export const WRITE_PARTS = 12;
/**
 * Consent and fence are checked before and after every group of parts, and nothing counts as stored without the second
 * check. An intent remains discoverable if a generation closes during a late PUT.
 */
export async function writeReportParts(
  env: ReportEnv, principal: IngestPrincipal, job: ReportJob,
  role: "request" | "result", from: number, parts: readonly Uint8Array[],
) {
  if (parts.length === 0) return;
  if (parts.length > WRITE_PARTS || parts.some(bytes => bytes.length === 0 || bytes.length > REPORT_PART_BYTES)) {
    throw new ReportError("report_integrity");
  }
  await authorizeReport(env, principal, job);
  const [managed, namespace, hashes] = await Promise.all([
    writeContentKey(env.ACTIVITY, principal, env.CONTENT_KEYRING),
    contentDigest(new TextEncoder().encode(JSON.stringify([principal.deviceId, job.source_domain]))),
    Promise.all(parts.map(contentDigest)),
  ]);
  const owner = reportIdentity(principal, referenceOf(job)), through = from + parts.length - 1;
  const results = await reportWrite(() => env.ACTIVITY.batch([
    ...parts.map((bytes, index) => env.ACTIVITY.prepare(`INSERT INTO report_objects
      (account_id,generation,device_id,source_domain,job_id,role,part,plaintext_hash,bytes,object_key,key_version,
        state,created_at,expires_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,'writing',?,?)
      ON CONFLICT(account_id,generation,device_id,source_domain,job_id,role,part) DO NOTHING`)
      .bind(...owner, role, from + index, hashes[index], bytes.length,
        `activity/${encodeURIComponent(principal.accountId)}/${principal.generation}/reports/${namespace}/${job.job_id}/${role}/${from + index}`,
        managed.version, job.created_at, job.expires_at)),
    env.ACTIVITY.prepare(`SELECT * FROM report_objects
      WHERE account_id=? AND generation=? AND device_id=? AND source_domain=? AND job_id=? AND role=? AND part>=? AND part<=?
      ORDER BY part`).bind(...owner, role, from, through),
  ]));
  const objects = z.array(objectSchema).parse(results.at(-1)?.results);
  if (objects.length !== parts.length) throw new ReportError("report_integrity");
  for (const [index, object] of objects.entries()) {
    if (object.part !== from + index || object.plaintext_hash !== hashes[index] || object.bytes !== parts[index]?.length) {
      throw new ReportError("report_conflict");
    }
    if (object.state === "purging" || object.state === "purged") throw new ReportError("report_expired", 410);
  }
  const writes = await Promise.allSettled(objects.map(async (object, index) => {
    if (object.state === "writing") {
      const encryptionKey = object.key_version === managed.version ? managed.key :
        await readContentKey(env.ACTIVITY, principal, env.CONTENT_KEYRING, object.key_version);
      const envelope = await encryptContent(encryptionKey, context(principal, job, object), new Uint8Array(parts[index]!));
      const stored = await env.ACTIVITY_RAW.put(object.object_key, JSON.stringify(envelope), {
        onlyIf: { etagDoesNotMatch: "*" }, httpMetadata: { contentType: "application/json" },
      });
      if (stored !== null) return;
    }
    // Something was there before this write: it counts only when it is the same content.
    await readObject(env, principal, job, object);
  }));
  const failed = writes.find(write => write.status === "rejected");
  if (failed !== undefined) throw failed.reason;
  await authorizeReport(env, principal, job);
  await reportWrite(() => env.ACTIVITY.prepare(`UPDATE report_objects SET state='stored'
    WHERE account_id=? AND generation=? AND device_id=? AND source_domain=? AND job_id=? AND role=? AND part>=? AND part<=?
      AND state='writing' AND EXISTS(SELECT 1 FROM tenant_fences
        WHERE account_id=? AND generation=? AND state='active')`)
    .bind(...owner, role, from, through, principal.accountId, principal.generation).run());
}
export async function readReportPart(
  env: ReportEnv, principal: IngestPrincipal, job: ReportJob, role: "request" | "result", part: number,
) {
  const [allowed, found] = await Promise.allSettled([authorizeReport(env, principal, job), env.ACTIVITY.prepare(`SELECT * FROM report_objects
    WHERE account_id=? AND generation=? AND device_id=? AND source_domain=? AND job_id=? AND role=? AND part=?
      AND state IN ('stored','committed')`)
    .bind(...identity(principal, job, role, part)).first()]);
  if (allowed.status === "rejected") throw allowed.reason;
  if (found.status === "rejected") throw found.reason;
  const raw = found.value;
  if (raw === null) throw new ReportError("report_integrity");
  const object = objectSchema.parse(raw), bytes = await readObject(env, principal, job, object);
  await authorizeReport(env, principal, job);
  return { bytes, index: part, hash: object.plaintext_hash };
}
export async function writeReportDocument(
  env: ReportEnv, principal: IngestPrincipal, job: ReportJob, role: "request" | "result", bytes: Uint8Array,
) {
  const parts = Array.from({ length: Math.ceil(bytes.length / REPORT_PART_BYTES) }, (_, part) =>
    bytes.subarray(part * REPORT_PART_BYTES, (part + 1) * REPORT_PART_BYTES));
  for (let from = 0; from < parts.length; from += WRITE_PARTS) {
    await writeReportParts(env, principal, job, role, from, parts.slice(from, from + WRITE_PARTS));
  }
  return { parts: parts.length, bytes: bytes.length, hash: await contentDigest(bytes) };
}
export async function readReportRequest(env: ReportEnv, principal: IngestPrincipal, job: ReportJob) {
  const bytes = new Uint8Array(job.request_bytes);
  let offset = 0;
  for (let part = 0; part < job.request_chunks; part++) {
    const value = await readReportPart(env, principal, job, "request", part);
    bytes.set(value.bytes, offset);
    offset += value.bytes.length;
  }
  if (offset !== bytes.length) throw new ReportError("report_integrity");
  return bytes;
}
export async function sweepReports(env: ReportEnv, now = Date.now(), limit = 100) {
  const bounded = z.number().int().min(1).max(1000).parse(limit);
  const rows = z.array(z.object({ object_key: z.string() })).parse((await env.ACTIVITY.prepare(
    `SELECT o.object_key FROM report_objects o LEFT JOIN tenant_fences f ON f.account_id=o.account_id
      AND f.generation=o.generation WHERE o.expires_at<=? OR f.state IS NULL OR f.state<>'active'
      ORDER BY o.purge_order,o.object_key LIMIT ?`,
  ).bind(now, bounded).all()).results);
  for (const row of rows) {
    await env.ACTIVITY.prepare(`UPDATE report_objects SET state='purging',
      purge_order=(SELECT COALESCE(max(purge_order),0)+1 FROM report_objects) WHERE object_key=?`)
      .bind(row.object_key).run();
    await env.ACTIVITY_RAW.delete(row.object_key);
    await env.ACTIVITY.prepare("UPDATE report_objects SET state='purged' WHERE object_key=?")
      .bind(row.object_key).run();
  }
  return { scanned: rows.length };
}
