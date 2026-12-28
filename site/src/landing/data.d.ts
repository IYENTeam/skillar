export type AgentId = "claude" | "codex" | "cursor" | "gemini" | "openclaw";
/** One entry per tool; `icon: null` shows the name on the tile instead of a picture. */
export const AGENTS: Record<AgentId, { name: string; icon: string | null }>;
