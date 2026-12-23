import { z } from "zod";
import { ActivityContractError, timestampSchema } from "./activity-schema.js";

const countingKindSchema = z.enum(["search", "load"]);
export type CountingKind = z.infer<typeof countingKindSchema>;
export const countingKindsSchema = z.array(countingKindSchema).min(1).max(2)
  .refine(kinds => new Set(kinds).size === kinds.length).readonly();

export const countingEventSchema = z.strictObject({
  kind: countingKindSchema,
  sessionRef: z.uuidv4().nullable(),
  ts: timestampSchema,
  textLength: z.number().int().nonnegative().nullable(),
}).readonly();

export function parseCountingEvent(input: unknown, kinds: readonly CountingKind[] | undefined) {
  const event = countingEventSchema.parse(input);
  if (!kinds?.includes(event.kind) || (event.kind === "load" && event.textLength !== null)) {
    throw new ActivityContractError("content_not_allowed");
  }
  return event;
}

export function selectCountingEvent(source: {
  readonly kind: unknown;
  readonly ts: unknown;
  readonly text_length?: unknown;
  readonly session_id?: unknown;
}, kinds: readonly CountingKind[] | undefined, sessionRefFor: (sessionId: string) => string) {
  const kind = countingKindSchema.safeParse(source.kind);
  if (!kind.success || !kinds?.includes(kind.data)) return null;
  const session = source.session_id;
  return parseCountingEvent({
    kind: kind.data,
    ts: source.ts,
    sessionRef: typeof session === "string" && session !== "" && session !== "unattributed"
      ? sessionRefFor(session) : null,
    textLength: kind.data === "search" ? source.text_length ?? null : null,
  }, kinds);
}
