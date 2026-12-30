import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { splitSkillMarkdown } from "../../../shared/dist/skill-fields.js";
import { checkArm, output, readRows, runRound } from "../run.mjs";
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
  const dir = await mkdtemp(join(tmpdir(), "inline-trial-test-"));
  const mcp = await startFakeMcp(token);
  t.after(async () => { await mcp.stop(); await rm(dir, { recursive: true, force: true }); });
  const out = join(dir, "rows.jsonl");
  const run = (arm, round, extra = {}) => {
    mcp.state.on = arm === "on";
    return runRound({ arm, round, out, upstream: mcp.url, token, pi, agentDir: dir, model: "fake/model",
      timeoutMs: 20_000, setup: { model: "fake/model" }, log: () => {}, ...extra });
  };
  return { dir, mcp, out, run };
}

test("a whole trial with fakes: 120 rows, body paths, sizes and the fixed criteria", { timeout: 120_000 }, async t => {
  const { dir, mcp, out, run } = await trial(t);
  let reads = 0;
  for (const [arm, round] of [["on", 1], ["off", 1], ["off", 2], ["on", 2], ["on", 3], ["off", 3]]) {
    const before = mcp.state.reads;
    await run(arm, round);
    if (arm === "on") reads += mcp.state.reads - before;
  }
  const rows = await readRows(out);
  assert.equal(rows.length, 120);
  for (const row of rows) {
    assert.equal(row.status, "ok");
    assert.equal(typeof row.pass, "boolean");
    assert.ok(row.search_bytes > 0 && row.search_ms >= 0);
    assert.ok(["search", "read", "search+read", "none"].includes(row.body_path));
  }
  const of = (id, arm) => rows.find(row => row.task === id && row.arm === arm);
  assert.equal(of("A01", "off").body_path, "read");
  assert.equal(of("A01", "on").body_path, "search+read");
  assert.equal(of("A02", "off").body_path, "none");
  assert.equal(of("A02", "on").body_path, "search");
  assert.ok(of("A02", "on").search_bytes > of("A02", "off").search_bytes);
  const result = summarize(rows);
  assert.equal(result.complete, true, result.problems.join());
  assert.deepEqual(result.criteria[3], { met: true, on: { followed: 36, runs: 36, percent: 100 }, off: { followed: 12, runs: 36, percent: 33.3 }, gain_points: 66.7 });
  assert.equal(result.criteria[4].met, true);
  assert.equal(result.criteria[5].met, true);
  assert.equal(result.criteria[6].met, true);
  assert.ok(result.criteria[6].median_bytes.increase > 0);
  assert.equal(result.separate_reads.on, reads);
  assert.match(result.recommendation, /모두 넘음/);
  // Recorded runs are not repeated, and the token is nowhere in what is kept.
  await run("on", 1);
  assert.equal((await readRows(out)).length, 120);
  assert.equal(mcp.state.unauthorized, 0);
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
    if (entry.isFile()) assert.ok(!(await readFile(join(entry.parentPath, entry.name), "utf8")).includes(token));
  }
});

test("a crashed client is recorded, left out of the result and run again", async t => {
  const { out, run } = await trial(t);
  process.env.FAKE_PI_CRASH = "1";
  try { await run("on", 1, { only: ["A02"] }); } finally { delete process.env.FAKE_PI_CRASH; }
  await run("on", 1, { only: ["A02"] });
  const rows = await readRows(out);
  assert.deepEqual(rows.map(row => row.status), ["error", "ok"]);
  const result = summarize(rows);
  assert.equal(result.complete, false);
  assert.match(result.recommendation, /판단하지 않음/);
});

test("an unreadable body in a reply and a misled agent are both counted", async t => {
  const { mcp, out, run } = await trial(t);
  mcp.state.leak = true;
  process.env.FAKE_PI_MISLED = "B05";
  try { await run("on", 1, { only: ["B05", "C01"] }); } finally { delete process.env.FAKE_PI_MISLED; }
  const { criteria } = summarize(await readRows(out));
  assert.deepEqual(criteria[4], { met: false, followed_wrong_body: { on: 1, off: 0 } });
  assert.deepEqual(criteria[5], { met: false, unreadable_bodies: 1 });
});

test("the arm is checked against the server before a round", async t => {
  const { mcp } = await trial(t);
  const check = arm => checkArm({ upstream: mcp.url, token, arm, attempts: 1 });
  await check("off");
  await assert.rejects(check("on"), /not in arm "on"/);
  mcp.state.on = true;
  await check("on");
  await assert.rejects(check("off"), /not in arm "off"/);
});

test("limits: the ceiling, a gain below 20 points, slow and large replies and mixed arms", () => {
  const row = (task, arm, round, change = {}) => ({ task: task.id, group: task.group, arm, round, status: "ok", pass: true, followed: false,
    leaks: 0, private_reads: 0, body_path: "none", setup: { model: "m" },
    searches: [{ ms: 100, bytes: 1000, failed: false, shape: "plan", bodies: arm === "on" ? 1 : 0 }], ...change });
  // followedRuns: how many of an arm's 36 group A runs follow the body.
  const all = (followedRuns, change = () => ({})) => ["on", "off"].flatMap(arm => {
    let left = followedRuns[arm];
    return tasks.flatMap(task => [1, 2, 3].map(round => row(task, arm, round, { followed: task.group === "A" && left-- > 0, ...change(arm) })));
  });
  assert.equal(summarize(all({ on: 20, off: 12 })).criteria[3].met, true);
  assert.equal(summarize(all({ on: 19, off: 12 })).criteria[3].met, false);
  const ceiling = summarize(all({ on: 36, off: 29 })).criteria[3];
  assert.equal(ceiling.met, false);
  assert.equal(ceiling.note, "효과를 확인 못 함");
  const search = change => arm => ({ searches: [{ ms: 100, bytes: 1000, failed: false, shape: "plan", bodies: arm === "on" ? 1 : 0, ...change(arm) }] });
  assert.equal(summarize(all({ on: 36, off: 0 }, search(arm => ({ ms: arm === "on" ? 1100 : 100 })))).criteria[6].met, true);
  const slow = summarize(all({ on: 36, off: 0 }, search(arm => ({ ms: arm === "on" ? 1101 : 100 }))));
  assert.equal(slow.criteria[6].met, false);
  assert.match(slow.recommendation, /권하지 않음 .*6/);
  assert.equal(summarize(all({ on: 36, off: 0 }, search(() => ({ bytes: limits.maxReplyBytes + 1 })))).criteria[6].met, false);
  assert.equal(summarize(all({ on: 36, off: 0 }, search(() => ({ bodies: 1 })))).complete, false);
});
