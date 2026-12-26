import type { PrivatePackLoadResult } from "../private-packs.js";

export const DISCOVERY_VERSION_KEY = "sh.skillar/discovery-version";

export type DiscoveryRef = { uri: string; digest: string };
type PackRequirement = Pick<PrivatePackLoadResult["members"][number]["requirements"][number], "phase" | "selection" | "when">;
type PackRule = DiscoveryRef & Omit<PackRequirement, "phase"> & { before_task_action?: string };
type ReadStep = { step_id: string; before_action: string; required: DiscoveryRef[];
  pack?: DiscoveryRef; phase?: PackRequirement["phase"]; pack_rules?: PackRule[] };

/** Server-side plan with every accessible candidate per need. Never sent to the requesting agent. */
export type DiscoveryDraft = {
  version: 1;
  axes: { id: string; candidates: DiscoveryRef[] }[];
  read_plan: ReadStep[];
};

/** What the requesting agent receives: `axes` only refer into the read plan; an empty list marks an unmatched need. */
export type Discovery = {
  version: 1;
  axes: { id: string; required: DiscoveryRef[] }[];
  read_plan: ReadStep[];
};

export type PlanDetail = { invocation: "automatic" | "explicit"; reason?: string };

export type PlanRecommendation =
  | ({ kind: "skill"; invocation: PlanDetail["invocation"]; reason: string } & DiscoveryRef)
  | { kind: "pack"; packs: DiscoveryRef[]; reason: string }
  | { kind: "set"; packs?: DiscoveryRef[]; skills: (DiscoveryRef & { invocation: PlanDetail["invocation"] })[]; reason: string };

const refKey = ({ uri, digest }: DiscoveryRef) => JSON.stringify([uri, digest]);

type Selection = {
  axes: { id: string; candidates: number[] }[];
  read_plan: { before_action: string; required: number[] }[];
};

export const discoveryPrompt = `Return only JSON with three keys:
- ranked: [{"id":candidate ID,"reason":"one short reason"}] ranked for the next action; [] if none match. Do not quote the input.
- axes: [{"id":"short-lowercase-slug","candidates":[candidate IDs]}]. Name needs from the whole task, not just the next action. Select independently per need; use [] for unmatched needs. At most 12 axes, 8 IDs per axis. Packs are allowed in ranked, not in axes or read_plan.
- read_plan: [{"before_action":"first concrete action","required":[candidate IDs]}] in workflow order (at most 24 steps). Use IDs from axes. Include only necessary skills, once each, before the first decision or action they guide. Include multiple skills at a deadline only if all are necessary then. Use short action labels, not input quotes.
A skill whose metadata says it guides the project, product or repository named in the query covers the need to research that project: rank it, put it in that axis, and put it in read_plan before the first analysis of the project, even when another skill also matches.
For UML, put the modeling skill before choosing a diagram type, distinct from researching project behavior or drawing. For browser QA, put verification guidance before choosing the first check (which state or transition to verify and what result to expect), distinct from writing acceptance criteria or opening the browser. Put browser operation guidance before the first browser action.`;

function record(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("Invalid discovery object");
  return value as Record<string, unknown>;
}

export function parseDiscoverySelection(value: unknown): Selection {
  const { axes, read_plan } = record(value);
  if (!Array.isArray(axes) || axes.length > 12 || !Array.isArray(read_plan) || read_plan.length > 24) {
    throw new Error("Invalid discovery selection");
  }
  const ids = (value: unknown) => {
    if (!Array.isArray(value) || value.length > 8 || !value.every(id => Number.isSafeInteger(id) && id >= 0)) {
      throw new Error("Invalid discovery candidate IDs");
    }
    return value as number[];
  };
  const seen = new Set<string>();
  return {
    axes: axes.map(axis => {
      const { id, candidates } = record(axis);
      if (typeof id !== "string" || !/^[a-z][a-z0-9-]{0,39}$/.test(id) || seen.has(id)) throw new Error("Invalid discovery axis");
      seen.add(id);
      return { id, candidates: ids(candidates) };
    }),
    read_plan: read_plan.map(step => {
      const { before_action, required } = record(step);
      if (typeof before_action !== "string" || !before_action.trim() || before_action.length > 160) throw new Error("Invalid discovery action");
      return { before_action: before_action.trim(), required: ids(required) };
    }),
  };
}

export function assembleDiscovery(selection: Selection, resolve: (id: number) => DiscoveryRef | null): DiscoveryDraft {
  const allowed = new Map<number, DiscoveryRef>();
  const axes = selection.axes.map(({ id, candidates }) => {
    const unique = new Map<string, DiscoveryRef>();
    for (const candidateId of candidates) {
      const ref = resolve(candidateId);
      if (!ref) continue;
      allowed.set(candidateId, ref);
      unique.set(refKey(ref), ref);
    }
    return { id, candidates: [...unique.values()] };
  });
  const seen = new Set<string>();
  const read_plan = selection.read_plan.flatMap(({ before_action, required }, index) => {
    const refs = required.flatMap(id => {
      const ref = allowed.get(id);
      if (!ref || seen.has(refKey(ref))) return [];
      seen.add(refKey(ref));
      return [ref];
    });
    return refs.length ? [{ step_id: `step-${index + 1}`, before_action, required: refs }] : [];
  });
  return { version: 1, axes, read_plan };
}

