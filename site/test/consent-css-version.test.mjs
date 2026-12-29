import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import test from "node:test";

// Browsers keep /mcp-consent.css for hours, so its address must change whenever the file does.
test("the consent and failure screens ask for the stylesheet by its content", async () => {
  const read = path => readFile(new URL(path, import.meta.url), "utf8");
  const version = createHash("sha256").update(await read("../public/mcp-consent.css")).digest("hex").slice(0, 12);
  for (const page of ["../lib/mcp.ts", "../../worker/src/private-mcp/consent-page.ts"]) {
    const asked = (await read(page)).match(/\/mcp-consent\.css[^"]*/g);
    assert.deepEqual(asked, [`/mcp-consent.css?v=${version}`], `${page}: write ?v=${version}`);
  }
});
