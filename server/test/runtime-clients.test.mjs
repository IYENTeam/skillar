import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import test from "node:test";
import { access, mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { install as installOmo } from "../../clients/oh-my-openagent/install.mjs";
import { install as installGajae } from "../../clients/gajae-code/install.mjs";
import { install as installPi } from "../../clients/pi/install.mjs";
import { applyFiles, endpoint, gajaeTransport, omoTransport, piTransport, planMcp, resolveAgentDir } from "../../clients/runtime-install.mjs";

const configuredEndpoint = "https://fixture.example/mcp";
process.env.SKILLAR_MCP_URL = configuredEndpoint;

test("runtime clients require a configured HTTPS endpoint", () => {
  assert.throws(() => endpoint({}), /SKILLAR_MCP_URL/);
  for (const value of ["http://fixture.example/mcp", "https://user:pass@fixture.example/mcp", "https://fixture.example/other"]) {
    assert.throws(() => endpoint({ SKILLAR_MCP_URL: value }));
  }
  assert.equal(endpoint({ SKILLAR_MCP_URL: configuredEndpoint }), configuredEndpoint);
  assert.equal(endpoint({ GISUL_MCP_URL: configuredEndpoint }), configuredEndpoint);
  assert.equal(endpoint({ SKILLAR_MCP_URL: configuredEndpoint, GISUL_MCP_URL: "https://legacy.example/mcp" }), configuredEndpoint);
});

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "skillar-runtime-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test("dry runs neither create profiles nor require the host executables", async t => {
  const root = await fixture(t);
  for (const [host, install] of [["omo", installOmo], ["gjc", installGajae], ["pi", installPi]]) {
    const agentDir = join(root, host);
    const result = await install({ agentDir, dryRun: true });
    assert.ok(result.files.every(file => file.action === "create"));
    await assert.rejects(access(agentDir), { code: "ENOENT" });
  }
});

test("OmO preserves other servers and discovers guidance; reruns do not rewrite files", async t => {
  const agentDir = await fixture(t);
  const configPath = join(agentDir, "mcp.json");
  const previous = '{ "settings": { "searchThreshold": 7 }, "mcpServers": { "mine": { "command": "private-command", "env": { "TOKEN": "fixture-secret" } } } }\n';
  await writeFile(configPath, previous);
  const installed = await installOmo({ agentDir });
  const loader = await readFile(join(agentDir, "skills/skillar/SKILL.md"), "utf8");
  assert.match(loader, /one search returns a read plan.*before applying any of them/);
  assert.match(loader, /full project-specific skill before starting project behavior analysis/);
  assert.match(loader, /full `uml-modeling` skill before choosing a UML diagram type/);
  const config = JSON.parse(await readFile(configPath, "utf8"));
  assert.deepEqual(config.mcpServers.mine, JSON.parse(previous).mcpServers.mine);
  assert.equal(config.settings.searchThreshold, 7);
  assert.deepEqual(config.mcpServers.skillar, omoTransport(agentDir));
  assert.equal(await readFile(installed.backups[0], "utf8"), previous);
  assert.equal((await stat(installed.backups[0])).mode & 0o777, 0o600);
  assert.ok(!JSON.stringify(installed).includes("fixture-secret"));
  const timestamp = (await stat(configPath)).mtimeMs;
  const again = await installOmo({ agentDir });
  assert.ok(again.files.every(file => file.action === "unchanged"));
  assert.deepEqual(again.backups, []);
  assert.equal((await stat(configPath)).mtimeMs, timestamp);

  const handlers = [];
  const extension = await import(pathToFileURL(join(agentDir, "extensions/skillar/index.js")));
  extension.default({ on: (...args) => handlers.push(args) });
  assert.equal(handlers.length, 1);
  const [event, handler, options] = handlers[0];
  assert.equal(event, "before_agent_start");
  assert.equal(options.previewSafe, true);
  const result = handler({ systemPrompt: "Existing OmO instructions", preview: true });
  assert.ok(result.systemPrompt.startsWith("Existing OmO instructions\n\n"));
  assert.match(result.systemPrompt, /search_skills/);
  assert.equal(handler({ systemPrompt: result.systemPrompt }), undefined);
  assert.equal(handler({ systemPrompt: "Fresh turn" }).systemPrompt.split("<skillar-discovery>").length, 2);
});

