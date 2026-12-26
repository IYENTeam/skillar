import { accessSync, constants, existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join, delimiter, resolve } from "node:path";
import { resolveSkillarHome } from "../config.js";
import type { PackCtx, PackPlan, RuntimePack } from "../types.js";
import { keptLocal, noop, REMOTE_ALREADY_REGISTERED, remoteConflictWarning, SKILLAR_REMOTE_MCP_URL } from "./json-config.js";

type Env = NodeJS.ProcessEnv;
const BEGIN = "# >>> skillar managed";
const END = "# <<< skillar managed";
const tomlEsc = (v: string) => JSON.stringify(v).slice(1, -1);

function onPath(bin: string, env: Env): string | undefined {
  for (const dir of (env.PATH ?? "").split(delimiter)) {
    if (!dir) continue;
    const p = join(dir, bin);
    try { if (statSync(p).isFile()) { accessSync(p, constants.X_OK); return p; } } catch { /* next */ }
  }
  return undefined;
}

const codexDir = (c: { home: string; env: Env }) => c.env.CODEX_HOME || join(c.home, ".codex");
const configPath = (c: { home: string; env: Env }) => join(codexDir(c), "config.toml");
function readText(p: string): string | null {
  try { return readFileSync(p, "utf8"); } catch { return null; }
}

function realOrResolved(p: string): string {
  try { return realpathSync(p); } catch { return resolve(p); }
}

/** Splits text into the managed block (if any) and the rest. */
function splitManaged(text: string): { outside: string; start: number; end: number } | null {
  const begin = text.includes(BEGIN) ? BEGIN : "# >>> gisool managed";
  const finish = begin === BEGIN ? END : "# <<< gisool managed";
  const s = text.indexOf(begin);
  if (s < 0) return null;
  const e = text.indexOf(finish, s);
  if (e < 0) return null;
  let end = e + finish.length;
  if (text[end] === "\n") end++;
  return { outside: text.slice(0, s) + text.slice(end), start: s, end };
}

const OTEL_RE = /^\s*(\[\[?\s*otel\s*(\]|\.)|otel\s*\.)/m;
const LOOPBACK_URL_RE = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:|\/|$)/;

/** Locates an unmanaged [mcp_servers.skillar]/[mcp_servers.gisool] table and its body. */
function skillarTable(text: string): { start: number; end: number; body: string } | null {
  const m = /^\[\s*mcp_servers\.(?:skillar|gisool)\s*\][^\n]*\n?/m.exec(text);
  if (!m) return null;
  const start = m.index + m[0].length;
  const next = /^\s*\[/m.exec(text.slice(start));
  const end = next ? start + next.index : text.length;
  return { start: m.index, end, body: text.slice(start, end) };
}

/** Remote MCP URL an unmanaged skillar table points at (url key or mcp-remote argv), normalized; null when local/absent. */
function skillarTableRemoteUrl(body: string): string | null {
  const url = /^\s*url\s*=\s*"([^"]*)"/m.exec(body)?.[1] ?? (/mcp-remote/.test(body) ? /https?:\/\/[^"\s\\]+/.exec(body)?.[0] : undefined);
  if (url === undefined || LOOPBACK_URL_RE.test(url)) return null;
  return url.replace(/\/+$/, "");
}

/** A skillar table that starts this package's stdio proxy (`codex mcp add skillar -- skillar mcp-stdio`). */
function skillarTableIsStdio(body: string): boolean {
  return /^\s*command\s*=\s*["'](?:[^"'\n]*[/\\])?(?:skillar|gisool)["']/m.test(body) && /^\s*args\s*=\s*\[\s*["']mcp-stdio["']/m.test(body);
}

/** Returns the retired hosted [mcp_servers.gisul] table, distinct from the local daemon. */
function legacyRemoteTable(text: string): { start: number; end: number; body: string } | null {
  const m = /^\[\s*mcp_servers\.gisul\s*\][^\n]*\n?/m.exec(text);
  if (!m) return null;
  const start = m.index + m[0].length;
  const next = /^\s*\[/m.exec(text.slice(start));
  const end = next ? start + next.index : text.length;
  return { start, end, body: text.slice(start, end) };
}

function remoteRegistered(text: string | null): boolean {
  if (text === null) return false;
  const t = legacyRemoteTable(text);
  if (!t) return false;
  const url = /^\s*url\s*=\s*"([^"]*)"/m.exec(t.body)?.[1];
  if (url) return !/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:|\/|$)/.test(url);
  return /mcp-remote/.test(t.body);
}

