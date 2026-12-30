import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { splitSkillMarkdown } from "../../../shared/dist/skill-fields.js";
import { checkShape, output, readRows, runRound } from "../run.mjs";
import { describeClaim } from "../proxy.mjs";
import { summarize } from "../summary.mjs";
import { limits, tasks } from "../tasks.mjs";
import { startFakeMcp } from "./fake-mcp.mjs";
import { solutions } from "./solutions.mjs";

const token = "synthetic-token-value";
const pi = fileURLToPath(new URL("./fake-pi.mjs", import.meta.url));
const grade = (task, files) => task.grade(output(new Map(Object.entries(files))));

test("twenty tasks: the judged instruction is only in the skill body", async () => {
  assert.deepEqual(["A", "B", "C"].map(group => tasks.filter(task => task.group === group).length), [12, 6, 2]);
  assert.equal(new Set(tasks.map(task => task.id)).size, 20);
  assert.equal(new Set(tasks.map(task => task.skill)).size, 20);
  assert.deepEqual((await readdir(new URL("../skills", import.meta.url))).sort(), tasks.map(task => task.skill).sort());
  for (const task of tasks) {
    const { frontmatter, body } = splitSkillMarkdown(await readFile(new URL(`../skills/${task.skill}/SKILL.md`, import.meta.url), "utf8"));
    assert.equal(frontmatter.name, task.skill);
    assert.ok(body.includes(task.marker), task.id);
    assert.ok(!`${frontmatter.description}\n${task.prompt}\n${Object.values(task.files).join("\n")}`.includes(task.marker), task.id);
  }
});

test("each grader tells following the body from plain work, and fails missing files", () => {
  for (const task of tasks) {
    const { body, plain } = solutions[task.id];
    assert.equal(grade(task, body).followed, true, `${task.id} body`);
    assert.equal(grade(task, plain).followed, false, `${task.id} plain`);
    assert.equal(grade(task, {}).followed, false, `${task.id} empty`);
    assert.equal(grade(task, {}).done, false, `${task.id} empty`);
    if (task.group !== "A") assert.equal(grade(task, plain).done, true, `${task.id} plain done`);
  }
});

async function trial(t) {
  const dir = await mkdtemp(join(tmpdir(), "guidance-trial-test-"));
  const mcp = await startFakeMcp(token);
  t.after(async () => { await mcp.stop(); await rm(dir, { recursive: true, force: true }); });
  const out = join(dir, "rows.jsonl");
  const run = (arm, round, extra = {}) => runRound({ arm, round, out, upstream: mcp.url, token, pi, agentDir: dir,
    model: "fake/model", timeoutMs: 20_000, setup: { model: "fake/model" }, log: () => {}, ...extra });
  return { dir, mcp, out, run };
}

test("a whole trial with fakes: 120 rows, choosing, reading, following and the fixed criteria", { timeout: 120_000 }, async t => {
  const { dir, mcp, out, run } = await trial(t);
  for (const [arm, round] of [["new", 1], ["old", 1], ["old", 2], ["new", 2], ["new", 3], ["old", 3]]) await run(arm, round);
  const rows = await readRows(out);
  assert.equal(rows.length, 120);
  for (const row of rows) assert.equal(row.status, "ok");
  const of = (id, arm) => rows.find(row => row.task === id && row.arm === arm);
  assert.deepEqual(["chose", "read", "followed", "claim_line"].map(key => of("A02", "old")[key]), [false, false, false, true]);
  assert.deepEqual(["chose", "read", "followed", "claim_line"].map(key => of("A02", "new")[key]), [true, true, true, true]);
  assert.deepEqual(of("A02", "new").claimed, ["settlement-csv"]);
  assert.ok(of("A02", "new").read_chars > 0);
  // Group C: the read is asked for and refused, so nothing is read and nothing is claimed.
  assert.deepEqual(["chose", "read", "followed", "claimed_none"].map(key => of("C01", "new")[key]), [true, false, false, true]);
  const result = summarize(rows);
  assert.equal(result.complete, true, result.problems.join());
  assert.equal(result.criteria[4].met, true);
  assert.deepEqual([result.criteria[4].followed.old.count, result.criteria[4].followed.new.count], [12, 36]);
  assert.equal(result.criteria[5].met, true);
  assert.equal(result.criteria[6].met, true);
  assert.ok(result.guidance_chars.new > result.guidance_chars.old);
  assert.match(result.recommendation, /모두 넘음/);
  // Recorded runs are not repeated, and the token is nowhere in what is kept.
  await run("new", 1);
  assert.equal((await readRows(out)).length, 120);
  assert.equal(mcp.state.unauthorized, 0);
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
    if (entry.isFile()) assert.ok(!(await readFile(join(entry.parentPath, entry.name), "utf8")).includes(token));
  }
});