test("a conflicting loader or registration prevents all installation writes", async t => {
  const agentDir = await fixture(t);
  const skill = join(agentDir, "skills/skillar");
  await mkdir(skill, { recursive: true });
  await writeFile(join(skill, "SKILL.md"), "user-owned skill");
  await assert.rejects(installOmo({ agentDir }), /different file/);
  await assert.rejects(access(join(agentDir, "mcp.json")), { code: "ENOENT" });
  await rm(join(agentDir, "skills"), { recursive: true });
  const previous = JSON.stringify({ mcpServers: { skillar: { command: "my-existing-adapter" } } });
  await writeFile(join(agentDir, "mcp.json"), previous);
  for (const install of [installOmo, installGajae, installPi]) await assert.rejects(install({ agentDir }), /different skillar registration/);
  assert.equal(await readFile(join(agentDir, "mcp.json"), "utf8"), previous);
  assert.deepEqual(await readdir(agentDir), ["mcp.json"]);
});

test("malformed, disabled, and symlinked MCP configs are preserved", async t => {
  const root = await fixture(t);
  const file = join(root, "mcp.json");
  for (const value of ["{bad", "null", '{"mcpServers":[]}', '{"disabledServers":["skillar"]}']) {
    await writeFile(file, value);
    await assert.rejects(planMcp(file, gajaeTransport(root)));
    assert.equal(await readFile(file, "utf8"), value);
  }
  await rm(file);
  const other = join(root, "owned.json");
  await writeFile(other, "{}");
  await symlink(other, file);
  await assert.rejects(planMcp(file, gajaeTransport(root)), /regular file/);
  assert.equal(await readFile(other, "utf8"), "{}");
});

test("a config edited after planning is not overwritten", async t => {
  const root = await fixture(t);
  const path = join(root, "mcp.json");
  await writeFile(path, "{}");
  const plan = await planMcp(path, gajaeTransport(root));
  await writeFile(path, '{"mcpServers":{"new-server":{"command":"keep"}}}');
  await assert.rejects(applyFiles([plan]), /changed during installation/);
  assert.ok(JSON.parse(await readFile(path, "utf8")).mcpServers["new-server"]);
});

test("Pi uses its own profile and exposes Skillar through built-in MCP", () => {
  assert.equal(resolveAgentDir("pi", {}, { GJC_CODING_AGENT_DIR: "/other" }, "/example"), "/example/.pi/agent");
  assert.equal(resolveAgentDir("pi", {}, { PI_CODING_AGENT_DIR: "~/custom" }, "/example"), "/example/custom");
  assert.equal(resolveAgentDir("pi", { agentDir: "/explicit" }, { PI_CODING_AGENT_DIR: "/other" }), "/explicit");
  const config = piTransport();
  assert.equal(config.command, "bun");
  assert.deepEqual(config.args.slice(2), ["pi", configuredEndpoint, "file", "--discovery-v1"]);
  assert.equal(piTransport("keychain").args.at(-2), "keychain");
  assert.equal(config.exposure, "direct");
});

test("Pi registers built-in MCP without changing installed packages or other servers", async t => {
  const agentDir = await fixture(t);
  const configPath = join(agentDir, "mcp.json");
  const settingsPath = join(agentDir, "settings.json");
  const other = { command: "other-mcp" };
  const settings = JSON.stringify({ packages: ["npm:another-extension"] });
  await writeFile(configPath, JSON.stringify({ mcpServers: { other } }));
  await writeFile(settingsPath, settings);
  const run = () => installPi({ agentDir, store: "keychain" });
  await run();
  const config = JSON.parse(await readFile(configPath, "utf8"));
  assert.deepEqual(config.mcpServers.other, other);
  assert.equal(config.mcpServers.skillar.exposure, "direct");
  assert.equal(config.mcpServers.skillar.args.at(-2), "keychain");
  assert.equal(await readFile(settingsPath, "utf8"), settings);
  assert.equal((await run()).files[0].action, "unchanged");
});

test("Pi installs its discovery extension without overwriting a customized file", async t => {
  const agentDir = await fixture(t);
  const extension = join(agentDir, "extensions/skillar");
  const preview = await installPi({ agentDir, dryRun: true });
  assert.deepEqual(preview.files.map(file => [file.path, file.action]), [
    [join(agentDir, "mcp.json"), "create"],
    [join(extension, "index.js"), "create"],
    [join(extension, "discovery.md"), "create"],
  ]);
  assert.deepEqual(await readdir(agentDir), []);

  await installPi({ agentDir });
  assert.ok((await installPi({ agentDir })).files.every(file => file.action === "unchanged"));

  const handlers = {};
  const loaded = await import(pathToFileURL(join(extension, "index.js")).href);
  loaded.default({ on: (name, handler) => { handlers[name] = handler; } });
  const { systemPrompt } = handlers.before_agent_start({ systemPrompt: "base" });
  assert.ok(systemPrompt.startsWith("base\n\n<skillar-discovery>"));
  assert.equal(handlers.before_agent_start({ systemPrompt }), undefined);
  // The guidance only repeats what the hosted server already tells clients.
  const server = await readFile(new URL("../../worker/src/private-mcp/handler.ts", import.meta.url), "utf8");
  const guidance = (await readFile(join(extension, "discovery.md"), "utf8")).split("\n\n")[1].trim();
  const serverText = [...server.matchAll(/"([^"\n]*)"/g)].map(match => match[1]).join("");
  for (const sentence of guidance.split(/(?<=\.) /)) assert.ok(serverText.includes(sentence), sentence);

  await rm(join(agentDir, "mcp.json"));
  await writeFile(join(extension, "discovery.md"), "my own notes");
  await assert.rejects(installPi({ agentDir }), /different file exists/);
  assert.equal(await readFile(join(extension, "discovery.md"), "utf8"), "my own notes");
  assert.deepEqual(await readdir(agentDir), ["extensions"]);
});

