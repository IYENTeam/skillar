import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { selectSkills } from "../../../shared/search/agent.ts";
import { beforeCommit, loadSelect, plan, readRows, runEval } from "../run.mjs";
import { loadQuestions, loadSkills, questions, skills } from "../set.mjs";
import { median, p95, summarize } from "../summary.mjs";

const key = "fake-key-that-must-not-leak";
const settings = { SKILLAR_SEARCH_BASE_URL: "https://provider.example/v1", SKILLAR_SEARCH_API_KEY: key, SKILLAR_SEARCH_MODEL: "fake-model" };
const run = { model: "fake-model", before: "b", after: "a", material: "m" };

async function outFile(t) {
  const dir = await mkdtemp(join(tmpdir(), "when-to-use-eval-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return join(dir, "rows.jsonl");
}

/** Knows the answers, but picks the rival of a "when" question unless when_to_use reached it. Proves wiring, not quality. */
async function startFake(t, status = () => 200) {
  let calls = 0;
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const data = JSON.parse(JSON.parse(Buffer.concat(chunks)).messages.at(-1).content);
    const code = req.headers.authorization === `Bearer ${key}` ? status(++calls) : 401;
    if (code !== 200) { res.writeHead(code).end(`private provider message ${key}`); return; }
    const question = [...questions, ...loadQuestions].find(q => data.query === `Current task: ${q.current_task}\nNext action: ${q.next_action}`);
    const informed = data.candidates.some(c => c.when_to_use);
    const name = question.group === "when" && !informed ? question.rival : question.expected;
    const ids = data.candidates.filter(c => c.name === name).map(({ id }) => ({ id, reason: "fake" }));
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
      choices: [{ message: { content: JSON.stringify(ids) } }], usage: { prompt_tokens: informed ? 200 : 100, completion_tokens: 5 } }));
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { url: `http://127.0.0.1:${server.address().port}/v1`, calls: () => calls };
}

test("the fixed set has the agreed size and every answer exists", () => {
  const byName = new Map(skills.map(skill => [skill.name, skill]));
  const withValue = skills.filter(skill => skill.when_to_use);
  assert.ok(skills.length >= 12 && withValue.length > 0 && withValue.length < skills.length);
  assert.equal(byName.size, skills.length);
  assert.ok(questions.length >= 30);
  assert.equal(new Set(questions.map(({ id }) => id)).size, questions.length);
  for (const group of ["when", "description", "none"]) assert.ok(questions.filter(q => q.group === group).length >= 8, group);
  for (const { id, group, expected, rival } of questions) {
    if (group === "none") { assert.equal(expected, null); continue; }
    assert.ok(byName.has(expected), id);
    if (group !== "when") continue;
    assert.ok(byName.get(expected).when_to_use, id);
    assert.equal(byName.get(rival).description, byName.get(expected).description, `${id}: only when_to_use may tell the pair apart`);
  }
  assert.equal(loadSkills.length, 100);
  assert.ok(loadSkills.every(skill => [...skill.when_to_use].length === 500));
});

test("requests without when_to_use are byte-identical to the pinned commit's", async () => {
  const before = await loadSelect(beforeCommit);
  const base = [{ name: "a", description: "설명 \"따옴표\" 😀\n줄", automatic: true }, { name: "b", description: "B", automatic: false }];
  const body = async (select, candidates, options) => {
    let sent;
    await select({ settings, query: "질문", ...options, candidates: () => candidates, fetcher: async (_url, init) => {
      sent = init.body;
      return Response.json({ choices: [{ message: { content: options.discovery ? '{"ranked":[],"axes":[],"read_plan":[]}' : "[]" } }] });
    } });
    return sent;
  };
  for (const mode of ["legacy", "discovery", "automatic", "explicit"]) {
    for (const flags of [{}, { explain: true }, { explain: true, discovery: true }]) {
      const options = { mode, ...flags };
      const expected = await body(before, base, options);
      for (const value of [undefined, "", "  \n"]) {
        assert.equal(await body(selectSkills, base.map(c => ({ ...c, whenToUse: value })), options), expected);
      }
      assert.notEqual(await body(selectSkills, base.map(c => ({ ...c, whenToUse: "값" })), options), expected);
    }
  }
});

