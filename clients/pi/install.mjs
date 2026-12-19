#!/usr/bin/env bun
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { applyFiles, parseArgs, piTransport, planMcp, planSummary, resolveAgentDir } from "../runtime-install.mjs";

export async function install(options = {}) {
  const agentDir = resolveAgentDir("pi", options);
  const store = options.store ?? "file";
  const files = [await planMcp(join(agentDir, "mcp.json"), piTransport(store, process.env, { discovery: options.discovery }))];
  const summary = planSummary("pi", agentDir, files, {
    authentication: `If no token is provisioned, run bun clients/hosted/login.mjs pi --store ${store}.`,
    dryRun: !!options.dryRun,
  });
  if (!options.dryRun) summary.backups = await applyFiles(files);
  return summary;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const options = parseArgs(process.argv.slice(2), { hosted: true, piDiscovery: true });
    if (options.help) console.log("Usage: bun clients/pi/install.mjs [--agent-dir PATH] [--store file|keychain] [--discovery-v1] [--dry-run]\nRegisters Skillar for pi 1.7.x built-in MCP. Requires Bun.");
    else console.log(JSON.stringify(await install(options), null, 2));
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
