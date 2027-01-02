import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { fixtureSearchEnv, fixtureSearchResponse } from "../../scripts/test-search-provider.mjs";
import { writeFixtureSkill } from "./_helpers.mjs";
import { modernClient, withDaemon } from "./helpers/mcp.mjs";

test("local search sends when_to_use to the provider and keeps its answer shape", async () => {
  const names = Object.keys(fixtureSearchEnv);
  const saved = names.map(name => [name, process.env[name]]);
  const previousFetch = globalThis.fetch;
  let offered;
  Object.assign(process.env, fixtureSearchEnv);
  globalThis.fetch = async (url, options) => {
    if (String(url).startsWith("http://127.0.0.1")) return previousFetch(url, options);
    offered = JSON.parse(JSON.parse(options.body).messages.at(-1).content).candidates;
    return fixtureSearchResponse(new Request(url, options));
  };
  try {
    await withDaemon(async (daemon, dir) => {
      const value = "결제 코드 ".repeat(120).trim();
      writeFixtureSkill(join(dir, "skills"), "with-value", { frontmatter: { when_to_use: value } });
      await daemon.catalog.refresh();
      const result = await modernClient(daemon.port).callTool({ name: "search_skills",
        arguments: { current_task: "anything", next_action: "search", limit: 50 } });
      assert.ok(!result.isError, JSON.stringify(result));
      assert.equal(offered.find(c => c.name === "with-value").when_to_use, [...value].slice(0, 500).join(""));
      assert.ok(offered.length > 1 && offered.every(c => c.name === "with-value" || !("when_to_use" in c)));
      assert.equal(result.structuredContent.total, offered.length);
      for (const item of result.structuredContent.candidates) {
        assert.deepEqual(Object.keys(item).sort(), ["description", "digest", "invocation", "name", "rank", "reason", "score", "uri"]);
      }
      assert.equal(daemon.catalog.list().find(entry => entry.name === "with-value").whenToUse, value);
    });
  } finally {
    globalThis.fetch = previousFetch;
    for (const [name, value] of saved) if (value === undefined) delete process.env[name]; else process.env[name] = value;
  }
});
