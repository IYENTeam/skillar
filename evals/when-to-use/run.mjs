#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { appendFile, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { hasSearchProvider, providerSettings, selectSkills } from "../../shared/search/agent.ts";
import { limits, loadQuestions, loadSkills, questions, skills } from "./set.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "../..");
/** The last commit on main before when_to_use was sent. */
export const beforeCommit = "3903f07360b38ac4febfde3d882cafafd6080f73";
export const arms = ["before", "after"];
const git = (...args) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });

export async function readRows(file) {
  if (!existsSync(file)) return [];
  return (await readFile(file, "utf8")).split("\n").filter(Boolean).map(line => JSON.parse(line));
}

/** Imports the unchanged selectSkills of a commit. */
export async function loadSelect(ref) {
  const dir = await mkdtemp(join(tmpdir(), "when-to-use-before-"));
  try {
    await writeFile(join(dir, "package.json"), '{"type":"module"}');
    for (const path of git("ls-tree", "-r", "--name-only", ref, "shared/search").split("\n").filter(Boolean)) {
      await mkdir(dirname(join(dir, path)), { recursive: true });
      await writeFile(join(dir, path), git("show", `${ref}:${path}`));
    }
    return (await import(pathToFileURL(join(dir, "shared/search/agent.ts")).href)).selectSkills;
  } finally { await rm(dir, { recursive: true, force: true }); }
}

const conditions = {
  set: { questions, skills },
  load: { questions: loadQuestions, skills: loadSkills },
};
const asCandidates = list => list.map(({ name, description, when_to_use }) => ({ name, description, whenToUse: when_to_use, automatic: true }));
export const rowKey = row => `${row.condition} ${row.question} ${row.arm} ${row.round}`;
/** Every search of a full run. The arm that goes first alternates, so drift and prompt caching hit both alike. */
export const plan = () => Object.entries(conditions).flatMap(([condition, { questions }]) =>
  Array.from({ length: limits.rounds }, (_, i) => i + 1).flatMap(round => questions.flatMap((question, i) =>
    ((round + i) % 2 ? arms : [...arms].reverse()).map(arm => ({ condition, round, arm, question: question.id })))));

/** Answers the model got wrong in form, or never finished in time, count as wrong; anything else is run again. */
const modelFault = stage => stage === "timeout" || stage === "candidate_ids" || stage.startsWith("content_");

async function searchOnce({ select, settings, candidates, question }) {
  let usage, sent, stage, httpStatus;
  const started = performance.now();
  let matches = [];
  try {
    ({ matches } = await select({ settings, mode: "discovery", explain: true, candidates: () => candidates,
      query: `Current task: ${question.current_task}\nNext action: ${question.next_action}`,
      onProviderDiagnostic: diagnostic => { stage = diagnostic.stage; httpStatus = diagnostic.httpStatus; },
      fetcher: async (url, init) => {
        sent = JSON.parse(JSON.parse(init.body).messages.at(-1).content).candidates.filter(c => "when_to_use" in c).length;
        const response = await fetch(url, init);
        const body = await response.text();
        try { usage = JSON.parse(body).usage; } catch { /* selectSkills reports the unreadable answer. */ }
        return new Response(body, { status: response.status });
      } }));
  } catch { stage ??= "request_setup"; }
  const ms = Math.round(performance.now() - started);
  const picked = matches.map(match => match.name);
  const number = value => Number.isFinite(value) ? value : null;
  return { status: !stage ? "ok" : modelFault(stage) ? "model_error" : "transport_error",
    ...(stage ? { stage, http_status: httpStatus ?? null } : {}),
    correct: !stage && (picked[0] ?? null) === question.expected, picked: picked.slice(0, 5), picked_count: picked.length, ms,
    prompt_tokens: number(usage?.prompt_tokens), completion_tokens: number(usage?.completion_tokens),
    cached_tokens: number(usage?.prompt_tokens_details?.cached_tokens), when_to_use_sent: sent ?? null };
}

/** Runs what is missing from `out`. Rows never hold the key, the provider address or a provider message. */
export async function runEval({ out, settings, before, after = selectSkills, run, log = console.error }) {
  const rows = await readRows(out);
  if (rows.some(row => JSON.stringify(row.run) !== JSON.stringify(run))) {
    throw new Error("The output file holds rows from another model, code or evaluation set. Use a new file.");
  }
  const done = new Set(rows.filter(row => row.status !== "transport_error").map(rowKey));
  await mkdir(dirname(out), { recursive: true });
  let failures = 0;
  for (const item of plan()) {
    if (done.has(rowKey(item))) continue;
    const { questions, skills } = conditions[item.condition];
    const question = questions.find(({ id }) => id === item.question);
    const result = await searchOnce({ select: item.arm === "before" ? before : after, settings, candidates: asCandidates(skills), question });
    const expected = item.arm === "before" ? 0 : skills.filter(skill => skill.when_to_use).length;
    if (result.when_to_use_sent !== null && result.when_to_use_sent !== expected) {
      throw new Error(`The ${item.arm} code sent ${result.when_to_use_sent} when_to_use values, expected ${expected}.`);
    }
    await appendFile(out, `${JSON.stringify({ at: new Date().toISOString(), ...item, group: question.group, expected: question.expected, ...result, run })}\n`);
    log(`${rowKey(item)}: ${result.status}${result.stage ? ` (${result.stage})` : ""} ${result.correct ? "correct" : "wrong"} ${result.ms}ms`);
    failures = result.status === "transport_error" ? failures + 1 : 0;
    if (failures === 3) throw new Error(`Stopped after 3 failed requests in a row (${result.stage}${result.http_status ? `, HTTP ${result.http_status}` : ""}). Fix the provider and run the same command again.`);
  }
}

async function main() {
  const { values } = parseArgs({ options: { out: { type: "string" }, before: { type: "string", default: beforeCommit },
    pilot: { type: "boolean", default: false } } });
  if (!values.out) throw new Error("Usage: run.mjs --out FILE.jsonl [--before COMMIT] [--pilot]");
  const settings = providerSettings(process.env);
  delete process.env.SKILLAR_SEARCH_API_KEY;
  if (!hasSearchProvider(settings)) throw new Error("Set SKILLAR_SEARCH_BASE_URL, SKILLAR_SEARCH_API_KEY and SKILLAR_SEARCH_MODEL.");
  const out = resolve(values.out);
  if (!relative(root, out).startsWith("..")) throw new Error("Write results outside the repository.");
  if (!values.pilot && git("status", "--porcelain", "--", "evals/when-to-use", "shared/search").trim()) {
    throw new Error("Commit evals/when-to-use and shared/search first, or pass --pilot for a run that gives no verdict.");
  }
  let before;
  try { before = git("rev-parse", "--verify", `${values.before}^{commit}`).trim(); }
  catch { throw new Error(`Commit ${values.before} is not in this clone. Fetch the full history of main first.`); }
  // Hashes of what decides the results, so later commits to other files do not split a run.
  const material = createHash("sha256").update(await readFile(join(here, "set.mjs"))).digest("hex").slice(0, 16);
  const after = createHash("sha256").update(await readFile(join(root, "shared/search/agent.ts"))).digest("hex").slice(0, 16);
  await runEval({ out, settings, before: await loadSelect(before),
    run: { model: settings.SKILLAR_SEARCH_MODEL, before, after, material, ...(values.pilot ? { pilot: true } : {}) } });
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
