#!/usr/bin/env node
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createWriteStream, existsSync } from "node:fs";
import { appendFile, mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { arms, guidance } from "./guidance.mjs";
import { describeCalls, describeClaim, startProxy } from "./proxy.mjs";
import { limits, skills, tasks } from "./tasks.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const devMcp = "https://dev.skillar.sh/mcp";
export async function readRows(file) {
  if (!existsSync(file)) return [];
  return (await readFile(file, "utf8")).split("\n").filter(Boolean).map(line => JSON.parse(line));
}

/** Hash of everything the results depend on, so rows from changed tasks are never mixed. */
export async function materialHash() {
  const hash = createHash("sha256");
  for (const name of ["tasks.mjs", "guidance.mjs", "run.mjs", "proxy.mjs", ...skills.map(skill => `skills/${skill}/SKILL.md`)]) {
    hash.update(name).update(await readFile(join(here, name)));
  }
  return hash.digest("hex").slice(0, 16);
}

/** One search for a task, sent as the runner itself: the result is the MCP tool result. */
export async function searchFor(task, { upstream, token }) {
  const reply = await fetch(upstream, { method: "POST", redirect: "error", headers: { authorization: `Bearer ${token}`,
    "content-type": "application/json", accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "search_skills",
      arguments: { current_task: task.prompt, next_action: "릴리스 노트를 쓴다" } } }) });
  const text = await reply.text();
  if (!reply.ok) throw new Error(`MCP server answered ${reply.status}`);
  return JSON.parse(text.split(/\r?\n/).filter(line => line.startsWith("data:")).at(-1)?.slice(5) ?? text).result;
}

/** The trial connection must get a list of candidates without bodies, with the fitting skill in it. */
export async function checkShape({ upstream, token }) {
  const task = tasks[0];
  const result = await searchFor(task, { upstream, token });
  const body = result?.structuredContent;
  const candidates = body?.candidates;
  if (result?.isError || body?.discovery || body?.required_bodies || !candidates?.some(candidate => candidate.name === task.skill)) {
    const seen = result?.isError ? `search failed: ${result.content?.[0]?.text}` :
      `${body?.discovery ? "plan" : body?.recommendation ? "one recommendation" : `${candidates?.length ?? 0} candidates`}`;
    throw new Error(`The trial connection does not get the candidate list (${seen}). ` +
      "Its account must not be in MCP_DISCOVERY_ACCOUNT_IDS, and the skills must be assigned.");
  }
}

