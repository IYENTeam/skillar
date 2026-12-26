import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const files = [
  "clients/codex/skillar/SKILL.md",
  "clients/openclaw/plugin/hooks/skillar-discovery/handler.js",
  "clients/openclaw/plugin/skills/skillar/SKILL.md",
  "plugins/skillar/skills/skillar/SKILL.md",
];

test("guidance that mentions search_packs skips it after a pack recommendation", async () => {
  for (const file of files) {
    const text = (await readFile(new URL(`../../${file}`, import.meta.url), "utf8")).replace(/[`\s]+/g, " ");
    assert.match(text, /already returned a pack recommendation .*?do not call search_packs ?: ?pass its packs \( ?uri and digest ?\) to load_pack as returned/, file);
  }
});
