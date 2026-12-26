import assert from "node:assert/strict";
import test from "node:test";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { install } from "../../clients/agy/install.mjs";

const env = {};
const skillar = { serverUrl: "https://skillar.sh/mcp" };
const rulePath = "rules/skillar-discovery.md";
const userConfig = { mcpServers: { other: { serverUrl: "https://other.example/mcp", headers: { Authorization: "Bearer keep" } } }, unknownKey: { nested: [1, "two"] } };
const userFiles = {
  "../GEMINI.md": "my gemini\n", "../AGENTS.md": "my agents\n", "GEMINI.md": "my config gemini\n", "AGENTS.md": "my config agents\n",
  "rules/mine.md": "---\ntrigger: always_on\n---\nmine\n", "plugins/mine/plugin.json": '{"name":"mine"}\n',
};

async function fixture(t, files = {}) {
  const home = await mkdtemp(join(tmpdir(), "skillar-agy-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const config = join(home, ".gemini", "config");
  await mkdir(config, { recursive: true });
  for (const [name, text] of Object.entries(files)) {
    await mkdir(dirname(join(config, name)), { recursive: true });
    await writeFile(join(config, name), text);
  }
  return { home, config };
}

// Every file under ~/.gemini except installer backups.
async function snapshot(home) {
  const root = join(home, ".gemini");
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  const out = {};
  for (const entry of entries) {
    if (!entry.isFile() || entry.name.includes(".skillar-backup-")) continue;
    const path = join(entry.parentPath, entry.name);
    out[path.slice(root.length + 1)] = await readFile(path, "utf8");
  }
  return out;
}

function withoutSkillar(files) {
  const out = { ...files };
  delete out[`config/${rulePath}`];
  const config = JSON.parse(out["config/mcp_config.json"]);
  delete config.mcpServers.skillar;
  out["config/mcp_config.json"] = config;
  return out;
}

test("agy install, reinstall and uninstall leave other settings unchanged", async t => {
  const { home, config } = await fixture(t, { ...userFiles, "mcp_config.json": JSON.stringify(userConfig) });
  const original = withoutSkillar(await snapshot(home));
  await install({ home, env });
  const installed = await snapshot(home);
  assert.deepEqual(withoutSkillar(installed), original);
  assert.deepEqual(JSON.parse(installed["config/mcp_config.json"]).mcpServers.skillar, skillar);
  assert.match(installed[`config/${rulePath}`], /^---\ntrigger: always_on\n[\s\S]*current_task and next_action/);
  assert.doesNotMatch(installed[`config/${rulePath}`], /\bquery\b/);

  const again = await install({ home, env });
  assert.deepEqual(again.files.map(file => file.action), ["unchanged", "unchanged"]);
  assert.deepEqual(await snapshot(home), installed);

  await install({ home, env, uninstall: true });
  const removed = await snapshot(home);
  assert.equal(removed[`config/${rulePath}`], undefined);
  assert.equal(JSON.parse(removed["config/mcp_config.json"]).mcpServers.skillar, undefined);
  assert.deepEqual(withoutSkillar(removed), original);
  assert.deepEqual((await readdir(join(config, "rules"))), ["mine.md"]);
});

test("agy installs over a missing or empty config and keeps the user's disabled toggle", async t => {
  for (const files of [{}, { "mcp_config.json": "" }]) {
    const { home, config } = await fixture(t, files);
    await install({ home, env });
    const path = join(config, "mcp_config.json");
    assert.deepEqual(JSON.parse(await readFile(path, "utf8")), { mcpServers: { skillar } });
    const disabled = JSON.stringify({ mcpServers: { skillar: { ...skillar, disabled: true } } });
    await writeFile(path, disabled);
    await install({ home, env });
    assert.equal(await readFile(path, "utf8"), disabled);
    await install({ home, env, uninstall: true });
    assert.deepEqual(JSON.parse(await readFile(path, "utf8")), { mcpServers: {} });
  }
});

test("agy conflicts and broken JSON change nothing", async t => {
  const cases = [
    { "mcp_config.json": "{bad" },
    { "mcp_config.json": '{"mcpServers":[]}' },
    { "mcp_config.json": '{"mcpServers":{"skillar":{"serverUrl":"https://mine.example/mcp"}}}' },
    { "mcp_config.json": '{"mcpServers":{"skillar":{"serverUrl":"https://skillar.sh/mcp","headers":{"A":"b"}}}}' },
    { "mcp_config.json": "{}", [rulePath]: "my own rule\n" },
  ];
  for (const files of cases) {
    for (const uninstall of [false, true]) {
      const { home } = await fixture(t, files);
      const before = await snapshot(home);
      await assert.rejects(install({ home, env, uninstall }));
      assert.deepEqual(await snapshot(home), before);
    }
  }
});

test("agy dry run writes nothing", async t => {
  const { home } = await fixture(t);
  const summary = await install({ home, env, dryRun: true });
  assert.deepEqual(summary.files.map(file => file.action), ["create", "create"]);
  assert.deepEqual(await snapshot(home), {});
});
