import { AGENTS, type AgentId } from "./landing/data.js";

/** Tools whose setup guide opens with the tool already chosen. */
const GUIDES: Partial<Record<AgentId, string>> = {
  claude: "/connections/?agent=claude", codex: "/connections/?agent=codex",
  cursor: "/?agent=cursor#connect", gemini: "/?agent=gemini#connect",
};
/** Recorded runtime values and exact product names only; anything else keeps its recorded name. */
const RECORDED: Record<string, AgentId> = {
  "claude-code": "claude", codex: "codex", cursor: "cursor", gemini: "gemini", "gemini-cli": "gemini", openclaw: "openclaw",
};
const NAMES: Record<string, string> = { omo: "OmO", gajae: "Gajae Code" };
export const UNKNOWN_AGENT = "알 수 없는 에이전트";

export type Agent = {
  readonly id: string; readonly name: string; readonly icon: string | null;
  readonly kind: AgentId | null; readonly href: string | null;
};

export function knownAgent(kind: AgentId): Agent {
  return { id: kind, kind, ...AGENTS[kind], href: GUIDES[kind] ?? null };
}

export function agentOf(recorded: string | null | undefined): Agent {
  const value = recorded?.trim() ?? "";
  if (value === "" || value === "unknown" || value === "알 수 없음") return { id: "unknown", name: UNKNOWN_AGENT, icon: null, kind: null, href: null };
  const kind = RECORDED[value.toLowerCase().replace(/\s+/g, "-")];
  if (kind !== undefined) return knownAgent(kind);
  return { id: `recorded:${value}`, name: NAMES[value] ?? value, icon: null, kind: null, href: null };
}

/** The tool named by `?agent=`, used by the setup pages to choose it on arrival. */
export function requestedAgent(search: string): AgentId | null {
  const value = new URLSearchParams(search).get("agent");
  return value !== null && Object.hasOwn(AGENTS, value) ? value as AgentId : null;
}
