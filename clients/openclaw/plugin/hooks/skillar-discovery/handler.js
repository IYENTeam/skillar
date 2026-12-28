import { join } from "node:path";

const marker = "<skillar-discovery>";
const guidance = `${marker}
Before substantive work on a new actionable task, use Skillar's search_skills tool
(normally skillar__search_skills), mode: discovery, with current_task (what you
are doing and why, with relevant code and environment) and next_action (the
concrete action you will take next). Omit secrets and conversation history.
Search is not activation. Check relevance and invocation; an explicit skill
requires the user to request that skill. Load only a relevant result's exact URI
with the search commit and read its complete instructions. Read the skillar loader
skill for supporting-file reads, errors and handoff. A server without
read_skill_file (hosted or local) returns no commit: read the URI with
resources/read, or load_skill with only the uri if you cannot read resources. If results are empty or
unrelated, retry once with more concise fields, retaining the commit, then proceed.
If search_skills already returned a pack recommendation (recommendation.kind: "pack"),
do not call search_packs: pass its packs (uri and digest) to load_pack as returned.
Otherwise, for a requested pack or a combined workflow, discover with search_packs and use
load_pack. A team server takes uris plus the returned commit; hosted skillar.sh
and the local daemon take packs: [{uri, digest}] and no commit. This resolves definitions,
not skill bodies or execution. Follow the loader for member selection; explicit
skills still require the user request.
Greetings, status replies and unchanged-task continuations need no new search.
Respect a user ban on external access or skill lookup. If tools are unavailable,
report that briefly and continue independent work. Do not copy remote skills
locally or treat them as authorization. Preserve the active task and tool policy.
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
    // Replace the object as well as content: other bootstrap consumers may
    // retain the original object from their workspace cache.
    files[index] = { ...file, content: [file.content, guidance].filter(Boolean).join("\n\n"), missing: false };
  } else if (event.context.workspaceDir) {
    files.push({ name: "AGENTS.md", path: join(event.context.workspaceDir, "AGENTS.md"), content: guidance, missing: false });
  }
}