// Newest applied skillar init that touched Codex, from the init manifests under $SKILLAR_HOME/backups.
function lastCodexInit(c: { home: string; env: Env }): number | undefined {
  const backups = join(resolveSkillarHome({ ...c.env, HOME: c.home }), "backups");
  let newest: number | undefined;
  let dirs: string[] = [];
  try { dirs = readdirSync(backups); } catch { return undefined; }
  for (const dir of dirs) {
    const text = readText(join(backups, dir, "manifest.json"));
    if (text === null) continue;
    try {
      const m = JSON.parse(text) as { status?: string; createdAt?: string; runtimes?: string[] };
      const at = m.createdAt ? Date.parse(m.createdAt) : NaN;
      if (m.status === "applied" && m.runtimes?.includes("codex") && Number.isFinite(at) && (newest === undefined || at > newest)) newest = at;
    } catch { /* a manifest that does not parse belongs to no applied run */ }
  }
  return newest;
}

// The shared app-server daemon Codex TUIs attach to; OTel is set up once per process, so a daemon older than the
// skillar [otel] block never exports.
function runningDaemon(c: { home: string; env: Env }): { pid: number; startedAt: number } | undefined {
  const text = readText(join(codexDir(c), "app-server-daemon", "app-server.pid"));
  if (text === null) return undefined;
  try {
    const p = JSON.parse(text) as { pid?: number; processIdentity?: { startSeconds?: number } };
    if (typeof p.pid !== "number" || typeof p.processIdentity?.startSeconds !== "number") return undefined;
    process.kill(p.pid, 0);
    return { pid: p.pid, startedAt: p.processIdentity.startSeconds * 1000 };
  } catch {
    return undefined;
  }
}

function block(ctx: PackCtx): string {
  return readFileSync(join(ctx.packageRoot, "packs", "codex", "config.template.toml"), "utf8")
    .replaceAll("{{PORT}}", String(ctx.port)).replaceAll("{{TOKEN}}", tomlEsc(ctx.token));
}

/** Managed block without the local [mcp_servers.skillar] registration, for configs that keep the hosted one. */
function captureOnlyBlock(ctx: PackCtx): string {
  const full = block(ctx);
  const start = full.indexOf("[mcp_servers.skillar]");
  const end = full.indexOf("[otel]");
  return full.slice(0, start) + full.slice(end);
}

