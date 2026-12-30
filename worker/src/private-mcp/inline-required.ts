// SPDX-License-Identifier: AGPL-3.0-only
import type { Discovery, DiscoveryRef } from "../../../shared/search/discovery.ts";
import type { McpResourceEnv } from "./contracts.ts";
import { publicSkillPrefix } from "./public-catalog.ts";

export function inlineRequiredEnabled(origin: string, issuer: string, configured: string | undefined, connection: string) {
  return origin === "https://dev.skillar.sh" && issuer === origin && configured === connection;
}

type InlineEnv = Pick<McpResourceEnv, "PUBLIC_ORIGIN" | "MCP_INLINE_REQUIRED_DEV_CONNECTION" | "MCP_INLINE_TRIAL_DEV_CONNECTION">;
type Connection = { readonly issuer: string; readonly connectionId: string };

/** Fixes the trial connection's reply shape, so that turning bodies on or off changes nothing else. */
export function inlineTrialEnabled(env: InlineEnv, { issuer, connectionId }: Connection) {
  return inlineRequiredEnabled(env.PUBLIC_ORIGIN, issuer, env.MCP_INLINE_TRIAL_DEV_CONNECTION, connectionId);
}

/** The steps whose bodies go into the reply, or undefined to leave the reply as it is. */
export function inlineReadPlan(env: InlineEnv, connection: Connection, plan: Discovery | undefined,
  body: Record<string, unknown>): Discovery["read_plan"] | undefined {
  if (!inlineRequiredEnabled(env.PUBLIC_ORIGIN, connection.issuer, env.MCP_INLINE_REQUIRED_DEV_CONNECTION,
    connection.connectionId)) return undefined;
  if (plan !== undefined) return plan.read_plan;
  if (!inlineTrialEnabled(env, connection)) return undefined;
  // Without a plan the trial takes only the one skill the reply puts first; packs keep their own loading path.
  const first = (body.recommendation ?? (body.candidates as unknown[] | undefined)?.[0]) as
    (Partial<DiscoveryRef> & { invocation?: string }) | undefined;
  if (first?.uri === undefined || first.digest === undefined || first.invocation !== "automatic") return undefined;
  return [{ step_id: "step-first", before_action: "Start the task", required: [{ uri: first.uri, digest: first.digest }] }];
}

export const inlineSearchReplyMaxBytes = 48 * 1024;
const encoder = new TextEncoder();
const selectionDeadline = /^(?:before\s+)?(?:choos(?:e|ing)|select(?:ing)?)\b|(?:선택|선정|결정)(?:\s*(?:하기)?\s*전)?$/iu;

function reply(body: Record<string, unknown>) {
  return { content: [{ type: "text" as const, text: JSON.stringify(body) }], structuredContent: body };
}

export async function inlineRequiredReply(body: Record<string, unknown>, plan: Discovery["read_plan"],
  read: (ref: DiscoveryRef) => Promise<string | undefined>,
  canReleasePrivate: (refs: DiscoveryRef[]) => Promise<boolean>, signal: AbortSignal) {
  const original = reply(body);
  const fits = (value: ReturnType<typeof reply>) => encoder.encode(JSON.stringify(value)).length <= inlineSearchReplyMaxBytes;
  if (!fits(original)) return original;
  // Pack-only deadlines must still follow the existing pack loading path.
  const eligible = plan.filter(step => !step.pack);
  const prioritized = eligible.filter(step => selectionDeadline.test(step.before_action));
  const remaining = eligible.filter(step => !selectionDeadline.test(step.before_action));
  const refs = [...prioritized, ...remaining].flatMap(step => step.required)
    .filter(ref => ref.uri.endsWith("/SKILL.md")).slice(0, 2);
  const required_bodies: (DiscoveryRef & { text: string })[] = [];
  for (const ref of refs) {
    signal.throwIfAborted();
    const text = await read(ref).catch(() => undefined);
    signal.throwIfAborted();
    if (text && fits(reply({ ...body, required_bodies: [...required_bodies, { ...ref, text }] }))) {
      required_bodies.push({ ...ref, text });
    }
  }
  const privateRefs = required_bodies.filter(ref => !ref.uri.startsWith(publicSkillPrefix));
  const allowed = privateRefs.length === 0 || await canReleasePrivate(privateRefs).catch(() => false);
  signal.throwIfAborted();
  if (!allowed) return original;
  return required_bodies.length ? reply({ ...body, required_bodies }) : original;
}
