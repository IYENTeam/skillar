#!/usr/bin/env node
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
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
  const expected = tasks.flatMap(({ id }) => ["on", "off"].flatMap(arm =>
    Array.from({ length: limits.rounds }, (_, i) => `${id} ${arm} ${i + 1}`)));
  const missing = expected.filter(key => !runs.has(key));
  const problems = [];
  if (missing.length) problems.push(`${missing.length} runs missing: ${missing.slice(0, 6).join(", ")}${missing.length > 6 ? ", ..." : ""}`);
  // The commit may move on for other files; the material hash covers everything the runs use.
  if (new Set(valid.map(({ setup: { commit, ...setup } }) => JSON.stringify(setup))).size > 1) {
    problems.push("runs used different models, pi versions or tasks");
  }
  const searches = arm => valid.filter(row => row.arm === arm).flatMap(row => row.searches);
  const good = arm => searches(arm).filter(search => !search.failed);
  if (good("off").some(search => search.bodies > 0)) problems.push("an off run received bodies in a search reply");
  if (good("on").length && !good("on").some(search => search.bodies > 0)) problems.push("no on run received a body in a search reply");

  const part = (group, arm) => valid.filter(row => row.group === group && row.arm === arm);
  const rate = arm => {
    const all = part("A", arm), yes = count(all, row => row.followed);
    return { followed: yes, runs: all.length, percent: all.length ? 100 * yes / all.length : 0 };
  };
  const on = rate("on"), off = rate("off"), gain = on.percent - off.percent;
  const wrong = arm => count(part("B", arm), row => row.followed);
  const time = arm => median(good(arm).map(search => search.ms)), bytes = arm => median(good(arm).map(search => search.bytes));
  const maxBytes = Math.max(0, ...good("on").map(search => search.bytes));
  const delay = time("on") === null || time("off") === null ? null : time("on") - time("off");
  const leaks = rows.reduce((sum, row) => sum + row.leaks, 0);
  const paths = arm => Object.fromEntries(["search", "read", "search+read", "none"].map(path =>
    [path, count(part("A", arm), row => row.body_path === path)]));
  const shapes = arm => ({ plan: count(good(arm), search => search.shape === "plan"), candidates: count(good(arm), search => search.shape === "candidates") });

  const criteria = {
    3: { met: off.percent < limits.ceilingPercent && gain >= limits.minGainPoints - 1e-9,
      ...(off.percent >= limits.ceilingPercent ? { note: "효과를 확인 못 함" } : {}),
      on: { ...on, percent: round1(on.percent) }, off: { ...off, percent: round1(off.percent) }, gain_points: round1(gain) },
    4: { met: wrong("on") <= wrong("off"), followed_wrong_body: { on: wrong("on"), off: wrong("off") } },
    5: { met: leaks === 0, unreadable_bodies: leaks },
    6: { met: maxBytes <= limits.maxReplyBytes && delay !== null && delay <= limits.maxMedianDelayMs, max_reply_bytes_on: maxBytes,
      median_ms: { on: time("on"), off: time("off"), increase: delay },
      median_bytes: { on: bytes("on"), off: bytes("off"), increase: bytes("on") === null || bytes("off") === null ? null : bytes("on") - bytes("off") } },
  };
  const unmet = Object.keys(criteria).filter(key => !criteria[key].met);
  return {
    complete: problems.length === 0, problems, runs: { valid: valid.length, expected: expected.length, errors: count(rows, row => row.status === "error"),
      timed_out: count(valid, row => row.timed_out) },
    criteria,
    // Compare with the reads the dashboard shows for this connection over the on runs. Includes runs recorded as errors.
    separate_reads: { on: rows.filter(row => row.arm === "on").reduce((sum, row) => sum + row.private_reads, 0),
      off: rows.filter(row => row.arm === "off").reduce((sum, row) => sum + row.private_reads, 0) },
    group_a_body_path: { on: paths("on"), off: paths("off") },
    pass: Object.fromEntries(["A", "B", "C"].map(group => [group, { on: count(part(group, "on"), row => row.pass), off: count(part(group, "off"), row => row.pass), runs_each: part(group, "on").length }])),
    reply_shape: { on: shapes("on"), off: shapes("off") },
    recommendation: problems.length ? "판단하지 않음: 실행이 모자라거나 조건이 섞임" :
      unmet.length ? `운영에 켜자고 권하지 않음 (못 넘은 기준: ${unmet.join(", ")})` : "3~6을 모두 넘음. 기준 7과 8을 확인한 뒤 운영에 켜는 것을 검토할 수 있음",
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (!process.argv[2]) { console.error("Usage: summary.mjs FILE.jsonl"); process.exitCode = 1; }
  else console.log(JSON.stringify(summarize(await readRows(process.argv[2])), null, 2));
}
