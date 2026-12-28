// SPDX-License-Identifier: AGPL-3.0-only
type Ref = { uri: string; digest: string };
export type PlanStep = { step_id: string; before_action: string; required: Ref[]; pack?: Ref };
export type PlanSkill = Ref & { invocation: "automatic" | "explicit" };

/** Reads the skills of a set in read-plan order. Any failed read throws, so nothing is applied. */
export async function readPlan<T>(steps: PlanStep[], skills: PlanSkill[], read: (uri: string) => Promise<T>) {
  const out = [];
  for (const { step_id, before_action, required, pack } of steps) {
    const resources: T[] = [];
    const needsRequest: string[] = [];
    // Pack members were already read by load_pack.
    for (const { uri, digest } of pack ? [] : required) {
      const skill = skills.find(item => item.uri === uri && item.digest === digest);
      if (!skill || !/^skill:\/\/(public|private)\/.+\/SKILL\.md$/.test(uri)) throw new Error("Invalid read plan");
      if (skill.invocation === "explicit") needsRequest.push(uri);
      else resources.push(await read(uri));
    }
    out.push({ step_id, before_action, resources, needs_explicit_request: needsRequest });
  }
  return out;
}
