#!/usr/bin/env bun
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { applyFiles, parseArgs, piTransport, planFile, planMcp, planSummary, resolveAgentDir } from "../runtime-install.mjs";

const here = dirname(fileURLToPath(import.meta.url));

export async function install(options = {}) {
  const agentDir = resolveAgentDir("pi", options);
  const store = options.store ?? "file";
  const files = [await planMcp(join(agentDir, "mcp.json"), piTransport(store, process.env, { discovery: options.discovery }))];
  for (const name of ["index.js", "discovery.md"]) {
    files.push(await planFile(join(agentDir, "extensions/skillar", name), join(here, "extension", name)));
  }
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
    if (options.help) console.log("Usage: bun clients/pi/install.mjs [--agent-dir PATH] [--store file|keychain] [--discovery-v1] [--dry-run]\nRegisters Skillar for pi built-in MCP (checked with pi 1.11.0) and installs its discovery extension. Existing conflicting files are preserved. Requires Bun.");
    else console.log(JSON.stringify(await install(options), null, 2));
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
