#!/usr/bin/env bun
import { ensureToken, loadConfig, resolveSkillarHome } from "../config.js";
import type { CliDeps, ExportImportApi } from "../types.js";
import { runDoctor } from "./doctor.js";
import { runInit, serviceInstall, serviceRemove } from "./init.js";
import { runOpen } from "./open.js";
import { createInterface } from "node:readline";
import { type Io, makeCliDeps, packageVersion, processIo, runServe, serviceStatus } from "./serve.js";

export type EvalApi = { runEval(opts: { cases?: string; json?: boolean }, deps: CliDeps): Promise<number> };
export type Loaders = { exportImport(): Promise<ExportImportApi>; evalApi(): Promise<EvalApi> };

const defaultLoaders: Loaders = {
  exportImport: () => import("./export-import.js"),
  evalApi: () => import("./eval.js"),
};

export const HELP = `skillar - local skill router

Usage:
  skillar serve [--port <n>] [--foreground]   run the daemon in the foreground (used by the service)
  skillar open [--print]                      print and open the dashboard URL
  skillar init [--dry-run] [--runtime <id>...] [--no-service] [--disable-remote] [--connect|--no-connect] [--upload|--no-upload] [--local-only]
  skillar init --rollback [--all]             undo the newest (or every) init run
  skillar doctor [--json]                     check service, daemon, packs, index and backups
  skillar service install|remove|status       manage the LaunchAgent / systemd user unit
  skillar mcp-stdio                           stdio MCP proxy to the local daemon
  skillar search-provider set --base-url <url> --model <model>  read the API key from stdin
  skillar search-provider clear              remove the saved local search provider
  skillar export <dir> [--with-history]
  skillar import <dir> [--dry-run]
  skillar repair-loads --from <ms> --to <ms> [--limit <n>] [--session <id>...] [--after <event-id>] [--json]
  skillar eval [--cases <file>] [--json]
  skillar sync connect                      connect this device by one browser approval (asks about upload; default off)
  skillar sync connect --grant-file <path>  advanced: connect with a downloaded grant file instead
  skillar sync status|prepare|run|backfill|pause|rollback|disconnect
  skillar sync run --resume                  clear a pause and resume upload
  skillar sync restore --destination <db> --source-domain <id> --snapshot-id <id>
  skillar skills preview --package <export.json> --destination-root <dir> --plan <file> [--allow-overwrite]
  skillar skills push-preview --source-dir <dir> --plan <file> [--skill-id <uuid>]
  skillar skills push --plan <file> --allow-private-upload
  skillar skills sync-plan [--json] [--include <root>/<dir>]          dry run: which local skills a connected-mode sync would include (no network, no writes)
                                            asks for one browser approval when skills scopes are missing
  skillar skills pull --skill-id <uuid> --output <export.json> [--version <digest>]
                                            same one-link approval when the read scope is missing
  skillar skills apply --plan <file>          apply locally; no cloud acknowledgement
  skillar skills rollback --receipt <file>   restore only matching installed files
  skillar --help | --version
`;

class UsageError extends Error {
  readonly code = "usage";
}

type Parsed = { flags: Set<string>; values: Map<string, string[]>; positional: string[] };

function parseArgs(args: string[], spec: { flags: string[]; values?: string[]; multi?: string[] }): Parsed {
  const parsed: Parsed = { flags: new Set(), values: new Map(), positional: [] };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (spec.flags.includes(arg)) parsed.flags.add(arg);
    else if (spec.values?.includes(arg) || spec.multi?.includes(arg)) {
      const list = parsed.values.get(arg) ?? [];
      const multi = spec.multi?.includes(arg);
      let took = 0;
      while (i + 1 < args.length && !args[i + 1]!.startsWith("--") && (multi || took === 0)) {
        list.push(...args[++i]!.split(",").filter(Boolean));
        took++;
      }
      if (took === 0) throw new UsageError(`${arg} needs a value`);
      parsed.values.set(arg, list);
    } else if (arg.startsWith("--")) throw new UsageError(`unknown option ${arg}`);
    else parsed.positional.push(arg);
  }
  return parsed;
}

