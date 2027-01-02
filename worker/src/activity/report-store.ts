import {
  ANALYSIS_VERSION, reportReferenceSchema, reportRequestSchema, reportScopeOf, reportScopeSchema, sourceRevisionSchema,
} from "../../../shared/activity-query.ts";
import type { ReportReference, ReportRequest } from "../../../shared/activity-query.ts";
import { contentKinds } from "../../../shared/activity-schema.ts";
import { contentScope, currentContentConsent, readContentScope, requireContentConsent } from "./content-consent.ts";
import type { GrantedContentConsent } from "./content-consent.ts";
import { authorizeUpload } from "../../../shared/activity-consent.ts";
import { activeFence, contentDigest } from "./content-db.ts";
import { ReportError, reportIdentity, reportJobSchema } from "./report-types.ts";
import type { CallBudget, ReportEnv, ReportJob } from "./report-types.ts";
import { READ_WINDOW_MS } from "./report-source.ts";
import { ActivityLedgerError } from "./types.ts";
import type { IngestPrincipal } from "./types.ts";

export const REPORT_PART_BYTES = 128 * 1024;
/** Renewed while a run makes progress, so the reports of a run that died are taken over soon. */
const LEASE_MS = 2 * 60_000;
/** Retries of one Workflow step, after its first attempt. */
export const REPORT_RETRIES = 5;
/**
 * A run that dies without a word leaves its report to a new step, whose retries count from zero. Only the claims tell how
 * often a report was tried: once beside others, then every attempt of a step alone.
 */
const MAX_CLAIMS = 1 + 1 + REPORT_RETRIES;
/** Reports answered from one pass over the source. A page asks for five. */
const GROUP_MAX = 12;
/** How long a run waits for reports of the same page that are still being written down. */
const GATHER_MS = 3_000;
type RuntimeInput = { readonly sequence: number; readonly sourceSequence: number; readonly sourceCut: number; readonly capturedAtMs: number };
const sameInput = `account_id=? AND generation=? AND device_id=? AND source_domain=? AND scope_json=?
  AND input_sequence=? AND input_cut=? AND input_runtime_sequence=? AND analysis_version=?`;
const encoder = new TextEncoder();
export const referenceOf = (job: ReportJob) => reportReferenceSchema.parse({
  deviceId: job.device_id, sourceDomain: job.source_domain, generation: job.generation, jobId: job.job_id,
});
export const revisionOf = (job: ReportJob) => ({
  sequence: job.input_sequence, journalThrough: job.input_cut,
});
export async function reportWrite<T>(action: () => Promise<T>): Promise<T> {
  try { return await action(); } catch (error) {
    if (error instanceof Error) {
      if (error.message.includes("tenant_fenced")) throw new ActivityLedgerError("tenant_fenced");
      for (const code of ["report_conflict", "report_integrity"] as const) {
        if (error.message.includes(code)) throw new ReportError(code);
      }
    }
    throw error;
  }
}
export async function sourceRevision(env: ReportEnv, principal: IngestPrincipal, sourceDomain: string) {
  await activeFence(env.ACTIVITY, principal);
  const row = await env.ACTIVITY.prepare(`SELECT sequence,journal_through AS journalThrough
    FROM device_streams WHERE account_id=? AND generation=? AND device_id=? AND source_domain=?`)
    .bind(principal.accountId, principal.generation, principal.deviceId, sourceDomain).first();
  if (row === null) throw new ReportError("source_missing", 404);
  return sourceRevisionSchema.parse(row);
}
export async function authorizeReport(env: ReportEnv, principal: IngestPrincipal, job: ReportJob) {
  reportIdentity(principal, referenceOf(job));
  const [consent, fence] = await Promise.allSettled([currentContentConsent(env.ACCOUNTS, principal, principal), activeFence(env.ACTIVITY, principal)]);
  return checkReport(job, consent, fence);
}
/** The two databases are asked at the same time; the account comes first, then the report, then the consent. */
function checkReport(job: ReportJob, consent: PromiseSettledResult<GrantedContentConsent>, fence: PromiseSettledResult<void>) {
  if (fence.status === "rejected") throw fence.reason;
  if (job.expires_at <= Date.now()) throw new ReportError("report_expired", 410);
  if (consent.status === "rejected") throw consent.reason;
  const scope = contentScope(reportScopeSchema.parse(JSON.parse(job.scope_json)), contentKinds);
  authorizeUpload(consent.value, readContentScope(consent.value, scope));
  return consent.value;
}
export async function loadReport(env: ReportEnv, principal: IngestPrincipal, input: unknown) {
  const reference = reportReferenceSchema.parse(input);
  const identity = reportIdentity(principal, reference);
  const [consent, fence, row] = await Promise.allSettled([
    currentContentConsent(env.ACCOUNTS, principal, principal), activeFence(env.ACTIVITY, principal),
    env.ACTIVITY.prepare(`SELECT * FROM report_jobs
      WHERE account_id=? AND generation=? AND device_id=? AND source_domain=? AND job_id=?`)
      .bind(...identity).first()]);
  if (fence.status === "rejected") throw fence.reason;
  if (row.status === "rejected") throw row.reason;
  if (row.value === null) throw new ReportError("report_missing", 404);
  const job = reportJobSchema.parse(row.value);
  checkReport(job, consent, fence);
  return job;
}
/**
 * A report of the same query over the same data that is waiting, running or complete. The scope holds the consent version
 * and range. The stored hash covers query, time zone and scope, so an equal hash is an equal request. The caller has
 * checked the current consent; reading the job checks fence, consent and expiry again.
 * A result that holds a record inside the read window is not reused: the session list and overview already leave it out.
 */