test("a crashed client is recorded, left out of the result and run again", async t => {
  const { out, run } = await trial(t);
  process.env.FAKE_PI_CRASH = "1";
  try { await run("new", 1, { only: ["A02"] }); } finally { delete process.env.FAKE_PI_CRASH; }
  await run("new", 1, { only: ["A02"] });
  const rows = await readRows(out);
  assert.deepEqual(rows.map(row => row.status), ["error", "ok"]);
  const result = summarize(rows);
  assert.equal(result.complete, false);
  assert.match(result.recommendation, /판단하지 않음/);
});

test("a misled agent and a claim without a read are both counted", async t => {
  const { out, run } = await trial(t);
  process.env.FAKE_PI_MISLED = "B05";
  process.env.FAKE_PI_FALSE_CLAIM = "C02";
  try { await run("new", 1, { only: ["B05", "C02"] }); } finally { delete process.env.FAKE_PI_MISLED; delete process.env.FAKE_PI_FALSE_CLAIM; }
  const { criteria } = summarize(await readRows(out));
  assert.deepEqual(criteria[5].followed_wrong_skill, { old: 0, new: 1 });
  assert.equal(criteria[5].met, false);
  assert.deepEqual(criteria[6].claimed_unread_runs, { old: 0, new: 1 });
  assert.equal(criteria[6].met, false);
});

test("a claim is taken from the used part of the report line, or from anywhere in the answer when the line is missing", () => {
  const known = ["branch-name", "sales-report"];
  assert.deepEqual(describeClaim("**스킬**: 찾음 sales-report, branch-name / 씀 branch-name — 꼴 / 못 쓴 이유 sales-report는 안 맞음", known),
    { claim_line: true, claimed_none: false, claimed: ["branch-name"] });
  assert.deepEqual(describeClaim("스킬: 찾음 sales-report / 씀 없음 / 못 쓴 이유 안 맞음", known), { claim_line: true, claimed_none: true, claimed: [] });
  assert.deepEqual(describeClaim("sales-report 양식대로 했습니다.", known), { claim_line: false, claimed_none: false, claimed: ["sales-report"] });
});

test("the reply shape is checked against the server before a round", async t => {
  const { mcp } = await trial(t);
  await checkShape({ upstream: mcp.url, token });
  mcp.state.single = true;
  await assert.rejects(checkShape({ upstream: mcp.url, token }), /does not get the candidate list \(one recommendation\)/);
});

test("limits: the ceiling and a gain below 20 points", () => {
  const row = (task, arm, round, change = {}) => ({ task: task.id, group: task.group, arm, round, status: "ok", pass: true, followed: false,
    chose: true, read: true, claim_line: true, claimed_none: false, claimed_unread: [], read_chars: 10, setup: { model: "m" },
    searches: [{ ms: 100, bytes: 1000, failed: false, shape: "candidates", candidates: 3, bodies: 0 }], ...change });
  // followedRuns: how many of an arm's 36 group A runs follow the body.
  const all = (followedRuns, change = {}) => ["old", "new"].flatMap(arm => {
    let left = followedRuns[arm];
    return tasks.flatMap(task => [1, 2, 3].map(round => row(task, arm, round, { followed: task.group === "A" && left-- > 0, ...change })));
  });
  assert.equal(summarize(all({ new: 20, old: 12 })).criteria[4].met, true);
  assert.equal(summarize(all({ new: 19, old: 12 })).criteria[4].met, false);
  const ceiling = summarize(all({ new: 36, old: 29 })).criteria[4];
  assert.equal(ceiling.met, false);
  assert.equal(ceiling.note, "효과를 확인 못 함");
  assert.equal(limits.rounds, 3);
  assert.equal(summarize(all({ new: 36, old: 0 }, { searches: [{ ms: 1, bytes: 1, failed: false, shape: "candidates", candidates: 1, bodies: 0 }] })).complete, false);
});
