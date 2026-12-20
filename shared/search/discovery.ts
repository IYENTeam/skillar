import type { PrivatePackLoadResult } from "../private-packs.js";

export const DISCOVERY_VERSION_KEY = "sh.skillar/discovery-version";

export type DiscoveryRef = { uri: string; digest: string };
type PackRequirement = Pick<PrivatePackLoadResult["members"][number]["requirements"][number], "phase" | "selection" | "when">;
type PackRule = DiscoveryRef & Omit<PackRequirement, "phase"> & { before_task_action?: string };
type ReadStep = { step_id: string; before_action: string; required: DiscoveryRef[];
  pack?: DiscoveryRef; phase?: PackRequirement["phase"]; pack_rules?: PackRule[] };

export type Discovery = {
  version: 1;
  axes: { id: string; candidates: DiscoveryRef[] }[];
  read_plan: ReadStep[];
};

type Selection = {
  axes: { id: string; candidates: number[] }[];
  read_plan: { before_action: string; required: number[] }[];
};

export const discoveryPrompt = `Return only JSON with three keys:
- ranked: [{"id":candidate ID,"reason":"one short reason"}] ranked for the next action; [] if none match. Do not quote the input.
- axes: [{"id":"short-lowercase-slug","candidates":[candidate IDs]}]. Name needs from the whole task, not just the next action. Select independently per need; use [] for unmatched needs. At most 12 axes, 8 IDs per axis. Packs are allowed in ranked, not in axes or read_plan.
- read_plan: [{"before_action":"first concrete action","required":[candidate IDs]}] in workflow order (at most 24 steps). Use IDs from axes. Include only necessary skills, once each, before the first decision or action they guide. Include multiple skills at a deadline only if all are necessary then. Use short action labels, not input quotes.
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

export function assembleDiscovery(selection: Selection, resolve: (id: number) => DiscoveryRef | null): Discovery {
  const key = ({ uri, digest }: DiscoveryRef) => JSON.stringify([uri, digest]);
  const allowed = new Map<number, DiscoveryRef>();
  const axes = selection.axes.map(({ id, candidates }) => {
    const unique = new Map<string, DiscoveryRef>();
    for (const candidateId of candidates) {
      const ref = resolve(candidateId);
      if (!ref) continue;
      allowed.set(candidateId, ref);
      unique.set(key(ref), ref);
    }
    return { id, candidates: [...unique.values()] };
  });
  const seen = new Set<string>();
  const read_plan = selection.read_plan.flatMap(({ before_action, required }, index) => {
    const refs = required.flatMap(id => {
      const ref = allowed.get(id);
      if (!ref || seen.has(key(ref))) return [];
      seen.add(key(ref));
      return [ref];
    });
    return refs.length ? [{ step_id: `step-${index + 1}`, before_action, required: refs }] : [];
  });
  return { version: 1, axes, read_plan };
}

export function withPackReadPlan(discovery: Discovery, pack: DiscoveryRef,
  members: PrivatePackLoadResult["members"], mapMember: (ref: DiscoveryRef) => DiscoveryRef = ref => ref): Discovery {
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

export function mapDiscoveryRefs(discovery: Discovery, map: (ref: DiscoveryRef) => DiscoveryRef | null): Discovery {
  function refs(items: DiscoveryRef[]) {
    return items.flatMap(item => map(item) ?? []);
  }
  return {
    ...discovery,
    axes: discovery.axes.map(axis => ({ ...axis, candidates: refs(axis.candidates) })),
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