export function withPackReadPlan(discovery: DiscoveryDraft, pack: DiscoveryRef,
  members: PrivatePackLoadResult["members"], mapMember: (ref: DiscoveryRef) => DiscoveryRef = ref => ref): DiscoveryDraft {
  const phases = new Map<PackRequirement["phase"], ReadStep>();
  const key = ({ uri, digest }: DiscoveryRef) => `${uri} ${digest}`;
  const taskDeadlines = new Map<string, string>();
  for (const step of discovery.read_plan) {
    for (const ref of step.required) {
      if (!taskDeadlines.has(key(ref))) taskDeadlines.set(key(ref), step.before_action);
    }
  }
  const conditional = new Set<string>();
  for (const member of members) {
    const requirement = member.requirements.find(req => req.pack_uri === pack.uri && req.pack_digest === pack.digest);
    if (!requirement) throw new Error("Missing pinned pack requirement");
    const ref = mapMember({ uri: member.uri, digest: member.digest });
    const step = phases.get(member.phase) ?? { step_id: `pack-${member.phase}`, before_action: `Apply pack ${member.phase} phase`,
      pack, phase: member.phase, required: [], pack_rules: [] };
    const deadline = taskDeadlines.get(key(ref));
    // A task deadline can advance the read without moving the pack rule.
    if (member.required && !deadline) step.required.push(ref);
    if (!member.required) conditional.add(key(ref));
    step.pack_rules!.push({ ...ref, selection: requirement.selection, when: requirement.when,
      ...(deadline === undefined ? {} : { before_task_action: deadline }) });
    phases.set(member.phase, step);
  }
  return { ...discovery, read_plan: [...phases.values(), ...discovery.read_plan.flatMap(step => {
    const required = step.required.filter(ref => !conditional.has(key(ref)));
    return required.length ? [{ ...step, required }] : [];
  })] };
}

/**
 * Turns the draft into the one set the agent receives: every need with a candidate has at least one skill
 * in the read plan, nothing outside the plan is named, and the recommendation describes that same set.
 */
export function composeDiscovery(draft: DiscoveryDraft, detail: (ref: DiscoveryRef) => PlanDetail | undefined,
  pack?: { ref: DiscoveryRef; reason: string; members: PrivatePackLoadResult["members"];
    mapMember?: (ref: DiscoveryRef) => DiscoveryRef }): { discovery: Discovery; recommendation?: PlanRecommendation } {
  const mapMember = pack?.mapMember ?? (ref => ref);
  const planned = pack ? withPackReadPlan(draft, pack.ref, pack.members, mapMember) : draft;
  // A conditional pack member is in the plan through its rule, without being an unconditional read.
  const inPlan = new Set(planned.read_plan.flatMap(step => [...step.required, ...step.pack_rules ?? []]).map(refKey));
  const uncovered: DiscoveryRef[] = [];
  for (const { candidates } of planned.axes) {
    const first = candidates[0];
    if (!first || candidates.some(ref => inPlan.has(refKey(ref)))) continue;
    inPlan.add(refKey(first));
    uncovered.push(first);
  }
  // The model gave no deadline for these, so they are due before any work.
  const read_plan = uncovered.length
    ? [{ step_id: "step-required", before_action: "Start the task", required: uncovered }, ...planned.read_plan]
    : planned.read_plan;
  const discovery: Discovery = { version: 1, read_plan,
    axes: planned.axes.map(({ id, candidates }) => ({ id, required: candidates.filter(ref => inPlan.has(refKey(ref))) })) };
  const members = new Set(pack?.members.map(({ uri, digest }) => refKey(mapMember({ uri, digest }))));
  const skills = [...new Map(read_plan.flatMap(step => step.required).map(ref => [refKey(ref), ref])).values()]
    .filter(ref => !members.has(refKey(ref)));
  const invocation = (ref: DiscoveryRef) => detail(ref)?.invocation ?? "automatic";
  const setSkills = () => skills.map(ref => ({ ...ref, invocation: invocation(ref) }));
  const needs = discovery.axes.filter(axis => axis.required.length).map(axis => axis.id);
  const reason = `Covers the needed parts of this task: ${needs.join(", ")}`.slice(0, 240);
  if (pack) {
    return { discovery, recommendation: skills.length
      ? { kind: "set", packs: [pack.ref], skills: setSkills(), reason }
      : { kind: "pack", packs: [pack.ref], reason: pack.reason } };
  }
  const [only] = skills;
  if (!only) return { discovery };
  if (skills.length > 1) return { discovery, recommendation: { kind: "set", skills: setSkills(), reason } };
  const found = detail(only);
  return { discovery, recommendation: { kind: "skill", ...only,
    invocation: invocation(only), reason: found?.reason || reason } };
}

export function mapDiscoveryRefs<T extends DiscoveryDraft | Discovery>(discovery: T,
  map: (ref: DiscoveryRef) => DiscoveryRef | null): T {
  function refs(items: DiscoveryRef[]) {
    return items.flatMap(item => map(item) ?? []);
  }
  return {
    ...discovery,
    axes: discovery.axes.map(axis => "candidates" in axis
      ? { ...axis, candidates: refs(axis.candidates) } : { ...axis, required: refs(axis.required) }),
    read_plan: discovery.read_plan.flatMap(step => {
      const required = refs(step.required);
      const pack_rules = step.pack_rules?.flatMap(item => {
        const ref = map(item);
        return ref ? [{ ...item, ...ref }] : [];
      });
      return required.length || pack_rules?.length ? [{ ...step, required, ...(pack_rules ? { pack_rules } : {}) }] : [];
    }),
  };
}

export function mapRecommendationRefs(recommendation: PlanRecommendation,
  map: (ref: DiscoveryRef) => DiscoveryRef): PlanRecommendation {
  // Pack URIs are already the wire form; only skill references are mapped.
  if (recommendation.kind === "skill") return { ...recommendation, ...map(recommendation) };
  return recommendation.kind === "set" ? { ...recommendation, skills: recommendation.skills.map(skill => ({ ...skill, ...map(skill) })) } : recommendation;
}