function oneDir(p: Parsed, command: string): string {
  if (p.positional.length !== 1) throw new UsageError(`${command} needs exactly one <dir>`);
  return p.positional[0]!;
}

/** Interactive terminals get a prompt channel; piped/test runs stay non-interactive. */
function defaultIo(): Io {
  if (process.stdin.isTTY !== true) return processIo;
  return {
    ...processIo,
    ask: (question: string) => new Promise<string>(resolve => {
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      rl.question(question, answer => { rl.close(); resolve(answer); });
    }),
  };
}

export async function runMain(argv: string[], opts: { env?: NodeJS.ProcessEnv; io?: Io; loaders?: Loaders } = {}): Promise<number> {
  const env = opts.env ?? process.env;
  const io = opts.io ?? defaultIo();
  const loaders = opts.loaders ?? defaultLoaders;
  const [command, ...rest] = argv;
  try {
    switch (command) {
      case "hook-post": {
        const { postHook } = await import("./hook-post.js");
        await postHook(rest[0] ?? "unknown");
        return 0;
      }
      case undefined:
      case "--help":
      case "-h":
      case "help":
        io.out(HELP);
        return command === undefined ? 1 : 0;
      case "--version":
      case "-v":
        io.out(packageVersion() + "\n");
        return 0;
      case "serve": {
        const p = parseArgs(rest, { flags: ["--foreground"], values: ["--port"] });
        const raw = p.values.get("--port")?.[0];
        const port = raw === undefined ? undefined : Number(raw);
        if (port !== undefined && !(Number.isInteger(port) && port > 0 && port < 65536)) throw new UsageError(`invalid --port ${raw}`);
        return await runServe({ port }, env, io);
      }
      case "open": {
        const p = parseArgs(rest, { flags: ["--print"] });
        return await runOpen({ print: p.flags.has("--print") }, env, io);
      }
      case "init": {
        const p = parseArgs(rest, { flags: ["--dry-run", "--rollback", "--all", "--no-service", "--disable-remote", "--connect", "--no-connect", "--upload", "--no-upload", "--local-only"], multi: ["--runtime"] });
        if (p.flags.has("--connect") && p.flags.has("--no-connect")) throw new UsageError("--connect and --no-connect cannot be used together");
        if (p.flags.has("--local-only") && p.flags.has("--connect")) throw new UsageError("--local-only and --connect cannot be used together");
        if (p.flags.has("--upload") && p.flags.has("--no-upload")) throw new UsageError("--upload and --no-upload cannot be used together");
        if (p.positional.length) throw new UsageError(`unexpected argument ${p.positional[0]}`);
        if (p.flags.has("--all") && !p.flags.has("--rollback")) throw new UsageError("--all is only valid with --rollback");
        return await runInit({
          dryRun: p.flags.has("--dry-run"), rollback: p.flags.has("--rollback"), all: p.flags.has("--all"),
          noService: p.flags.has("--no-service"), disableRemote: p.flags.has("--disable-remote"), runtimes: p.values.get("--runtime") ?? [],
          connect: p.flags.has("--connect") ? true : p.flags.has("--no-connect") ? false : undefined,
          upload: p.flags.has("--upload") ? true : p.flags.has("--no-upload") ? false : undefined,
          localOnly: p.flags.has("--local-only"),
        }, env, io);
      }
      case "doctor": {
        const p = parseArgs(rest, { flags: ["--json"] });
        return await runDoctor({ json: p.flags.has("--json") }, env, io);
      }
      case "service": {
        const [sub, ...subRest] = rest;
        const p = parseArgs(subRest, { flags: ["--dry-run"] });
        if (sub === "install") return await serviceInstall({ dryRun: p.flags.has("--dry-run") }, env, io);
        if (sub === "remove") return await serviceRemove(env, io);
        if (sub === "status") return serviceStatus(env, io);
        throw new UsageError("service needs install, remove, or status");
      }
      case "mcp-stdio": {
        parseArgs(rest, { flags: [] });
        const config = loadConfig(env);
        const { runStdioProxy } = await import("../mcp/stdio-proxy.js");
        await runStdioProxy({ port: config.port, token: ensureToken(resolveSkillarHome(env)) });
        return 0;
      }
      case "export": {
        const p = parseArgs(rest, { flags: ["--with-history"] });
        const dir = oneDir(p, "export");
        return await (await loaders.exportImport()).runExport(dir, { withHistory: p.flags.has("--with-history") }, makeCliDeps(env));
      }
      case "import": {
        const p = parseArgs(rest, { flags: ["--dry-run"] });
        const dir = oneDir(p, "import");
        return await (await loaders.exportImport()).runImport(dir, { dryRun: p.flags.has("--dry-run") }, makeCliDeps(env));
      }
      case "repair-loads": {
        const p = parseArgs(rest, { flags: ["--json"], values: ["--from", "--to", "--limit", "--after"], multi: ["--session"] });
        if (p.positional.length) throw new UsageError(`unexpected argument ${p.positional[0]}`);
        const integer = (name: string, fallback?: number): number => {
          const values = p.values.get(name);
          if (values === undefined && fallback !== undefined) return fallback;
          if (values?.length !== 1 || !/^\d+$/.test(values[0]!)) throw new UsageError(`${name} needs one nonnegative integer`);
          const value = Number(values[0]);
          if (!Number.isSafeInteger(value)) throw new UsageError(`${name} must be a safe integer`);
          return value;
        };
        const from = integer("--from"), to = integer("--to"), limit = integer("--limit", 100);
        if (from >= to) throw new UsageError("--from must be less than --to");
        if (limit < 1 || limit > 1000) throw new UsageError("--limit must be between 1 and 1000");
        const after = p.values.get("--after");
        if (after !== undefined && after.length !== 1) throw new UsageError("--after needs one event ID");
        const sessionIds = p.values.get("--session");
        if (sessionIds !== undefined && sessionIds.length === 0) throw new UsageError("--session needs a session ID");
        const store = makeCliDeps(env).openStore();
        try {
          const result = store.reconcileLoads({ from, to, limit,
            ...(after ? { after: after[0]! } : {}), ...(sessionIds ? { sessionIds } : {}) });
          const report = { examined: result.examined, repaired: result.repaired, pending: result.count, next: result.next };
          io.out(p.flags.has("--json") ? JSON.stringify(report) + "\n"
            : `examined: ${report.examined}; repaired: ${report.repaired}; pending in batch: ${report.pending}; next: ${report.next ?? "none"}\n`);
          return 0;
        } finally {
          store.close();
        }
      }
      case "eval": {
        const p = parseArgs(rest, { flags: ["--json"], values: ["--cases"] });
        const cases = p.values.get("--cases")?.[0];
        return await (await loaders.evalApi()).runEval({ ...(cases ? { cases } : {}), json: p.flags.has("--json") }, makeCliDeps(env));
      }
      case "sync":
        return await (await import("./sync.js")).runSync(rest, env, io);
      case "search-provider":
        return await (await import("./search-provider.js")).runSearchProvider(rest, io, env);
      case "skills":
        return await (await import("./private-skills.js")).runPrivateSkills(rest, io, env);
      default:
        throw new UsageError(`unknown command ${command}`);
    }
  } catch (error) {
    if (error instanceof UsageError) {
      io.err(`usage: ${error.message}\n\n${HELP}`);
      return 2;
    }
    const code = (error as { code?: unknown }).code;
    const message = (error as Error).message ?? String(error);
    io.err(`error: ${typeof code === "string" && !message.startsWith(code) ? `${code}: ` : ""}${message}\n`);
    return 1;
  }
}

if (import.meta.main) {
  process.exitCode = await runMain(process.argv.slice(2));
  if (process.argv[2] === "hook-post") process.exit(process.exitCode);
}