test("the command runs both versions three times against a provider and never writes the key", async t => {
  const fake = await startFake(t), out = await outFile(t);
  const env = { ...process.env, SKILLAR_SEARCH_BASE_URL: fake.url, SKILLAR_SEARCH_API_KEY: key, SKILLAR_SEARCH_MODEL: "fake-model" };
  const command = [fileURLToPath(new URL("../run.mjs", import.meta.url)), "--pilot", "--out", out];
  const { stdout, stderr } = await promisify(execFile)(process.execPath, command, { env });
  const total = (questions.length + loadQuestions.length) * 6;
  const rows = await readRows(out);
  assert.equal(rows.length, total);
  assert.equal(fake.calls(), total);
  for (const text of [stdout, stderr, await readFile(out, "utf8")]) assert.ok(!text.includes(key) && !text.includes(fake.url));
  const result = summarize(rows);
  assert.deepEqual(result.problems, ["pilot run"]);
  assert.deepEqual(result.top1.when, { before: 0, after: 36, of: 36 });
  assert.deepEqual(result.top1.none, { before: 36, after: 36, of: 36 });
  assert.deepEqual([result.cost.load.input_tokens.before.total, result.cost.load.input_tokens.after.total], [3000, 6000]);
  // The same command again finds nothing left to do.
  await promisify(execFile)(process.execPath, command, { env });
  assert.equal(fake.calls(), total);
});

test("a failing provider stops the run without its message, and the next run completes it", async t => {
  const out = await outFile(t);
  const fake = await startFake(t, call => call > 4 && call <= 7 ? 503 : 200);
  const options = { out, settings: { ...settings, SKILLAR_SEARCH_BASE_URL: fake.url }, before: await loadSelect(beforeCommit), run, log: () => {} };
  await assert.rejects(runEval(options), error => /3 failed requests.*HTTP 503/.test(error.message) && !error.message.includes(key));
  assert.equal(summarize(await readRows(out)).complete, false);
  await runEval(options);
  const result = summarize(await readRows(out));
  assert.deepEqual([result.complete, result.recommendation, result.transport_errors_rerun], [true, "올려도 됨", 3]);
  await assert.rejects(runEval({ ...options, run: { ...run, model: "other" } }), /another model/);
});

test("a wrong baseline is refused", async t => {
  const fake = await startFake(t);
  await assert.rejects(runEval({ out: await outFile(t), settings: { ...settings, SKILLAR_SEARCH_BASE_URL: fake.url },
    before: selectSkills, run, log: () => {} }), /before code sent/);
});

/** A complete run where "after" fixes every "when" question; `edit` changes single rows. */
const results = (edit = () => ({})) => plan().map(item => {
  const { group, expected } = [...questions, ...loadQuestions].find(({ id }) => id === item.question);
  const row = { ...item, group, expected, status: "ok", correct: group !== "when" || item.arm === "after", picked: [], ms: 1000, prompt_tokens: 10, cached_tokens: null, run };
  return { ...row, ...edit(row) };
});

test("the verdict follows the agreed limits", () => {
  const good = summarize(results());
  assert.deepEqual([good.recommendation, good.unmet, good.worsened], ["올려도 됨", [], []]);

  const wrong = (question, rounds) => row => row.question === question && row.arm === "after" && row.round <= rounds ? { correct: false } : {};
  const once = summarize(results(wrong("D01", 1)));
  assert.deepEqual([once.recommendation, once.worsened.map(w => [w.question, w.before, w.after])], ["올려도 됨", [["D01", 3, 2]]]);
  for (const id of ["D01", "N01"]) assert.deepEqual(summarize(results(wrong(id, 2))).blocking, [id]);
  assert.equal(summarize(results(wrong("D01", 2))).recommendation, "올리지 않음");

  assert.equal(summarize(results(row => row.group === "when" ? { correct: true } : {})).recommendation, "올리지 않음", "no gain");
  for (const condition of ["set", "load"]) {
    const slower = ms => summarize(results(row => row.condition === condition && row.arm === "after" ? { ms } : {})).recommendation;
    assert.deepEqual([slower(1500), slower(1501)], ["올려도 됨", "올리지 않음"]);
  }
  const incomplete = summarize(results().slice(1));
  assert.match(incomplete.recommendation, /판정하지 않음/);
  assert.match(summarize(results(() => ({ prompt_tokens: null }))).problems[0], /input tokens/);
  assert.equal(median([4, 1, 3, 2]), 2.5);
  assert.equal(p95(Array.from({ length: 100 }, (_, i) => i + 1)), 95);
});
