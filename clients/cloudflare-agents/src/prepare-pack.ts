// SPDX-License-Identifier: AGPL-3.0-only
const packUri = /^pack:\/\/private\/[a-z0-9]+(?:-[a-z0-9]+)*$/;
const skillUri = /^skill:\/\/private\/[^/]+\/(?:[a-f0-9]{64}|sha256-[a-f0-9]{64}\/[^/]+)\/SKILL\.md$/;
const digestFormat = /^[a-f0-9]{64}$/;
const phases = ["scope", "investigate", "verify", "handoff", "explain"];
export type PackRef = { uri: string; digest: string };
const record = (value: unknown) => value && typeof value === "object" ? value as Record<string, unknown> : undefined;

export function pinnedPackRefs(refs: unknown): PackRef[] {
  if (!Array.isArray(refs) || refs.length < 1 || refs.length > 8) throw new Error("Invalid pack references");
  return refs.map(value => {
    const ref = record(value);
    if (typeof ref?.uri !== "string" || !packUri.test(ref.uri) ||
        typeof ref.digest !== "string" || !digestFormat.test(ref.digest)) throw new Error("Invalid pack reference");
    return { uri: ref.uri, digest: ref.digest };
  });
}

export async function preparePack(
  pinned: PackRef[],
  load: (refs: PackRef[]) => Promise<unknown>,
  read: (uri: string) => Promise<unknown>,
) {
  const result = record(await load(pinned));
  const body = record(result?.structuredContent);
  if (!body || result?.isError) throw new Error("Pack could not be loaded");
  const packs = body.packs;
  if (!Array.isArray(packs) || packs.length !== pinned.length ||
      !pinned.every((ref, index) => record(packs[index])?.uri === ref.uri &&
        record(packs[index])?.digest === ref.digest)) throw new Error("Pack version mismatch");
  if (!Array.isArray(body.members) || body.members.length < 3 || body.members.length > 512) throw new Error("Invalid composition");
  const members = body.members.map(value => {
    const member = record(value);
    if (typeof member?.uri !== "string" || !skillUri.test(member.uri) ||
        typeof member.phase !== "string" || !phases.includes(member.phase) ||
        typeof member.required !== "boolean" || !Array.isArray(member.requirements) || !member.requirements.length) {
      throw new Error("Invalid member");
    }
    // This example has no condition evaluator. Do not silently skip applicability conditions.
    if (member.requirements.some(requirement => !["required", "when_requested"].includes(String(record(requirement)?.selection))) ||
        (member.required && member.invocation !== "automatic")) throw new Error("Member conditions need confirmation");
    return { uri: member.uri, phase: member.phase, requirements: member.requirements, required: member.required };
  });
  const staged = [];
  for (const { required, ...member } of members) {
    if (!required) continue; // This search form has no explicit member request.
    const resource = record(await read(member.uri));
    if (!Array.isArray(resource?.contents) || !resource.contents.some(content =>
      record(content)?.uri === member.uri && typeof record(content)?.text === "string")) throw new Error("Member could not be read");
    staged.push({ ...member, resource });
  }
  return staged;
}