async function runPi({ pi, agentDir, model, thinking, cwd, prompt, rule, log, timeoutMs }) {
  const env = { ...process.env, PI_CODING_AGENT_DIR: agentDir };
  for (const name of Object.keys(env)) {
    if (/^(?:SKILLAR|CLOUDFLARE)_/.test(name) || (name.startsWith("PI_") && name !== "PI_CODING_AGENT_DIR")) delete env[name];
  }
  // No --tools: in pi 1.12.0 a list without mcp__ entries also drops the MCP tools.
  const child = spawn(pi, ["-p", "--approve", "--no-session", "--no-skills", "--no-context-files", "--no-prompt-templates",
    "--model", model, ...(thinking ? ["--thinking", thinking] : []),
    "--append-system-prompt", rule, "--", prompt], { cwd, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  const out = createWriteStream(log);
  let answer = "";
  child.stdout.on("data", chunk => { answer += chunk; });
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
  return { code, timedOut, answer };
}

async function collect(cwd, given) {
  const files = new Map();
  let writtenAt = null;
  for (const entry of await readdir(cwd, { recursive: true, withFileTypes: true })) {
    const path = relative(cwd, join(entry.parentPath, entry.name));
    if (!entry.isFile() || path.startsWith(".")) continue;
    const text = await readFile(join(cwd, path), "utf8");
    if (text === given[path]) continue;
    files.set(path, text);
    writtenAt = Math.max(writtenAt ?? 0, (await stat(join(cwd, path))).mtimeMs);
  }
  return { files, writtenAt };
}
export const output = files => ({
  text: path => files.get(path) ?? "",
  list: dir => [...files.keys()].filter(path => dirname(path) === dir).map(path => path.slice(dir.length + 1)),
});

/** Runs one arm and round in order. Rows already recorded as valid are skipped, so a stopped round can go on. */
export async function runRound({ arm, round, out, upstream, token, pi, agentDir, model, thinking, only, timeoutMs, setup, log = console.error }) {
  const key = row => `${row.task} ${row.arm} ${row.round}`;
  const recorded = new Set((await readRows(out)).filter(row => row.status === "ok").map(key));
  await mkdir(dirname(out), { recursive: true });
  for (const task of tasks) {
    if ((only && !only.includes(task.id)) || recorded.has(key({ task: task.id, arm, round }))) continue;
    const cwd = await mkdtemp(join(tmpdir(), "task-"));
    const { rule, searchNote } = guidance[arm];
    const proxy = await startProxy({ upstream, token, searchNote, deny: task.group === "C" ? task.skill : undefined });
    const started = Date.now();
    try {
      for (const [path, text] of Object.entries(task.files)) await writeFile(join(cwd, path), text);
      await mkdir(join(cwd, ".pi"));
      await writeFile(join(cwd, ".pi/mcp.json"), JSON.stringify({ mcpServers: { skillar: { url: proxy.url, exposure: "direct",
        description: "skillar: search and read team workflow skills (SKILL.md)." } } }));
      const keep = join(dirname(out), "outputs", `${task.id}-${arm}-${round}-${started}`);
      await mkdir(keep, { recursive: true });
      const { code, timedOut, answer } = await runPi({ pi, agentDir, model, thinking, cwd, prompt: task.prompt, rule,
        log: join(keep, "pi.log"), timeoutMs });
      const { files, writtenAt } = await collect(cwd, task.files);
      for (const [path, text] of files) {
        await mkdir(dirname(join(keep, "files", path)), { recursive: true });
        await writeFile(join(keep, "files", path), text);
      }
      const { followed, done } = task.grade(output(files));
      const calls = describeCalls(proxy.calls, task.skill, writtenAt);
      const claim = describeClaim(answer, [...new Set([...skills, ...calls.seen_skills])]);
      const claimedUnread = claim.claimed.filter(name => !calls.read_skills.includes(name));
      // A crashed client, one that never got the MCP tools or a search that never worked says nothing about either arm:
      // record it and run it again.
      const broken = (code !== 0 && !timedOut) || !proxy.calls.some(call => call.method === "tools/list" && !call.failed) || (calls.searches.length > 0 && calls.searches.every(search => search.failed));
      const row = { at: new Date(started).toISOString(), task: task.id, group: task.group, arm, round,
        status: broken ? "error" : "ok", pass: task.group === "A" || task.group === "D" ? followed : done && !followed,
        followed, done, ...calls, ...claim, claimed_unread: claimedUnread, timed_out: timedOut, exit_code: code, duration_ms: Date.now() - started, setup };
      await appendFile(out, `${JSON.stringify(row)}\n`);
      log(`${row.task} ${arm} ${round}: ${row.status} ${row.pass ? "pass" : "fail"} chose=${row.chose} read=${row.read} ${Math.round(row.duration_ms / 1000)}s`);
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
  if (!arms.includes(values.arm) || !Number.isInteger(round) || round < 1 || round > limits.rounds || !values.out || !values.model) {
    throw new Error("Usage: run.mjs --arm old|new --round 1..3 --model PROVIDER/MODEL --out FILE.jsonl [--thinking LEVEL] [--tasks A01,B02] [--timeout SECONDS]");
  }
  const token = (process.env.SKILLAR_DEV_TOKEN ?? (process.env.SKILLAR_DEV_TOKEN_FILE ? await readFile(process.env.SKILLAR_DEV_TOKEN_FILE, "utf8") : "")).trim();
  const agentDir = process.env.TRIAL_PI_AGENT_DIR;
  if (!token || !agentDir) throw new Error("Set SKILLAR_DEV_TOKEN or SKILLAR_DEV_TOKEN_FILE, and TRIAL_PI_AGENT_DIR.");
  if (existsSync(join(agentDir, "mcp.json"))) throw new Error("TRIAL_PI_AGENT_DIR must have no mcp.json: other servers would change the result.");
  const git = (...args) => execFileSync("git", ["-C", here, ...args], { encoding: "utf8" }).trim();
  const out = resolve(values.out);
  if (!relative(git("rev-parse", "--show-toplevel"), out).startsWith("..")) throw new Error("Write results outside the repository.");
  if (git("status", "--porcelain", "--", ".")) throw new Error("Commit evals/guidance-trial first: tasks and limits must be fixed before a run.");
  const pi = process.env.TRIAL_PI ?? "pi";
  const setup = { commit: git("rev-parse", "HEAD"), material: await materialHash(), model: values.model, thinking: values.thinking ?? null,
    timeout_s: Number(values.timeout), pi: execFileSync(pi, ["--version"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim() };
  await checkShape({ upstream: devMcp, token });
  await runRound({ arm: values.arm, round, out, upstream: devMcp, token, pi, agentDir: resolve(agentDir), model: values.model,
    thinking: values.thinking, only: values.tasks?.split(","), timeoutMs: Number(values.timeout) * 1000, setup });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
