import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";

const files = [
  "clients/agy/rules/skillar-discovery.md",
  "clients/codex/skillar/SKILL.md",
  "clients/gajae-code/plugin/prompts/discovery.md",
  "clients/oh-my-openagent/extension/discovery.md",
  "clients/oh-my-openagent/skillar/SKILL.md",
  "clients/openclaw/plugin/hooks/skillar-discovery/handler.js",
  "clients/openclaw/plugin/skills/skillar/SKILL.md",
  "clients/pi/extension/discovery.md",
  "local/packs/gajae/extension/discovery.md",
  "local/packs/omo/extension/discovery.md",
  "local/packs/openclaw/hooks/skillar-discovery/handler.js",
  "plugins/skillar/skills/skillar/SKILL.md",
];

test("managed client guidance stops a partly loaded pack or read plan", async () => {
  for (const file of files) {
    const text = (await readFile(new URL(`../../${file}`, import.meta.url), "utf8")).replaceAll("`", "");
    for (const rule of [
      "load_pack fails, or reading any member you intend to apply fails: a required member, or a conditional or requested member you selected",
      "apply none of it: finish every read you need before applying any member",
      "check access, connection and pinned versions",
      "Do not call search_skills or search_packs again, and do not substitute another skill or pack",
      "You may still continue the user's task without applying any of it",
      "Retry only when the user asks, starting with the same pinned references",
      "A pack retry begins with load_pack on those references, even if only one member read failed: do not read the failed member again until that load_pack succeeds",
    ]) assert.ok(text.includes(rule), `${file}: ${rule}`);
  }
});
