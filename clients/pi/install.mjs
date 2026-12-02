#!/usr/bin/env bun
import { spawnSync } from "node:child_process";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { applyFiles, parseArgs, piTransport, planMcp, planSummary, resolveAgentDir } from "../runtime-install.mjs";

const adapter = "npm:pi-mcp-adapter@2.10.0";

export async function install(options = {}) {
  const agentDir = resolveAgentDir("pi", options);
  const store = options.store ?? "file";
  const files = [await planMcp(join(agentDir, "mcp.json"), piTransport(store))];
  const env = { PI_CODING_AGENT_DIR: agentDir };
  const summary = planSummary("pi", agentDir, files, {
    package: { command: ["pi", "install", adapter], env },
    authentication: `If no token is provisioned, run bun clients/hosted/login.mjs pi --store ${store}.`,
    dryRun: !!options.dryRun,
  });
  if (options.dryRun) return summary;

  const result = spawnSync("pi", ["install", adapter], {
    env: { ...process.env, ...env }, stdio: ["inherit", 2, 2], timeout: 120000,
  });
  if (result.error || result.status !== 0) {
    throw new Error("Could not install pi-mcp-adapter; MCP config was not changed. Check pi, npm and the package install diagnostic above.");
  }
  summary.backups = await applyFiles(files);
  return summary;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const options = parseArgs(process.argv.slice(2), { hosted: true });
    if (options.help) console.log("Usage: bun clients/pi/install.mjs [--agent-dir PATH] [--store file|keychain] [--dry-run]\nInstalls pi-mcp-adapter and the profile's Skillar OAuth MCP registration. Requires pi, npm and Bun.");
    else console.log(JSON.stringify(await install(options), null, 2));
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
