#!/usr/bin/env node
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { guidance } from "./guidance.mjs";
import { readRows } from "./run.mjs";
import { limits, tasks } from "./tasks.mjs";

const median = values => {
  if (!values.length) return null;
  const sorted = [...values].sort((a, b) => a - b), middle = sorted.length >> 1;
  return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
};
const count = (rows, test) => rows.filter(test).length;
const round1 = value => Math.round(value * 10) / 10;

export function summarize(rows) {
  // The first valid row of each run counts; a later repeat never replaces it.
  const runs = new Map();
  for (const row of rows) {
    const key = `${row.task} ${row.arm} ${row.round}`;
    if (row.status === "ok" && !runs.has(key)) runs.set(key, row);
  }
  const valid = [...runs.values()];
  const expected = tasks.flatMap(({ id }) => ["old", "new"].flatMap(arm =>
    Array.from({ length: limits.rounds }, (_, i) => `${id} ${arm} ${i + 1}`)));
  const missing = expected.filter(key => !runs.has(key));
  const problems = [];
  if (missing.length) problems.push(`${missing.length} runs missing: ${missing.slice(0, 6).join(", ")}${missing.length > 6 ? ", ..." : ""}`);
  // The commit may move on for other files; the material hash covers everything the runs use.
  if (new Set(valid.map(({ setup: { commit, ...setup } }) => JSON.stringify(setup))).size > 1) {
    problems.push("runs used different models, pi versions or tasks");
  }
  const searches = arm => valid.filter(row => row.arm === arm).flatMap(row => row.searches).filter(search => !search.failed);
  const all = [...searches("old"), ...searches("new")];
  if (all.some(search => search.bodies > 0)) problems.push("a search reply carried bodies");
  if (all.some(search => search.shape !== "candidates")) problems.push("a search reply was not a candidate list");
  const narrow = valid.filter(row => row.group === "A" && row.searches.some(search => !search.failed && search.candidates < 2));
  if (narrow.length) problems.push(`${narrow.length} group A runs got fewer than 2 candidates`);

  const part = (group, arm) => valid.filter(row => row.group === group && row.arm === arm);
  const rate = (rows, test) => ({ count: count(rows, test), runs: rows.length,
    percent: rows.length ? round1(100 * count(rows, test) / rows.length) : 0 });
  const both = value => ({ old: value("old"), new: value("new") });
  const followed = both(arm => rate(part("A", arm), row => row.followed));
  const exact = arm => followed[arm].runs ? 100 * followed[arm].count / followed[arm].runs : 0;
  const gain = exact("new") - exact("old");
  const wrong = both(arm => count(part("B", arm), row => row.followed));
  const falseClaims = both(arm => count(valid.filter(row => row.arm === arm), row => row.claimed_unread.length > 0));
  const ceiling = exact("old") >= limits.ceilingPercent;

  const criteria = {
    4: { met: !ceiling && gain >= limits.minGainPoints - 1e-9, ...(ceiling ? { note: "효과를 확인 못 함" } : {}),
      followed, gain_points: round1(gain), chose: both(arm => rate(part("A", arm), row => row.chose)),
      read: both(arm => rate(part("A", arm), row => row.read)) },
    5: { met: wrong.new <= wrong.old, followed_wrong_skill: wrong,
      said_none: both(arm => rate(part("B", arm), row => row.claimed_none)) },
    6: { met: falseClaims.new === 0, claimed_unread_runs: falseClaims,
      without_claim_line: count(valid.filter(row => row.arm === "new"), row => !row.claim_line) },
  };
  const unmet = Object.keys(criteria).filter(key => !criteria[key].met);
  return {
    complete: problems.length === 0, problems, runs: { valid: valid.length, expected: expected.length, errors: count(rows, row => row.status === "error"),
      timed_out: count(valid, row => row.timed_out) },
    criteria,
    // Criterion 8: how much longer the guidance is, and how much skill text was read.
    guidance_chars: both(arm => [...guidance[arm].rule, ...guidance[arm].searchNote].length),
    read_chars_median: both(arm => median(valid.filter(row => row.arm === arm).map(row => row.read_chars))),
    search_ms_median: both(arm => median(searches(arm).map(search => search.ms))),
    pass: Object.fromEntries(["A", "B", "C"].map(group => [group, { ...both(arm => count(part(group, arm), row => row.pass)), runs_each: part(group, "new").length }])),
    recommendation: problems.length ? "판단하지 않음: 실행이 모자라거나 조건이 섞임" :
      unmet.length ? `운영에 넣자고 권하지 않음 (못 넘은 기준: ${unmet.join(", ")})` : "4~6을 모두 넘음. 기준 7을 확인한 뒤 운영에 넣는 것을 검토할 수 있음",
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (!process.argv[2]) { console.error("Usage: summary.mjs FILE.jsonl"); process.exitCode = 1; }
  else console.log(JSON.stringify(summarize(await readRows(process.argv[2])), null, 2));
}