export async function findSameReport(
  env: ReportEnv, principal: IngestPrincipal, request: ReportRequest, runtime: RuntimeInput,
): Promise<ReportJob | null> {
  const encode = (requestId: string) => encoder.encode(JSON.stringify({ ...request, requestId }));
  const rows = (await env.ACTIVITY.prepare(`SELECT * FROM report_jobs WHERE ${sameInput}
      AND request_bytes=? AND state IN ('queued','running','complete') AND expires_at>?
    ORDER BY state='complete' DESC,created_at DESC LIMIT 100`)
    .bind(principal.accountId, principal.generation, principal.deviceId, request.sourceDomain,
      JSON.stringify(reportScopeOf(request)), runtime.sourceSequence, runtime.sourceCut, runtime.sequence, ANALYSIS_VERSION,
      encode(request.requestId).length, Date.now() + READ_WINDOW_MS).all()).results;
  for (const row of rows) {
    const job = reportJobSchema.parse(row);
    if (await contentDigest(encode(job.job_id)) === job.request_hash) return loadReport(env, principal, referenceOf(job));
  }
  return null;
}
/** Intent precedes encrypted R2. Duplicate request IDs retain the first pinned revision. */
export async function prepareReport(
  env: ReportEnv, principal: IngestPrincipal, input: unknown,
  runtime: RuntimeInput,
) {
  const request = reportRequestSchema.parse(input);
  const reference = reportReferenceSchema.parse({
    deviceId: request.deviceId, sourceDomain: request.sourceDomain,
    generation: request.generation, jobId: request.requestId,
  });
  const identity = reportIdentity(principal, reference);
  await activeFence(env.ACTIVITY, principal);
  const consent = await requireContentConsent(env.ACCOUNTS, principal, contentScope(request, contentKinds));
  // Validate timezone even for a query without a current time-cell filter.
  new Intl.DateTimeFormat("en-US", { timeZone: request.tz });
  const bytes = encoder.encode(JSON.stringify(request));
  const hash = await contentDigest(bytes);
  const existing = await env.ACTIVITY.prepare(`SELECT * FROM report_jobs
    WHERE account_id=? AND generation=? AND device_id=? AND source_domain=? AND job_id=?`)
    .bind(...identity).first();
  if (existing === null) {
    const revision = await sourceRevision(env, principal, request.sourceDomain);
    if (runtime.sourceSequence > revision.sequence || runtime.sourceCut > revision.journalThrough) {
      throw new ReportError("source_gap");
    }
    const now = Date.now(), days = Math.min(consent.retention.contentDays, consent.retention.projectionDays);
    const expires = Math.min(8_640_000_000_000_000, now + days * 86_400_000);
    await reportWrite(() => env.ACTIVITY.prepare(`INSERT INTO report_jobs
      (account_id,generation,device_id,source_domain,job_id,request_hash,scope_json,request_bytes,request_chunks,
        input_sequence,input_cut,input_runtime_sequence,input_runtime_captured_at,analysis_version,state,created_at,expires_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,'preparing',?,?)
      ON CONFLICT(account_id,generation,device_id,source_domain,job_id) DO NOTHING`)
      .bind(...identity, hash, JSON.stringify(reportScopeOf(request)), bytes.length,
        Math.ceil(bytes.length / REPORT_PART_BYTES), runtime.sourceSequence, runtime.sourceCut,
        runtime.sequence, runtime.capturedAtMs, ANALYSIS_VERSION, now, expires).run());
  }
  const job = await loadReport(env, principal, reference);
  if (job.request_hash !== hash || job.request_bytes !== bytes.length) throw new ReportError("report_conflict");
  return { request, job, bytes };
}
export async function queueReport(env: ReportEnv, principal: IngestPrincipal, job: ReportJob) {
  await authorizeReport(env, principal, job);
  await reportWrite(() => env.ACTIVITY.prepare(`UPDATE report_jobs SET state='queued'
    WHERE account_id=? AND generation=? AND device_id=? AND source_domain=? AND job_id=? AND state='preparing'`)
    .bind(...reportIdentity(principal, referenceOf(job))).run());
}
/**
 * Take this report and every other waiting one over the same data in one statement, so that only one run reads the source.
 * Empty when another run holds this report. After a failed attempt a report runs alone: one that cannot be
 * finished must not keep the others from finishing. A report that used up its claims fails here, before anything is read.
 */
