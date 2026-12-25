import { WorkflowEntrypoint } from "cloudflare:workers";
import type { WorkflowEvent, WorkflowStep } from "cloudflare:workers";
import { NonRetryableError } from "cloudflare:workflows";
import { reportReferenceSchema } from "../../../shared/activity-query.ts";
import { accountIdSchema } from "../../../shared/activity-schema.ts";
import { runReport } from "./report-runner.ts";
import { REPORT_RETRIES } from "./report-store.ts";
import { ReportError } from "./report-types.ts";
import type { ReportEnv, ReportParams } from "./report-types.ts";
import { ActivityLedgerError } from "./types.ts";
import { ContentConsentError } from "./content-consent.ts";
import { dispatchAccountEvents } from "./event-dispatch.ts";

const paramsSchema = reportReferenceSchema.unwrap().extend({ accountId: accountIdSchema });
export class ReportFlow extends WorkflowEntrypoint<ReportEnv, ReportParams> {
  async run(event: WorkflowEvent<ReportParams>, step: WorkflowStep) {
    const params = paramsSchema.parse(event.payload);
    for (;;) {
      const result = await this.attempt(params, step);
      // Thrown out here because an error thrown inside a step does not keep its message; statusOf reads and stores it.
      if (result.state === "unsaved") throw new Error(result.error);
      if (result.state !== "waiting") return result;
      // Another run answers this report from its own pass. Should that run die, its lease ends and this one takes over.
      await step.sleep("wait-for-shared-run", "5 seconds");
    }
  }
  private attempt(params: ReportParams, step: WorkflowStep) {
    // Step state contains only opaque identifiers and status. Raw inputs/results remain encrypted R2.
    return step.do("calculate-and-publish", {
      retries: { limit: REPORT_RETRIES, delay: "5 seconds", backoff: "exponential" }, timeout: "15 minutes",
    }, async () => {
      try {
        const result = await runReport(this.env, params);
        if (this.env.ACCOUNT_HUB !== undefined) {
          await dispatchAccountEvents({ ...this.env, ACCOUNT_HUB: this.env.ACCOUNT_HUB });
        }
        return result;
      } catch (error) {
        if (error instanceof ActivityLedgerError || error instanceof ContentConsentError) {
          throw new NonRetryableError(error.code);
        }
        // No call is left to store this reason, and repeating the same reads would only meet the same limit.
        if (error instanceof ReportError && error.code === "report_pressure") {
          return { jobId: params.jobId, state: "unsaved", error: error.code };
        }
        throw new Error("report_processing_unavailable");
      }
    });
  }
}
