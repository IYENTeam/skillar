import assert from "node:assert/strict";
import test from "node:test";
import { serveMcp } from "../src/direct.ts";

test("direct MCP search without a provider skips release storage and outbound requests", async t => {
  const get = t.mock.fn(async () => { throw new Error("Release storage unavailable"); });
  const outbound = t.mock.method(globalThis, "fetch", async () => { throw new Error("Unexpected outbound request"); });
  const env = { SKILLS_BUCKET: { get }, SKILLAR_NATIVE_TOOLS: "true", SKILLAR_BEARER_TOKEN: "fixture-token" };
  for (const commit of [undefined, "a".repeat(40)]) {
    const response = await serveMcp(new Request("https://fixture.example/mcp", {
      method: "POST", headers: { "content-type": "application/json", authorization: "Bearer fixture-token" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: {
        name: "search_skills", arguments: { current_task: "Find guidance for the team workflow", next_action: "workflow", mode: "discovery", commit, offset: 2, limit: 3 },
      } }),
    }), env);
    assert.equal(response.status, 200);
    const { result } = await response.json();
    assert.equal(result.isError, false);
    assert.deepEqual(JSON.parse(result.content[0].text), {
      origin: "https://fixture.example", release: "", commit: "", server_version: "0.2.0",
      skills: [], totalMatches: 0, offset: 2, limit: 3,
    });
    assert.match(result.content[1].text, /Configure the search agent provider/);
  }
  assert.equal(get.mock.callCount(), 0);
  assert.equal(outbound.mock.callCount(), 0);
});
