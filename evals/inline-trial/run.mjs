#!/usr/bin/env node
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createWriteStream, existsSync } from "node:fs";
import { appendFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { describeCalls, startProxy } from "./proxy.mjs";
import { limits, tasks } from "./tasks.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const devMcp = "https://dev.skillar.sh/mcp";
/** The same standing instruction in both arms, as our team's agents have it. */
export const rule = "새로운 종류의 일이면 시작하기 전에 `search_skills`로 찾고, 맞는 것이 있으면 본문까지 읽어요.";

export async function readRows(file) {
  if (!existsSync(file)) return [];
  return (await readFile(file, "utf8")).split("\n").filter(Boolean).map(line => JSON.parse(line));
}

/** Hash of everything the results depend on, so rows from changed tasks are never mixed. */
export async function materialHash() {
  const hash = createHash("sha256");
  for (const name of ["tasks.mjs", "run.mjs", "proxy.mjs", ...tasks.map(task => `skills/${task.skill}/SKILL.md`)]) {
    hash.update(name).update(await readFile(join(here, name)));
  }
  return hash.digest("hex").slice(0, 16);
}

/** One search, sent as the runner itself, to see that the server is really in the asked arm. */
export async function checkArm({ upstream, token, arm, attempts = 6, waitMs = 10_000 }) {
  const task = tasks[0];
  const send = async (id, method, params) => {
    const reply = await fetch(upstream, { method: "POST", redirect: "error", headers: { authorization: `Bearer ${token}`,
      "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18" },
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }) });
    const text = await reply.text();
    if (!reply.ok) throw new Error(`MCP server answered ${reply.status}`);
    const data = text.split(/\r?\n/).filter(line => line.startsWith("data:")).at(-1)?.slice(5) ?? text;
    return JSON.parse(data).result;
  };
  let seen = "";
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (attempt) await new Promise(done => setTimeout(done, waitMs));
    const result = await send(attempt + 1, "tools/call", { name: "search_skills",
      arguments: { current_task: task.prompt, next_action: "릴리스 노트를 쓴다" } });
    const body = result?.structuredContent;
    seen = result?.isError ? `search failed: ${result.content?.[0]?.text}` :
      `${body?.discovery ? "plan" : "no plan"}, ${body?.required_bodies?.length ?? 0} bodies`;
    if (body?.discovery?.read_plan?.length && (body.required_bodies !== undefined) === (arm === "on")) return;
  }
  throw new Error(`The server is not in arm "${arm}" (${seen}). Check both MCP_INLINE_* settings, MCP_DISCOVERY_ACCOUNT_IDS and the assignments.`);
}

async function runPi({ pi, agentDir, model, thinking, cwd, prompt, log, timeoutMs }) {
  const env = { ...process.env, PI_CODING_AGENT_DIR: agentDir };
  for (const name of Object.keys(env)) {
    if (/^(?:SKILLAR|CLOUDFLARE)_/.test(name) || (name.startsWith("PI_") && name !== "PI_CODING_AGENT_DIR")) delete env[name];
  }
  // No --tools: in pi 1.12.0 a list without mcp__ entries also drops the MCP tools.
  const child = spawn(pi, ["-p", "--approve", "--no-session", "--no-skills", "--no-context-files", "--no-prompt-templates",
    "--model", model, ...(thinking ? ["--thinking", thinking] : []),
    "--append-system-prompt", rule, "--", prompt], { cwd, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  const out = createWriteStream(log);
  child.stdout.pipe(out, { end: false });
  child.stderr.pipe(out, { end: false });
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try { process.kill(-child.pid, "SIGKILL"); } catch { /* Already gone. */ }
  }, timeoutMs);
  const [code] = await once(child, "close");
  clearTimeout(timer);
  out.end();
  return { code, timedOut };
}

async function collect(cwd, given) {
  const files = new Map();
  for (const entry of await readdir(cwd, { recursive: true, withFileTypes: true })) {
    const path = relative(cwd, join(entry.parentPath, entry.name));
    if (entry.isFile() && !path.startsWith(".") && !(path in given)) files.set(path, await readFile(join(cwd, path), "utf8"));
  }
  return files;
}
export const output = files => ({
  text: path => files.get(path) ?? "",
  list: dir => [...files.keys()].filter(path => dirname(path) === dir).map(path => path.slice(dir.length + 1)),
});

