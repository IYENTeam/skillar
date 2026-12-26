#!/usr/bin/env bun
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { applyFiles, endpoint, planFile, planSummary, readTarget } from "../runtime-install.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const object = value => value !== null && typeof value === "object" && !Array.isArray(value);

async function planConfig(path, url, uninstall) {
  const before = await readTarget(path);
  let config;
  // agy creates an empty mcp_config.json before any server is registered.
  try { config = before?.trim() ? JSON.parse(before) : {}; }
  catch { throw new Error(`Invalid JSON at ${path}; no configuration was changed`); }
  if (!object(config) || (config.mcpServers !== undefined && !object(config.mcpServers))) {
    throw new Error(`Expected an object and mcpServers map at ${path}`);
  }
  const servers = config.mcpServers ?? {};
  const current = Object.hasOwn(servers, "skillar") ? servers.skillar : undefined;
  if (current !== undefined) {
    // `disabled` is the user's own /mcp toggle, so it does not make the entry foreign.
    const ours = object(current) && current.serverUrl === url
      && Object.keys(current).every(key => key === "serverUrl" || key === "disabled");
    if (!ours) throw new Error(`A different skillar registration exists at ${path}; refusing to change it`);
  }
  if ((current === undefined) === uninstall) return { path, before, after: before };
  const next = { ...servers };
  if (uninstall) delete next.skillar;
  else next.skillar = { serverUrl: url };
  return { path, before, after: JSON.stringify({ ...config, mcpServers: next }, null, 2) + "\n" };
}

async function planRule(path, source, uninstall) {
  const plan = await planFile(path, source);
  if (!uninstall) return plan;
  return { path, before: plan.before, after: null };
}

export async function install(options = {}) {
  const configDir = resolve(options.configDir ?? join(options.home ?? homedir(), ".gemini", "config"));
  const url = endpoint({ SKILLAR_MCP_URL: (options.env ?? process.env).SKILLAR_MCP_URL ?? "https://skillar.sh/mcp" });
  const uninstall = !!options.uninstall;
  const files = [
    await planConfig(join(configDir, "mcp_config.json"), url, uninstall),
    await planRule(join(configDir, "rules", "skillar-discovery.md"), join(here, "rules", "skillar-discovery.md"), uninstall),
  ];
  const summary = planSummary("agy", configDir, files, {
    ...(uninstall ? {} : { authentication: "In agy, run /mcp, select skillar and choose Authenticate." }),
    dryRun: !!options.dryRun,
  });
  if (!options.dryRun) summary.backups = await applyFiles(files);
  return summary;
}

function parse(args) {
  const options = {};
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--dry-run") options.dryRun = true;
    else if (args[i] === "--uninstall") options.uninstall = true;
    else if (args[i] === "--help") options.help = true;
    else if (args[i] === "--config-dir" && args[i + 1] && !args[i + 1].startsWith("--")) options.configDir = args[++i];
    else throw new Error(`Unknown or incomplete argument: ${args[i]}. Use --help.`);
  }
  return options;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const options = parse(process.argv.slice(2));
    if (options.help) console.log("Usage: bun clients/agy/install.mjs [--uninstall] [--config-dir PATH] [--dry-run]\nRegisters hosted Skillar in agy's mcp_config.json and adds a Skillar discovery rule (checked with agy 1.6.4). Conflicting entries and files are preserved. Requires Bun.");
    else console.log(JSON.stringify(await install(options), null, 2));
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