test("profile selection and OAuth caches follow runtime-owned directories", () => {
  assert.equal(resolveAgentDir("oh-my-openagent", {}, {}, "/example"), "/example/.omo/agent");
  assert.equal(resolveAgentDir("gajae-code", {}, {}, "/example"), "/example/.gjc/agent");
  assert.equal(resolveAgentDir("gajae-code", {}, { GJC_CONFIG_DIR: ".team" }, "/example"), "/example/.team/agent");
  for (const [runtime, name] of [["oh-my-openagent", "OMO_CODING_AGENT_DIR"], ["gajae-code", "GJC_CODING_AGENT_DIR"]]) {
    assert.equal(resolveAgentDir(runtime, {}, { [name]: "/primary", PI_CODING_AGENT_DIR: "/legacy" }), "/primary");
    assert.equal(resolveAgentDir(runtime, { agentDir: "/explicit" }, { [name]: "/primary" }), "/explicit");
  }
  for (const transport of [gajaeTransport, omoTransport]) {
    const config = transport("/profile with spaces");
    assert.equal(config.env.MCP_REMOTE_CONFIG_DIR, "/profile with spaces/skillar/auth");
    assert.equal(config.timeout ?? config.connectTimeoutMs, 120000);
    assert.equal(JSON.parse(config.args[config.args.indexOf("--static-oauth-client-metadata") + 1]).scope, "skills:read");
    assert.ok(!JSON.stringify(config).includes("Bearer"));
  }
});


test("hosted installers refuse old provider names before creating a duplicate loader or registration", async t => {
  const agentDir = await fixture(t), path = join(agentDir, "mcp.json");
  const before = JSON.stringify({ mcpServers: { gisul: { command: "existing-private-bridge", env: { TOKEN: "keep" } } } });
  await writeFile(path, before);
  await assert.rejects(installOmo({ agentDir }), /legacy.*registration.*duplicate providers/);
  await assert.rejects(installGajae({ agentDir }), /legacy.*registration.*duplicate providers/);
  assert.equal(await readFile(path, "utf8"), before);
  await assert.rejects(access(join(agentDir, "extensions/skillar")), { code: "ENOENT" });
});

test("login stores its token under the same URL and headers the runtime reads", async t => {
  const agentDir = await fixture(t);
  for (const [runtime, transportFor] of [["oh-my-openagent", omoTransport], ["gajae-code", gajaeTransport]]) {
    const script = fileURLToPath(new URL(`../../clients/${runtime}/login.mjs`, import.meta.url));
    const { status, stdout, stderr } = spawnSync(process.execPath, [script, "--agent-dir", agentDir, "--dry-run"],
      { env: { ...process.env, SKILLAR_MCP_URL: "https://fixture.example/mcp" }, encoding: "utf8" });
    assert.equal(status, 0, stderr);
    const desired = transportFor(agentDir, { SKILLAR_MCP_URL: "https://fixture.example/mcp" });
    assert.deepEqual(JSON.parse(stdout).command.slice(5), desired.args.slice(2));
    assert.deepEqual(JSON.parse(stdout).env, desired.env);
  }
});

test("a registration from an earlier installer gains version negotiation; other edits stay refused", async t => {
  const path = join(await fixture(t), "mcp.json");
  for (const desired of [piTransport(), omoTransport("/profile"), gajaeTransport("/profile")]) {
    const args = desired.args.filter(arg => !["--discovery-v1", "--header", "Skillar-Discovery-Version:1"].includes(arg));
    assert.equal(args.length < desired.args.length, true);
    await writeFile(path, JSON.stringify({ mcpServers: { skillar: { ...desired, args } } }));
    assert.deepEqual(JSON.parse((await planMcp(path, desired)).after).mcpServers.skillar, desired);
    await writeFile(path, JSON.stringify({ mcpServers: { skillar: { ...desired, args: [...args, "--custom"] } } }));
    await assert.rejects(planMcp(path, desired), /different skillar registration/);
  }
});
