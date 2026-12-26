import { existsSync, lstatSync, readFileSync } from "node:fs";
import { homedir, userInfo } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { keptLocal, localServerName, noop, REMOTE_ALREADY_REGISTERED, remoteConflictWarning, remoteEntryUrl, SKILLAR_REMOTE_MCP_URL } from "./json-config.js";
import type { McpOutcome, PackCtx, PackPlan, PackPlanFile, RuntimeId, RuntimePack } from "../types.js";

export type PiPackSpec = {
  id: "omo" | "gajae";
  /** Agent directory (same resolution as clients/runtime-install.mjs resolveAgentDir). */
  agentDir(home: string, env: NodeJS.ProcessEnv): string;
  /** Directory name under <agentDir>/extensions. */
  extensionName: string;
  /** Marker path (relative to home) whose presence signals an install. */
  installMarker: string;
};

const EXT_FILES = ["index.js", "discovery.md"] as const;
const isObject = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

function readOrNull(path: string): string | null {
  try {
    if (!lstatSync(path).isFile()) return null;
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
}

/** An overridden HOME (sandbox, test, isolated dry run) means detection must stay inside it:
 *  runtime-dir env vars exported by the real shell must not escape the override.
 *  Compares against the OS account home (userInfo), not homedir(): homedir() itself
 *  follows $HOME on POSIX, which would see every HOME override as "not redirected". */
function homeRedirected(home: string): boolean {
  let osHome: string;
  try {
    osHome = userInfo().homedir;
  } catch {
    osHome = homedir();
  }
  return resolve(home) !== resolve(osHome);
}

export function resolveOmoAgentDir(home: string, env: NodeJS.ProcessEnv): string {
  if (!homeRedirected(home)) {
    for (const name of ["OMO_CODING_AGENT_DIR", "SENPI_CODING_AGENT_DIR", "PI_CODING_AGENT_DIR"]) {
      const v = env[name]?.trim();
      if (v) return resolve(v);
    }
  }
  return join(home, ".omo", "agent");
}

export function resolveGajaeAgentDir(home: string, env: NodeJS.ProcessEnv): string {
  const explicit = env.GJC_CONFIG_DIR?.trim() || env.PI_CONFIG_DIR?.trim();
  // Malformed relative config dirs are rejected even under a sandbox HOME: the shape is invalid either way.
  if (explicit && (isAbsolute(explicit) || explicit.split(/[\\/]/).some(part => ["", ".", ".."].includes(part)))) {
    throw new Error("Use GJC_CODING_AGENT_DIR for an explicit Gajae profile path");
  }
  if (!homeRedirected(home)) {
    for (const name of ["GJC_CODING_AGENT_DIR", "PI_CODING_AGENT_DIR"]) {
      const v = env[name]?.trim();
      if (v) return resolve(v);
    }
    if (explicit) return join(home, explicit, "agent");
  }
  return join(home, ".gjc", "agent");
}

function isLoopbackUrl(raw: string): boolean {
  try {
    const host = new URL(raw).hostname.replace(/^\[|\]$/g, "");
    return host === "localhost" || host === "::1" || host.startsWith("127.");
  } catch {
    return false;
  }
}

function isRemoteSkillar(server: unknown): boolean {
  if (!isObject(server)) return false;
  if (typeof server.url === "string") return !isLoopbackUrl(server.url);
  const argv = [server.command, ...(Array.isArray(server.args) ? server.args : [])];
  return argv.some(a => typeof a === "string" && a.includes("mcp-remote"));
}

function parseConfig(text: string | null): Record<string, unknown> | undefined {
  if (text === null) return {};
  try {
    const v = JSON.parse(text);
    return isObject(v) && (v.mcpServers === undefined || isObject(v.mcpServers)) ? v : undefined;
  } catch {
    return undefined;
  }
}

export function createPiPack(spec: PiPackSpec): RuntimePack {
  const extDir = (agentDir: string) => join(agentDir, "extensions", existsSync(join(agentDir, "extensions", "gisool")) ? "gisool" : spec.extensionName);
  return {
    id: spec.id as RuntimeId,
    async detect({ home, env }) {
      let agentDir: string;
      try { agentDir = spec.agentDir(home, env); } catch { return { installed: false, evidence: [], remoteSkillarRegistered: false }; }
      const evidence = [agentDir, join(home, spec.installMarker)].filter(p => existsSync(p));
      const cfg = parseConfig(readOrNull(join(agentDir, "mcp.json")));
      const servers = isObject(cfg?.mcpServers) ? cfg.mcpServers : {};
      return { installed: evidence.length > 0, evidence, remoteSkillarRegistered: isRemoteSkillar(servers.gisul) || isRemoteSkillar(servers.skillar) };
    },
    async plan(ctx: PackCtx): Promise<PackPlan> {
      const plan: PackPlan = { files: [], commands: [], notes: [], conflicts: [] };
      let agentDir: string;
      try { agentDir = spec.agentDir(ctx.home, ctx.env); } catch (e) {
        plan.conflicts.push({ path: ctx.home, code: "agent_dir_unresolved", detail: (e as Error).message });
        return plan;
      }
      const mcpPath = join(agentDir, "mcp.json");
      const before = readOrNull(mcpPath);
      const cfg = parseConfig(before);
      if (!cfg) {
        plan.conflicts.push({ path: mcpPath, code: "invalid_mcp_config", detail: "mcp.json is not a JSON object with an mcpServers map; left untouched" });
        return plan;
      }
      const servers: Record<string, unknown> = { ...(isObject(cfg.mcpServers) ? cfg.mcpServers : {}) };
      const remoteUrl = remoteEntryUrl(servers.skillar, ["url"]);
      const hosted = ctx.mcp === "hosted";
      if (remoteUrl !== null && remoteUrl !== SKILLAR_REMOTE_MCP_URL) return hosted ? keptLocal(remoteConflictWarning(remoteUrl), "a different remote MCP holds the skillar name") : noop(remoteConflictWarning(remoteUrl));
      if (remoteUrl === null && isRemoteSkillar(servers.skillar)) return hosted ? keptLocal(remoteConflictWarning("unparsed remote target"), "an existing remote bridge holds the skillar name") : noop(remoteConflictWarning("unparsed remote target"));
      let mcpOutcome: McpOutcome | undefined;
      // Already pointing at the hosted skillar MCP: keep the registration, still install capture.
      if (remoteUrl === SKILLAR_REMOTE_MCP_URL) {
        plan.notes.push(REMOTE_ALREADY_REGISTERED);
        mcpOutcome = { state: "already_hosted" };
      } else if (hosted) {
        const local = localServerName(servers);
        if (local !== "skillar") delete servers[local];
        servers.skillar = { type: "http", url: SKILLAR_REMOTE_MCP_URL, headers: { "Skillar-Discovery-Version": "1" } };
        mcpOutcome = { state: "hosted" };
      } else {
        servers[localServerName(servers)] = { type: "http", url: `http://127.0.0.1:${ctx.port}/mcp`, headers: { Authorization: `Bearer ${ctx.token}`, "Skillar-Discovery-Version": "1" } };
      }
      if (ctx.disableRemote && isRemoteSkillar(servers.gisul)) {
        servers.gisul = { ...(servers.gisul as Record<string, unknown>), enabled: false };
        plan.notes.push("legacy remote gisul entry set to enabled:false (original definition kept)");
      }
      const mcpAfter = JSON.stringify({ ...cfg, mcpServers: servers }, null, 2) + "\n";
      const mcpUnchanged = before !== null && JSON.stringify(JSON.parse(before)) === JSON.stringify({ ...cfg, mcpServers: servers });
      if (!mcpUnchanged) plan.files.push({ path: mcpPath, before, after: mcpAfter, mode: 0o600 });

      const dir = extDir(agentDir);
      const source = join(ctx.packageRoot, "packs", spec.id, "extension");
      const add = (path: string, after: string): void => {
        const f: PackPlanFile = { path, before: readOrNull(path), after, mode: 0o644 };
        plan.files.push(f);
      };
      // Connected mode: the discovery guidance must describe the hosted (account) search, not this machine.
      const guidance = (text: string) => (mcpOutcome ? text.replace("skillar searches skills on this machine through MCP 2026-07-28.", "skillar searches skills in your connected skillar.sh account through MCP 2026-07-28.") : text);
      for (const name of EXT_FILES) add(join(dir, name), guidance(readFileSync(join(source, name), "utf8")));
      if (mcpOutcome) plan.mcp = mcpOutcome;
      add(join(dir, "config.json"), JSON.stringify({ port: ctx.port }, null, 2) + "\n");
      plan.notes.push(`extension forwarder installed at ${dir}; it reads the token from $SKILLAR_HOME/token at load`);
      return plan;
    },
    async doctorChecks({ home, env, port }) {
      const checks: { name: string; ok: boolean; detail: string }[] = [];
      let agentDir: string;
      try { agentDir = spec.agentDir(home, env); } catch (e) {
        return [{ name: `${spec.id} agent dir`, ok: false, detail: (e as Error).message }];
      }
      const cfg = parseConfig(readOrNull(join(agentDir, "mcp.json")));
      const entry = isObject(cfg?.mcpServers) ? cfg.mcpServers[localServerName(cfg.mcpServers)] : undefined;
      const want = `http://127.0.0.1:${port}/mcp`;
      const url = isObject(entry) ? entry.url : undefined;
      checks.push({ name: `${spec.id} mcp.json skillar`, ok: url === want, detail: url === want ? want : `expected ${want}, found ${String(url)}` });
      const idx = join(extDir(agentDir), "index.js");
      checks.push({ name: `${spec.id} extension forwarder`, ok: existsSync(idx), detail: idx });
      const cfgPath = join(extDir(agentDir), "config.json");
      let cfgPort: unknown;
      try { cfgPort = JSON.parse(readOrNull(cfgPath) ?? "{}").port; } catch { /* reported below */ }
      checks.push({ name: `${spec.id} extension port`, ok: cfgPort === port, detail: cfgPort === port ? String(port) : `expected ${port}, found ${String(cfgPort)}` });
      return checks;
    },
  };
}

export const omoPack: RuntimePack = createPiPack({
  id: "omo",
  agentDir: resolveOmoAgentDir,
  extensionName: "skillar",
  installMarker: ".omo",
});
