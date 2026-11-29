export const RUNTIMES = ["claude-code", "codex", "gemini", "cursor", "omo", "gajae", "openclaw"] as const;
export type Runtime = (typeof RUNTIMES)[number];

export type Skill = {
  uri: string;
  rootId: string;
  dir: string;
  name: string;
  description: string;
  tags?: string[];
  bodyHead?: string;
  invocation?: string;
};

export type Session = {
  id: string;
  runtime: string;
  startedAt: number;
  skills: string[];
  exposed: string[];
  state: string;
  firstPrompt?: string;
  clientName?: string;
};

export type DoctorCheck = { name: string; status: "ok" | "warn" | "fail" | string; detail?: string; code?: string };
export type Doctor = { ok: boolean; version: string; checks: DoctorCheck[] };

export type DeepLink =
  | { kind: "install"; owner: string; repo: string; skill: string; ref: string | null }
  | { kind: "open-skill"; id: string }
  | { kind: "private"; id: string; digest: string; path: string }
  | { kind: "connected" };

const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const REF = /^[0-9a-f]{7,40}$/;
const DIGEST = /^[A-Za-z0-9_-]{8,128}$/;

/**
 * Parses a `skillar://` link into an app command. Anything that does not match one of the
 * documented shapes returns null; links never carry credentials, so unknown query keys are refused.
 */
export function parseDeepLink(raw: string): DeepLink | null {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "skillar:") return null;
  const parts = [url.hostname, ...url.pathname.split("/")].filter((p) => p !== "");
  let segments: string[];
  try {
    segments = parts.map((p) => decodeURIComponent(p));
  } catch {
    return null;
  }
  if (segments.some((s) => s === "." || s === ".." || s.includes("/") || s.includes("\\"))) return null;
  const keys = [...url.searchParams.keys()];
  const [head, ...rest] = segments;
  if (head === "install") {
    const [source, owner, repo, skill, ...extra] = rest;
    if (source !== "gh" || extra.length > 0 || keys.some((k) => k !== "ref")) return null;
    if (![owner, repo, skill].every((s) => s !== undefined && SEGMENT.test(s))) return null;
    const ref = url.searchParams.get("ref");
    if (ref !== null && !REF.test(ref)) return null;
    return { kind: "install", owner: owner!, repo: repo!, skill: skill!, ref };
  }
  if (keys.length > 0) return null;
  if (head === "open") {
    const [type, id, ...extra] = rest;
    if (type !== "skill" || id === undefined || !SEGMENT.test(id) || extra.length > 0) return null;
    return { kind: "open-skill", id };
  }
  if (head === "private") {
    const [id, digest, ...path] = rest;
    if (id === undefined || !SEGMENT.test(id) || digest === undefined || !DIGEST.test(digest) || path.length === 0) return null;
    return { kind: "private", id, digest, path: path.join("/") };
  }
  if (head === "connected" && rest.length === 0) return { kind: "connected" };
  return null;
}

export type AgentRow = { runtime: Runtime; status: "connected" | "needs_attention" | "not_detected"; problems: string[] };

export function agentsFromDoctor(doctor: Doctor): AgentRow[] {
  return RUNTIMES.map((runtime) => {
    const mine = doctor.checks.filter((c) => c.name.startsWith(`${runtime}: `));
    if (mine.length === 0) return { runtime, status: "not_detected", problems: [] };
    const problems = mine.filter((c) => c.status === "fail").map((c) => c.name.slice(runtime.length + 2).replace(`${runtime} `, ""));
    return { runtime, status: problems.length === 0 ? "connected" : "needs_attention", problems };
  });
}

export function daemonChecks(doctor: Doctor): DoctorCheck[] {
  return doctor.checks.filter((c) => !RUNTIMES.some((r) => c.name.startsWith(`${r}: `)));
}

export function filterSkills(skills: Skill[], query: string): Skill[] {
  const q = query.trim().toLowerCase();
  const list = q === "" ? skills : skills.filter((s) =>
    s.name.toLowerCase().includes(q) || s.description.toLowerCase().includes(q) || (s.tags ?? []).some((t) => t.toLowerCase().includes(q)));
  return [...list].sort((a, b) => a.name.localeCompare(b.name) || a.uri.localeCompare(b.uri));
}

export type SessionFilter = { runtime?: string; skill?: string; sinceMs?: number; now?: number };

export function filterSessions(sessions: Session[], f: SessionFilter): Session[] {
  const now = f.now ?? Date.now();
  return sessions
    .filter((s) => !f.runtime || s.runtime === f.runtime)
    .filter((s) => !f.skill || s.skills.includes(f.skill))
    .filter((s) => f.sinceMs === undefined || s.startedAt >= now - f.sinceMs)
    .sort((a, b) => b.startedAt - a.startedAt);
}

export function relativeTime(ms: number, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - ms) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}
