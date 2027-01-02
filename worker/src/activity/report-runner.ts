import { ANALYSIS_VERSION, reportReferenceSchema } from "../../../shared/activity-query.ts";
import type { ReportRequest } from "../../../shared/activity-query.ts";
import { AnalysisReportError } from "../../../shared/activity-reports.ts";
import { contentDigest } from "./content-db.ts";
import { withEventSessions } from "./report-event-sessions.ts";
import { executeReport } from "./report-execute.ts";
import { keptInput } from "./report-kept.ts";
import { readReportRequest } from "./report-objects.ts";
import { writeReportResult } from "./report-result.ts";
import { inputBatchExpiry, loadFactRows, MAX_CALLS } from "./report-source.ts";
import {
  boundReportExpiry, claimReports, completeReport, failReport, leaseKeeper, loadReport, releaseReport,
  revisionOf, verifyRequest,
} from "./report-store.ts";
import { ReportError, reportPrincipal } from "./report-types.ts";
import type { ReportEnv, ReportJob, ReportParams } from "./report-types.ts";
import { readRuntimeContext } from "./runtime-api.ts";
import { findRuntime, runtimeCommit } from "./runtime-store.ts";
import { loadScreenRows } from "./skill-screen-state.ts";
import type { IngestPrincipal } from "./types.ts";

/** Known reasons end a report; anything else is worth another attempt. */
const reasonOf = (error: unknown) => error instanceof AnalysisReportError ||
  (error instanceof ReportError && error.status !== 503) ? error.code : null;

/** No Oracle or VM binding is consulted. One source revision completes entirely in the core Worker. */
export async function runReport(env: ReportEnv, params: ReportParams) {
  const principal = reportPrincipal(params), reference = reportReferenceSchema.parse({
    deviceId: params.deviceId, sourceDomain: params.sourceDomain, generation: params.generation, jobId: params.jobId,
  });
  const ended = (job: ReportJob) => job.state === "complete" || job.state === "failed" ?
    { jobId: job.job_id, state: job.state, ...(job.error_code === null ? {} : { error: job.error_code }) } : null;
  const job = await loadReport(env, principal, reference), before = ended(job);
  if (before !== null) return before;
  const claimed = await claimReports(env, principal, job);
  if (claimed.length > 0) await runClaimed(env, principal, claimed);
  return ended(await loadReport(env, principal, reference)) ?? { jobId: job.job_id, state: "waiting" };
}

