import { join } from "node:path";

export const marker = "<skillar-discovery>";
export const guidance = `${marker}
skillar searches skills on this machine through MCP 2026-07-28.
Before substantive work on a new actionable task, use the skillar search_skills tool
(MCP server "skillar") with current_task (what you are doing and why, with
relevant code and environment) and next_action (the concrete action you will take
next). Omit secrets and conversation history. Search is not activation:
check relevance and invocation, then read a chosen SKILL.md URI using the host's
resource reader (resources/read) on this server, or, if you cannot read MCP
resources, call load_skill with that uri. Resolve relative references
against the skill root, the directory containing SKILL.md, and read supporting
files only as needed. If you cannot read MCP resources, read supporting files
with load_skill too. Reads do not activate skills or grant permissions; the host
owns verification and approval. If results are empty or unrelated, retry once with
more concise fields, then proceed. Greetings and unchanged-task continuations need no
new search. Respect a user ban on skill lookup. If the tools are unavailable, say so
briefly and continue.
When a search returns a read plan (discovery.read_plan), follow it in order: if
the recommendation lists pinned packs, call load_pack once with them; read every
applicable SKILL.md in read_plan in full before applying any of them, then apply
them in plan order; do not search again for the next step. An
explicit-invocation skill applies only if the user asked for it; otherwise say
its need is not covered.
When a pack or read plan cannot be loaded (load_pack fails, or reading any member you intend to apply fails: a required member, or a conditional or requested member you selected), apply none of it: finish every read you need before applying any member. Tell the user it failed and ask them to check access, connection and pinned versions. Do not call search_skills or search_packs again, and do not substitute another skill or pack. You may still continue the user's task without applying any of it. Retry only when the user asks, starting with the same pinned references (uri and digest, a team server's uris and commit, or the same read plan), without searching first. A pack retry begins with load_pack on those references, even if only one member read failed: do not read the failed member again until that load_pack succeeds.
</skillar-discovery>`;

export default function handler(event) {
  if (event.type !== "agent" || event.action !== "bootstrap") return;
  const files = event.context?.bootstrapFiles;
  if (!Array.isArray(files)) return;
  if (files.some(file => (file.content?.includes(marker) || file.content?.includes("<gisool-discovery>") || file.content?.includes("<gisul-discovery>")))) return;
  const index = files.findIndex(file => file.name === "AGENTS.md");
  if (index >= 0) {
    const file = files[index];
    files[index] = { ...file, content: [file.content, guidance].filter(Boolean).join("\n\n"), missing: false };
  } else if (event.context.workspaceDir) {
    files.push({ name: "AGENTS.md", path: join(event.context.workspaceDir, "AGENTS.md"), content: guidance, missing: false });
  }
}
