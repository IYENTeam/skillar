import { z } from "zod";
import { reportScopeSchema } from "../../../shared/activity-query.ts";
import type { ReportScope } from "../../../shared/activity-query.ts";
import { accountIdSchema } from "../../../shared/activity-schema.ts";
import { readBatches } from "./report-batches.ts";
import type { Batch, BatchRange } from "./report-batches.ts";
import { ReportError, reportPrincipal } from "./report-types.ts";
import type { ReportEnv } from "./report-types.ts";
import type { IngestPrincipal } from "./types.ts";

/**
 * Cloudflare allows six connections per incoming request and counts calls over a service binding into the caller's six.
 * A request to a Durable Object is an incoming request of its own, so a long range is read by several objects.
 * They store nothing and use the class of the account hub under names no account has: no binding or class is added.
 */
export const RANGE_URL = "https://hub.internal/read-batches";
const inputSchema = z.strictObject({
  accountId: accountIdSchema, scope: reportScopeSchema, reader: z.number().int().nonnegative(),
  range: z.strictObject({
    sequence: z.number().int().nonnegative(), through: z.number().int().positive(), journalThrough: z.number().int().nonnegative().nullable(),
  }),
});
type RangeInput = z.infer<typeof inputSchema>;
const readerName = ({ accountId, scope, reader }: RangeInput) =>
  JSON.stringify(["report-reader", accountId, scope.generation, scope.deviceId, scope.sourceDomain, reader]);
/** Reasons a reader may report. Everything else is only "failed" to the run, which checks consent and fence itself. */
const endSchema = z.union([z.strictObject({ done: z.literal(true) }),
  z.strictObject({ failed: z.enum(["source_gap", "report_busy", "other"]) })]);

/** Ask one reader for a range. The result is parsed when it is applied, so waiting ranges stay as text. */
export async function openRange(
  env: ReportEnv, principal: IngestPrincipal, scope: ReportScope, { sequence, through, journalThrough }: BatchRange, reader: number,
  signal: AbortSignal, progress: () => Promise<void>,
): Promise<() => Generator<Batch>> {
  if (env.ACCOUNT_HUB === undefined) throw new ReportError("report_unavailable", 503);
  const input: RangeInput = { accountId: principal.accountId, scope, reader, range: { sequence, through, journalThrough } };
  const response = await env.ACCOUNT_HUB.get(env.ACCOUNT_HUB.idFromName(readerName(input)))
    .fetch(RANGE_URL, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(input), signal });
  if (!response.ok || response.body === null) throw new ReportError("report_unavailable", 503);
  const decoder = new TextDecoder("utf-8", { fatal: true }), body = response.body.getReader();
  let text = "";
  for (let part = await body.read(); !part.done; part = await body.read()) {
    text += decoder.decode(part.value, { stream: true });
    await progress();
  }
  const lines = (text + decoder.decode()).split("\n"), end = endSchema.safeParse(JSON.parse(lines.pop() || "null"));
  // A stream that broke off has no last line.
  if (!end.success) throw new ReportError("report_unavailable", 503);
  if ("failed" in end.data) {
    throw end.data.failed === "source_gap" ? new ReportError("source_gap") : new ReportError("report_busy", 503);
  }
  return function* () { for (const line of lines) yield JSON.parse(line) as Batch; };
}

/** The reader. Null for any other request of the hub. */
export async function rangeRequest(request: Request, env: ReportEnv, ctx: DurableObjectState): Promise<Response | null> {
  if (request.url !== RANGE_URL || request.method !== "POST") return null;
  const input = inputSchema.safeParse(await request.json());
  if (!input.success || env.ACCOUNT_HUB?.idFromName(readerName(input.data)).equals(ctx.id) !== true) {
    return new Response(null, { status: 403 });
  }
  const { accountId, scope, range } = input.data;
  const { readable, writable } = new TransformStream<Uint8Array, Uint8Array>(), writer = writable.getWriter();
  const encoder = new TextEncoder();
  // The response starts at once: until its headers arrive it takes one of the six connections of the run.
  ctx.waitUntil((async () => {
    let line = "", end: z.infer<typeof endSchema> = { done: true };
    try {
      await readBatches(env, reportPrincipal({ ...scope, accountId }), scope, range,
        batch => { line = JSON.stringify(batch); }, () => writer.write(encoder.encode(`${line}\n`)));
    } catch (error) {
      end = { failed: error instanceof ReportError && (error.code === "source_gap" || error.code === "report_busy") ? error.code : "other" };
    }
    await writer.write(encoder.encode(JSON.stringify(end)));
    await writer.close();
  })().catch(() => undefined)); // The run went away and closed the stream; there is nobody left to tell.
  return new Response(readable, { headers: { "content-type": "application/x-ndjson", "cache-control": "no-store" } });
}