/** Every claimed report has the same scope, source revision and runtime context, so one pass over the source serves all. */
async function runClaimed(env: ReportEnv, principal: IngestPrincipal, claimed: readonly ReportJob[]) {
  let open = [...claimed];
  const close = (job: ReportJob) => { open = open.filter(item => item !== job); };
  const budget = { left: MAX_CALLS }, keep = leaseKeeper(env, principal, budget), progress = () => keep(open);
  /** A reason that concerns one report must not end the others. */
  const each = async (jobs: readonly ReportJob[], action: (job: ReportJob) => Promise<void>) => {
    for (const job of jobs) {
      try { await action(job); } catch (error) {
        const reason = reasonOf(error);
        if (reason === null) throw error;
        await failReport(env, principal, job, reason);
        close(job);
      }
    }
  };
  try {
    const requests = new Map<ReportJob, ReportRequest>();
    const documents = new Map(open.map(job => [job, readReportRequest(env, principal, job)]));
    await Promise.allSettled(documents.values());
    await each(open, async job => {
      if (job.analysis_version !== ANALYSIS_VERSION) throw new ReportError("analysis_version");
      requests.set(job, await verifyRequest(await documents.get(job)!, job));
    });
    const [first] = open, request = first && requests.get(first);
    if (first === undefined || request === undefined) return;
    const runtimeRow = await findRuntime(env.ACTIVITY, principal, first.source_domain, first.input_runtime_sequence);
    if (runtimeRow === null) throw new ReportError("source_gap");
    const commit = runtimeCommit(runtimeRow);
    const runtimeExpiry = await inputBatchExpiry(env, principal, first.source_domain,
      commit.batchId, commit.consentVersion, true);
    // The runtime context follows every pinned batch, so nothing older can still be kept.
    if (runtimeExpiry <= Date.now()) throw new ReportError("report_expired", 410);
    const runtime = await readRuntimeContext(env, principal, {
      sourceDomain: first.source_domain, sequence: first.input_runtime_sequence,
    });
    if (runtime.sourceSequence !== first.input_sequence || runtime.sourceCut !== first.input_cut ||
        runtime.capturedAtMs !== first.input_runtime_captured_at) throw new ReportError("source_gap");
    const asOf = Math.min(...open.map(job => job.created_at));
    // The skill screen has rows of its own and does not wait for the source. A text filter needs the texts, which they lack.
    const screens = open.filter(job => {
      const query = requests.get(job)?.query;
      return query?.kind === "skill-screen" && query.filter.q === undefined;
    });
    const kept = screens.length === 0 ? null :
      await loadScreenRows(env, principal, request, revisionOf(first), asOf, budget, progress);
    if (kept !== null) await finish(screens, kept);
    if (open.length === 0) return;
    await finish(open, await loadFactRows(env, principal, request, open.map(job => requests.get(job)!.query),
      revisionOf(first), asOf, budget, progress));
    async function finish(jobs: readonly ReportJob[], snapshot: NonNullable<typeof kept> | Awaited<ReturnType<typeof loadFactRows>>) {
      await each(jobs, async claim => {
        const own = requests.get(claim);
        if (own === undefined) throw new ReportError("report_integrity");
        await keep(open, true);
        const rows = snapshot.rows(own.query);
        const input = keptInput(own, snapshot.history ? rows : withEventSessions(own.query, rows),
          snapshot.expiredThroughMs, runtime);
        const job = await boundReportExpiry(env, principal, claim, Math.min(snapshot.expiresAt, runtimeExpiry));
        const payload = executeReport(own, input.rows, runtime.context, job.created_at);
        const document = {
          generatedAt: job.created_at,
          inputRevision: { ...revisionOf(job), runtimeSequence: job.input_runtime_sequence },
          analysisVersion: job.analysis_version,
          coverage: input.expired ? { ...snapshot.coverage, complete: false, expired: true } : snapshot.coverage,
          sourceCapturedAt: job.input_runtime_captured_at, sourceReceivedAt: runtime.receivedAtMs, pending: false, payload,
        };
        let result;
        try { result = await writeReportResult(env, principal, job, document, budget, progress); } catch (error) {
          if (claimed.length === 1 || !(error instanceof ReportError) || error.code !== "report_pressure") throw error;
          // The other reports of this run used a part of the calls. After this attempt it runs alone, with all of them.
          await releaseReport(env, principal, claim);
          close(claim);
          return;
        }
        await completeReport(env, principal, job, result);
        close(claim);
      });
    }
  } catch (error) {
    const reason = reasonOf(error);
    if (reason !== null) {
      for (const job of open) await failReport(env, principal, job, reason);
      return;
    }
    // Only names and codes: a message may contain query or source text.
    const limited = error instanceof Error && /too many (api|sub)\s?requests/i.test(error.message);
    console.error("report failed", JSON.stringify({
      jobIds: open.map(job => job.job_id), attempt: open[0]?.lease_fence, limited, error: error instanceof Error ? error.name : "unknown",
      code: error instanceof Error && "code" in error ? error.code : undefined,
    }));
    // After the platform's call limit no further call can succeed, neither here nor in a retry: statusOf stores the reason.
    if (limited) throw new ReportError("report_pressure");
    for (const job of open) await releaseReport(env, principal, job);
    // Workflow retries must never persist exception messages containing query or source text.
    throw new Error("report_processing_unavailable");
  }
}
export async function reportInstanceId(params: ReportParams) {
  return contentDigest(new TextEncoder().encode(JSON.stringify([
    params.accountId, params.generation, params.deviceId, params.sourceDomain, params.jobId,
  ])));
}