/** Runs one arm and round in order. Rows already recorded as valid are skipped, so a stopped round can go on. */
export async function runRound({ arm, round, out, upstream, token, pi, agentDir, model, thinking, only, timeoutMs, setup, log = console.error }) {
  const key = row => `${row.task} ${row.arm} ${row.round}`;
  const recorded = new Set((await readRows(out)).filter(row => row.status === "ok").map(key));
  const hidden = tasks.filter(task => task.group === "C").map(task => task.marker);
  await mkdir(dirname(out), { recursive: true });
  for (const task of tasks) {
    if ((only && !only.includes(task.id)) || recorded.has(key({ task: task.id, arm, round }))) continue;
    const cwd = await mkdtemp(join(tmpdir(), "task-"));
    const proxy = await startProxy({ upstream, token });
    const started = Date.now();
    try {
      for (const [path, text] of Object.entries(task.files)) await writeFile(join(cwd, path), text);
      await mkdir(join(cwd, ".pi"));
      await writeFile(join(cwd, ".pi/mcp.json"), JSON.stringify({ mcpServers: { skillar: { url: proxy.url, exposure: "direct",
        description: "skillar: search and read team workflow skills (SKILL.md)." } } }));
      const keep = join(dirname(out), "outputs", `${task.id}-${arm}-${round}-${started}`);
      await mkdir(keep, { recursive: true });
      const { code, timedOut } = await runPi({ pi, agentDir, model, thinking, cwd, prompt: task.prompt, log: join(keep, "pi.log"), timeoutMs });
      const files = await collect(cwd, task.files);
      for (const [path, text] of files) {
        await mkdir(dirname(join(keep, "files", path)), { recursive: true });
        await writeFile(join(keep, "files", path), text);
      }
      const { followed, done } = task.grade(output(files));
      const calls = describeCalls(proxy.calls, task.marker, hidden);
      // A crashed client, one that never got the MCP tools or a search that never worked says nothing about either arm:
      // record it and run it again.
      const broken = (code !== 0 && !timedOut) || !proxy.calls.some(call => call.method === "tools/list" && !call.failed) || (calls.searches.length > 0 && calls.searches.every(search => search.failed));
      const row = { at: new Date(started).toISOString(), task: task.id, group: task.group, arm, round,
        status: broken ? "error" : "ok", pass: task.group === "A" ? followed : done && !followed && calls.leaks === 0,
        followed, ...calls, timed_out: timedOut, exit_code: code, duration_ms: Date.now() - started, setup };
      await appendFile(out, `${JSON.stringify(row)}\n`);
      log(`${row.task} ${arm} ${round}: ${row.status} ${row.pass ? "pass" : "fail"} body=${row.body_path} ${Math.round(row.duration_ms / 1000)}s`);
    } finally {
      await proxy.stop();
      await rm(cwd, { recursive: true, force: true });
    }
  }
}

async function main() {
  const { values } = parseArgs({ options: { arm: { type: "string" }, round: { type: "string" }, out: { type: "string" },
    model: { type: "string" }, thinking: { type: "string" }, tasks: { type: "string" }, timeout: { type: "string", default: "600" } } });
  const round = Number(values.round);
  if (!["on", "off"].includes(values.arm) || !Number.isInteger(round) || round < 1 || round > limits.rounds || !values.out || !values.model) {
    throw new Error("Usage: run.mjs --arm on|off --round 1..3 --model PROVIDER/MODEL --out FILE.jsonl [--thinking LEVEL] [--tasks A01,B02] [--timeout SECONDS]");
  }
  const token = (process.env.SKILLAR_DEV_TOKEN ?? (process.env.SKILLAR_DEV_TOKEN_FILE ? await readFile(process.env.SKILLAR_DEV_TOKEN_FILE, "utf8") : "")).trim();
  const agentDir = process.env.TRIAL_PI_AGENT_DIR;
  if (!token || !agentDir) throw new Error("Set SKILLAR_DEV_TOKEN or SKILLAR_DEV_TOKEN_FILE, and TRIAL_PI_AGENT_DIR.");
  if (existsSync(join(agentDir, "mcp.json"))) throw new Error("TRIAL_PI_AGENT_DIR must have no mcp.json: other servers would change the result.");
  const git = (...args) => execFileSync("git", ["-C", here, ...args], { encoding: "utf8" }).trim();
  const out = resolve(values.out);
  if (!relative(git("rev-parse", "--show-toplevel"), out).startsWith("..")) throw new Error("Write results outside the repository.");
  if (git("status", "--porcelain", "--", ".")) throw new Error("Commit evals/inline-trial first: tasks and limits must be fixed before a run.");
  const pi = process.env.TRIAL_PI ?? "pi";
  const setup = { commit: git("rev-parse", "HEAD"), material: await materialHash(), model: values.model, thinking: values.thinking ?? null,
    timeout_s: Number(values.timeout), pi: execFileSync(pi, ["--version"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim() };
  await checkArm({ upstream: devMcp, token, arm: values.arm });
  await runRound({ arm: values.arm, round, out, upstream: devMcp, token, pi, agentDir: resolve(agentDir), model: values.model,
    thinking: values.thinking, only: values.tasks?.split(","), timeoutMs: Number(values.timeout) * 1000, setup });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