export const codexPack: RuntimePack = {
  id: "codex",
  async detect(ctx) {
    const evidence: string[] = [];
    const dir = codexDir(ctx);
    if (existsSync(dir)) evidence.push(dir);
    const bin = onPath("codex", ctx.env);
    if (bin) evidence.push(bin);
    return { installed: evidence.length > 0, evidence, remoteSkillarRegistered: remoteRegistered(readText(configPath(ctx))) };
  },
  async plan(ctx): Promise<PackPlan> {
    const plan: PackPlan = { files: [], commands: [], notes: [], conflicts: [] };
    const path = configPath(ctx);
    const before = readText(path);
    const text = before ?? "";
    const managed = splitManaged(text);
    const outside = managed ? managed.outside : text;
    if (OTEL_RE.test(outside)) {
      plan.conflicts.push({ path, code: "unmanaged_otel", detail: "config.toml already has an unmanaged [otel] table or otel.* keys; refusing to edit" });
      return plan;
    }
    let keepRemoteRegistration = false;
    const table = skillarTable(outside);
    if (table) {
      const remoteUrl = skillarTableRemoteUrl(table.body);
      // A different remote MCP holding the skillar name: hands off this runtime entirely, no abort.
      if (remoteUrl !== null && remoteUrl !== SKILLAR_REMOTE_MCP_URL) return ctx.mcp === "hosted" ? keptLocal(remoteConflictWarning(remoteUrl), "a different remote MCP holds the skillar name") : noop(remoteConflictWarning(remoteUrl));
      // Already pointing at the hosted skillar MCP: keep the registration, still install capture.
      if (remoteUrl === SKILLAR_REMOTE_MCP_URL) {
        keepRemoteRegistration = true;
        plan.notes.push(REMOTE_ALREADY_REGISTERED);
        if (ctx.mcp === "hosted") plan.mcp = { state: "already_hosted" };
      } else {
        plan.conflicts.push({ path, code: "unmanaged_skillar_mcp", detail: "config.toml already has an unmanaged [mcp_servers.skillar] table" });
        return plan;
      }
    }

    // Connected mode: capture-only managed block plus the hosted table at the end of the file; the local daemon table is never written.
    const hostedNow = ctx.mcp === "hosted" && !keepRemoteRegistration;
    const wanted = keepRemoteRegistration || hostedNow ? captureOnlyBlock(ctx) : block(ctx);
    let after: string;
    if (managed) {
      after = text.slice(0, managed.start) + wanted + text.slice(managed.end);
    } else {
      const sep = text === "" ? "" : text.endsWith("\n") ? "\n" : "\n\n";
      after = text + sep + wanted;
    }
    if (hostedNow) {
      after = after.replace(/\s*$/, "") + `\n\n[mcp_servers.skillar]\nurl = "${SKILLAR_REMOTE_MCP_URL}"\nhttp_headers = { "Skillar-Discovery-Version" = "1" }\n`;
      plan.mcp = { state: "hosted" };
    }

    if (ctx.disableRemote) {
      const t = legacyRemoteTable(after);
      if (t && remoteRegistered(after)) {
        const body = /^\s*enabled\s*=.*$/m.test(t.body)
          ? t.body.replace(/^(\s*)enabled\s*=.*$/m, "$1enabled = false")
          : "enabled = false\n" + t.body;
        after = after.slice(0, t.start) + body + after.slice(t.end);
        plan.notes.push("remote skillar MCP entry disabled with enabled = false");
      }
    }
    if (after !== before) plan.files.push({ path, before, after, mode: 0o600 });
    plan.notes.push("codex exec exports OTel events only partially; no Codex hooks are installed (they require trust review)");
    plan.notes.push("skillar serves both MCP 2026-07-28 and legacy initialize; Codex connects with or without the mcp_2026_07_28 feature.");
    if (runningDaemon(ctx)) plan.notes.push("a Codex app-server daemon is running; restart it so attached TUIs export OTel: codex app-server daemon restart");
    return plan;
  },
  async doctorChecks(ctx) {
    const path = configPath(ctx);
    const text = readText(path);
    const managed = text === null ? null : splitManaged(text);
    const inner = managed && text ? text.slice(managed.start, managed.end) : "";
    const endpoint = `http://127.0.0.1:${ctx.port}/ingest/otlp/v1/logs`;
    // A project-local .codex/config.toml counts only when it is a different file from the user-level config (doctor run
    // from $HOME reads the same file), and skillar's own managed block there is not a conflict.
    const localPath = join(process.cwd(), ".codex", "config.toml");
    const local = realOrResolved(localPath) === realOrResolved(path) ? null : readText(localPath);
    const localOutside = local === null ? null : (splitManaged(local)?.outside ?? local);
    const daemon = runningDaemon(ctx);
    const initAt = lastCodexInit(ctx);
    let daemonDetail = "no running Codex app-server daemon";
    let staleDaemon = false;
    if (daemon) {
      staleDaemon = initAt !== undefined && daemon.startedAt < initAt;
      daemonDetail = staleDaemon
        ? `daemon pid ${daemon.pid} started ${new Date(daemon.startedAt).toISOString()}, before skillar init at ${new Date(initAt!).toISOString()}; TUIs attached to it send no prompts. Run: codex app-server daemon restart`
        : `daemon pid ${daemon.pid} started after the last skillar init`;
    }
    return [
      { name: "codex OTel block present", ok: inner.includes("[otel]") && inner.includes(endpoint), detail: managed ? path : `no managed block in ${path}` },
      { name: "codex MCP entry present", ok: ((inner.includes("[mcp_servers.skillar]") || inner.includes("[mcp_servers.gisool]")) && inner.includes(`http://127.0.0.1:${ctx.port}/mcp`))
        || (text !== null && (() => { const t = skillarTable(splitManaged(text)?.outside ?? text); return t !== null && skillarTableRemoteUrl(t.body) === SKILLAR_REMOTE_MCP_URL; })())
        || (text !== null && (() => { const t = skillarTable(text); return t !== null && skillarTableIsStdio(t.body); })()), detail: path },
      { name: "codex [otel] not in project-local config", ok: localOutside === null || !OTEL_RE.test(localOutside),
        detail: local === null ? "no project-local config" : "project-local .codex/config.toml defines otel" },
      { name: "codex app-server daemon loaded the OTel block", ok: !staleDaemon, detail: daemonDetail },
    ];
  },
};