export async function claimReports(env: ReportEnv, principal: IngestPrincipal, job: ReportJob): Promise<ReportJob[]> {
  await authorizeReport(env, principal, job);
  const input = [principal.accountId, principal.generation, principal.deviceId, job.source_domain, job.scope_json,
    job.input_sequence, job.input_cut, job.input_runtime_sequence, job.analysis_version];
  if (job.lease_fence === 0) {
    for (const until = Date.now() + GATHER_MS; Date.now() < until;) {
      const preparing = await env.ACTIVITY.prepare(`SELECT 1 FROM report_jobs WHERE ${sameInput}
        AND state='preparing' AND created_at>? LIMIT 1`).bind(...input, Date.now() - GATHER_MS).first();
      if (preparing === null) break;
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  }
  const now = Date.now();
  const [, rows] = await reportWrite(() => env.ACTIVITY.batch([env.ACTIVITY.prepare(`UPDATE report_jobs
    SET state='failed',error_code='report_processing_unavailable',lease_until=0
    WHERE ${sameInput} AND state IN ('queued','running') AND lease_until<=? AND lease_fence>=${MAX_CLAIMS}`)
    .bind(...input, now), env.ACTIVITY.prepare(`UPDATE report_jobs
    SET state='running',lease_fence=lease_fence+1,lease_until=?
    WHERE account_id=? AND generation=? AND device_id=? AND source_domain=? AND job_id IN (
      SELECT job_id FROM report_jobs WHERE ${sameInput} AND state IN ('queued','running') AND lease_until<=? AND expires_at>?
        AND (job_id=? OR (lease_fence=0 AND ?=0))
      ORDER BY job_id=? DESC,created_at,job_id LIMIT ${GROUP_MAX}) RETURNING *`)
    .bind(now + LEASE_MS, ...input.slice(0, 4), ...input, now, now, job.job_id, job.lease_fence, job.job_id)]));
  return (rows?.results ?? []).map(row => reportJobSchema.parse(row));
}
/**
 * Keep the claimed reports while the run makes progress; a run that lost one must not go on. A lost lease is always
 * 503: it says nothing about the report, so the report gets another attempt instead of this as its reason to fail.
 */
export function leaseKeeper(env: ReportEnv, principal: IngestPrincipal, budget: CallBudget) {
  let renewed = Date.now();
  return async (jobs: readonly ReportJob[], force = false) => {
    const now = Date.now();
    if (jobs.length === 0 || (!force && now - renewed < LEASE_MS / 4)) return;
    budget.left -= jobs.length;
    // Set before the wait: ranges that arrive meanwhile must not renew once more each.
    const before = renewed;
    renewed = now;
    const results = await reportWrite(() => env.ACTIVITY.batch(jobs.map(job => env.ACTIVITY.prepare(`UPDATE report_jobs
      SET lease_until=? WHERE account_id=? AND generation=? AND device_id=? AND source_domain=? AND job_id=?
        AND state='running' AND lease_fence=? AND lease_until>?`)
      .bind(now + LEASE_MS, ...reportIdentity(principal, referenceOf(job)), job.lease_fence, now))));
    // 503: the reports still held go back for another attempt instead of failing with the lost one.
    if (results.some(result => result.meta.changes !== 1)) {
      renewed = before;
      throw new ReportError("report_fenced", 503);
    }
  };
}
export async function failReport(env: ReportEnv, principal: IngestPrincipal, job: ReportJob, code: string) {
  await reportWrite(() => env.ACTIVITY.prepare(`UPDATE report_jobs SET state='failed',error_code=?,lease_until=0
    WHERE account_id=? AND generation=? AND device_id=? AND source_domain=? AND job_id=?
      AND state='running' AND lease_fence=?`)
    .bind(code, ...reportIdentity(principal, referenceOf(job)), job.lease_fence).run());
}
export async function releaseReport(env: ReportEnv, principal: IngestPrincipal, job: ReportJob) {
  await reportWrite(() => env.ACTIVITY.prepare(`UPDATE report_jobs SET lease_until=0
    WHERE account_id=? AND generation=? AND device_id=? AND source_domain=? AND job_id=?
      AND state='running' AND lease_fence=?`)
    .bind(...reportIdentity(principal, referenceOf(job)), job.lease_fence).run());
}
export async function boundReportExpiry(
  env: ReportEnv, principal: IngestPrincipal, job: ReportJob, inputExpires: number,
) {
  const expires = Math.min(job.expires_at, inputExpires);
  if (expires <= Date.now()) throw new ReportError("report_expired", 410);
  const id = reportIdentity(principal, referenceOf(job));
  const results = await reportWrite(() => env.ACTIVITY.batch([
    env.ACTIVITY.prepare(`UPDATE report_jobs SET expires_at=?
      WHERE account_id=? AND generation=? AND device_id=? AND source_domain=? AND job_id=?
        AND state='running' AND lease_fence=? AND lease_until>?`)
      .bind(expires, ...id, job.lease_fence, Date.now()),
    env.ACTIVITY.prepare(`UPDATE report_objects SET expires_at=min(expires_at,?)
      WHERE account_id=? AND generation=? AND device_id=? AND source_domain=? AND job_id=?
        AND EXISTS(SELECT 1 FROM report_jobs j WHERE j.account_id=report_objects.account_id
          AND j.generation=report_objects.generation AND j.device_id=report_objects.device_id
          AND j.source_domain=report_objects.source_domain AND j.job_id=report_objects.job_id
          AND j.state='running' AND j.lease_fence=? AND j.lease_until>?)`)
      .bind(expires, ...id, job.lease_fence, Date.now()),
  ]));
  if (results[0]?.meta.changes !== 1) throw new ReportError("report_fenced", 503);
  return { ...job, expires_at: expires };
}
export async function completeReport(
  env: ReportEnv, principal: IngestPrincipal, job: ReportJob,
  result: { readonly parts: number; readonly bytes: number; readonly hash: string },
) {
  await authorizeReport(env, principal, job);
  const row = await reportWrite(() => env.ACTIVITY.prepare(`UPDATE report_jobs
    SET state='complete',result_chunks=?,result_bytes=?,result_hash=?,lease_until=0
    WHERE account_id=? AND generation=? AND device_id=? AND source_domain=? AND job_id=?
      AND state='running' AND lease_fence=? AND lease_until>? RETURNING *`)
    .bind(result.parts, result.bytes, result.hash, ...reportIdentity(principal, referenceOf(job)),
      job.lease_fence, Date.now()).first());
  if (row === null) throw new ReportError("report_fenced", 503);
  return reportJobSchema.parse(row);
}
export async function verifyRequest(bytes: Uint8Array, job: ReportJob): Promise<ReportRequest> {
  if (bytes.length !== job.request_bytes || await contentDigest(bytes) !== job.request_hash) {
    throw new ReportError("report_integrity");
  }
  const request = reportRequestSchema.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
  if (request.requestId !== job.job_id ||
      JSON.stringify(reportScopeOf(request)) !== job.scope_json) throw new ReportError("report_integrity");
  return request;
}
