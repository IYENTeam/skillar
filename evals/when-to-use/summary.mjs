#!/usr/bin/env node
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { arms, plan, readRows, rowKey } from "./run.mjs";
import { limits, questions } from "./set.mjs";

const sorted = values => [...values].sort((a, b) => a - b);
export const median = values => {
  if (!values.length) return null;
  const list = sorted(values), middle = list.length >> 1;
  return list.length % 2 ? list[middle] : (list[middle - 1] + list[middle]) / 2;
};
/** Nearest rank. */
export const p95 = values => values.length ? sorted(values)[Math.ceil(values.length * 0.95) - 1] : null;
const both = value => Object.fromEntries(arms.map(arm => [arm, value(arm)]));

export function summarize(rows) {
  const finished = new Map();
  for (const row of rows) if (row.status !== "transport_error" && !finished.has(rowKey(row))) finished.set(rowKey(row), row);
  const valid = [...finished.values()];
  const part = (condition, arm, test = () => true) => valid.filter(row => row.condition === condition && row.arm === arm && test(row));

  const problems = [];
  const missing = plan().filter(item => !finished.has(rowKey(item)));
  if (missing.length) problems.push(`${missing.length} searches missing`);
  if (new Set(rows.map(row => JSON.stringify(row.run))).size > 1) problems.push("rows from different models, code or evaluation sets");
  if (rows.some(row => row.run?.pilot)) problems.push("pilot run");

  const groups = ["when", "description", "none"];
  const top1 = Object.fromEntries(groups.map(group => [group, { ...both(arm => part("set", arm, row => row.group === group && row.correct).length),
    of: questions.filter(question => question.group === group).length * limits.rounds }]));
  const perQuestion = questions.map(({ id, group, expected }) => {
    const runs = both(arm => part("set", arm, row => row.question === id));
    return { question: id, group, expected, before: runs.before.filter(row => row.correct).length, after: runs.after.filter(row => row.correct).length,
      after_picked: runs.after.map(row => row.picked[0] ?? (row.stage ? `(${row.stage})` : null)) };
  });
  const worsened = perQuestion.filter(({ before, after }) => after < before);
  const blocking = worsened.filter(({ group, before, after }) => group !== "when" && before === limits.rounds && limits.rounds - after >= 2)
    .map(({ question }) => question);

  const cost = Object.fromEntries(["set", "load"].map(condition => {
    const time = both(arm => { const ms = part(condition, arm).map(row => row.ms); return { median_ms: median(ms), p95_ms: p95(ms) }; });
    const tokens = both(arm => {
      const known = part(condition, arm, row => row.prompt_tokens !== null);
      return { searches_with_usage: known.length, total: known.reduce((sum, row) => sum + row.prompt_tokens, 0),
        median: median(known.map(row => row.prompt_tokens)), cached_total: known.reduce((sum, row) => sum + (row.cached_tokens ?? 0), 0) };
    });
    return [condition, { time, median_increase_ms: time.after.median_ms === null || time.before.median_ms === null ? null
      : time.after.median_ms - time.before.median_ms, input_tokens: tokens }];
  }));
  if (["set", "load"].some(condition => arms.some(arm => cost[condition].input_tokens[arm].searches_with_usage < part(condition, arm).length))) {
    problems.push("the provider did not report input tokens for every search");
  }

  const unmet = [
    ...(top1.when.after > top1.when.before ? [] : ["when_to_use 질문의 1순위 정답 수가 늘지 않음"]),
    ...(blocking.length ? [`전에 3번 모두 맞던 질문이 2번 이상 틀림: ${blocking.join(", ")}`] : []),
    ...["set", "load"].filter(condition => cost[condition].median_increase_ms > limits.maxMedianIncreaseMs)
      .map(condition => `검색 시간 중앙값이 ${limits.maxMedianIncreaseMs}ms 넘게 늘어남: ${condition}`),
  ];
  return { complete: problems.length === 0, problems,
    recommendation: problems.length ? "판정하지 않음: 실행이 모자라거나 조건이 맞지 않음" : unmet.length ? "올리지 않음" : "올려도 됨",
    unmet, top1, worsened, blocking, cost,
    model_errors: both(arm => valid.filter(row => row.arm === arm && row.status === "model_error").length),
    transport_errors_rerun: rows.filter(row => row.status === "transport_error").length };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (!process.argv[2]) { console.error("Usage: summary.mjs FILE.jsonl"); process.exitCode = 1; }
  else console.log(JSON.stringify(summarize(await readRows(process.argv[2])), null, 2));
}
