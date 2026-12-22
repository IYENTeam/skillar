// SPDX-License-Identifier: AGPL-3.0-only
import type { Discovery, DiscoveryRef } from "../../../shared/search/discovery.ts";

export function inlineRequiredEnabled(origin: string, issuer: string, configured: string | undefined, connection: string) {
  return origin === "https://dev.skillar.sh" && issuer === origin && configured === connection;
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
  const privateRefs = required_bodies.filter(ref => ref.uri.startsWith("skill://private/"));
  const allowed = privateRefs.length === 0 || await canReleasePrivate(privateRefs).catch(() => false);
  signal.throwIfAborted();
  if (!allowed) return original;
  return required_bodies.length ? reply({ ...body, required_bodies }) : original;
}
