import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { startTestSearchProvider } from "../../scripts/test-search-provider.mjs";
import { call, modernClient, withDaemon } from "./helpers/mcp.mjs";

const cli = fileURLToPath(new URL("../dist/cli/main.js", import.meta.url));

test("local CLI settings take effect without restarting the daemon and clear returns guidance", async () => {
  const provider = await startTestSearchProvider();
  const keys = ["SKILLAR_HOME", ...Object.keys(provider.env)];
  const prior = keys.map(key => [key, process.env[key]]);
  for (const key of keys) delete process.env[key];
  try {
    await withDaemon(async (daemon, dir) => {
      process.env.SKILLAR_HOME = dir;
      const client = modernClient(daemon.port);
      const query = () => call(client, "search_skills", { current_task: "pr-review pull request", next_action: "Find relevant guidance" });
      assert.match((await query()).body.abstained.hint, /skillar search-provider set/);
      const save = spawnSync(process.execPath, [cli, "search-provider", "set", "--base-url",
        provider.env.SKILLAR_SEARCH_BASE_URL, "--model", provider.env.SKILLAR_SEARCH_MODEL],
      { env: process.env, input: `${provider.env.SKILLAR_SEARCH_API_KEY}\n`, encoding: "utf8" });
      assert.equal(save.status, 0, save.stderr);
      assert.doesNotMatch(save.stdout + save.stderr, /fixture-search-key/);
      assert.equal(statSync(join(dir, "search-provider.json")).mode & 0o777, 0o600);
      assert.ok((await query()).body.candidates.some(candidate => candidate.name === "pr-review"));
      const clear = spawnSync(process.execPath, [cli, "search-provider", "clear"], { env: process.env, encoding: "utf8" });
      assert.equal(clear.status, 0, clear.stderr);
      assert.match((await query()).body.abstained.hint, /skillar search-provider set/);
    });
  } finally {
    for (const [key, value] of prior) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    await provider.stop();
  }
});
