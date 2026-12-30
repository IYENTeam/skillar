/**
 * The two pieces of guidance that differ between the arms. Fixed before the first run.
 * rule: the text a lane starts with (given to pi as appended system prompt).
 * searchNote: added to the description of search_skills on the trial connection, by the relay.
 */
// old.rule is what a pi lane is given today, word for word: `skillLines` in changeroa/iyen
// harness/skills/dori-mode/scripts/src/launch-footer.ts at commit 369f70f.
const report = used => `- Your done report must carry this line: "스킬: 찾음 <names or 없음> / 씀 <${used}> / 못 쓴 이유 <reason or 없음>".`;
export const guidance = {
  old: {
    rule: [
      "- Before your first file change or work command, search for team skills with the skillar MCP server's search_skills " +
        "(send current_task and next_action) and read the SKILL.md of every skill that applies. If Skillar cannot be reached, keep working without it.",
      report("names or 없음"),
    ].join("\n"),
    searchNote: "",
  },
  new: {
    rule: [
      "- Before your first file change or work command, search for team skills with the skillar MCP server's search_skills " +
        "(send current_task and next_action). Several skills may be returned: choose the ones that fit by name and description. " +
        "You must read the SKILL.md of each skill you choose and do the work as it says. If Skillar cannot be reached, keep working without it.",
      report("each name — what you followed from it, or 없음 when none fits"),
    ].join("\n"),
    searchNote: " Several skills may be returned. Choose by name and description, always read the chosen SKILL.md " +
      "and do the work as it says. When you finish, say which skill you followed and what you took from it, or that none fits.",
  },
};
export const arms = Object.keys(guidance);
