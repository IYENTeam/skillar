import assert from "node:assert/strict";
import { test } from "node:test";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { PACKAGE_ROOT } from "./_helpers.mjs";
import { importBundle } from "./helpers/import-bundle.mjs";

// The dashboard ships as one esbuild bundle, so state.ts is bundled the same way here instead of imported from dist.
async function loadState() {
  const result = await build({
    entryPoints: [fileURLToPath(new URL("dashboard/state.ts", PACKAGE_ROOT))],
    bundle: true,
    write: false,
    format: "esm",
    platform: "neutral",
    target: "es2022",
    logLevel: "silent",
  });
  const code = result.outputFiles[0].text;
  return importBundle(code);
}

const state = await loadState();

test("opening and closing a hosted session preserves its list URL", () => {
  const list = state.parseHash("#/sessions?period=30&src=device%3Asource&noRead=1&cur=abc");
  const detail = state.parseHash(state.buildHash({ ...list, peek: "device:source/session-a" }));
  assert.equal(detail.peek, "device:source/session-a");
  const back = state.parseHash(state.buildHash({ ...detail, peek: undefined }));
  assert.deepEqual(back, list);
  assert.equal(back.noRead, true);
  assert.equal(back.cur, "abc");
});

async function loadSessionsView() {
  const result = await build({
    entryPoints: [fileURLToPath(new URL("dashboard/views/sessions.tsx", PACKAGE_ROOT))],
    bundle: true,
    write: false,
    format: "esm",
    platform: "browser",
    target: "es2022",
    jsx: "automatic",
    jsxImportSource: "react",
    logLevel: "silent",
  });
  return importBundle(result.outputFiles[0].text);
}
const { parseFilter, serializeFilter, parseHash, buildHash, withoutFilterKey, isEmptyFilter, matchesFilter, skillName, FILTER_KEYS } = state;

const SKILL_A = "skill://local/agents/pr-review-ko/SKILL.md";
const SKILL_B = "skill://local/claude/db migration/SKILL.md";

const FULL_FILTER = {
  from: 1791500000000,
  to: 1791800000000,
  runtime: ["codex", "claude-code"],
  skill: [SKILL_A, SKILL_B],
  dow: 1,
  hour: 9,
  hourSpan: 2,
  q: "주문 테이블 & status=pending",
  automated: "include",
  searchStatus: ["succeeded", "failed"], loadStatus: ["unknown"], searchResult: ["no_candidates"],
};

test("FILTER_KEYS covers every dashboard Filter field exactly once", () => {
  // Filter.state is a legacy server-side field for old API clients; the dashboard never produces it
  // (the 11/02 request-status model judges search and load separately), so it stays out of URL state.
  assert.deepEqual([...FILTER_KEYS].sort(), ["automated", "dow", "from", "hour", "hourSpan", "loadStatus", "q", "runtime", "searchResult", "searchStatus", "skill", "to"]);
});

test("every Filter field round-trips through serialize -> parse", () => {
  for (const key of FILTER_KEYS) {
    const single = { [key]: FULL_FILTER[key] };
    assert.deepEqual(parseFilter(serializeFilter(single)), single, `field ${key}`);
  }
  assert.deepEqual(parseFilter(serializeFilter(FULL_FILTER)), FULL_FILTER);
});

test("serialize is canonical: parse -> serialize returns the same string and keeps FILTER_KEYS order", () => {
  const text = serializeFilter(FULL_FILTER);
  assert.equal(serializeFilter(parseFilter(text)), text);
  const keys = text.split("&").map((pair) => pair.slice(0, pair.indexOf("=")));
  assert.deepEqual(keys, [...FILTER_KEYS]);
  assert.match(text, /^from=1791500000000&to=1791800000000&runtime=codex,claude-code&skill=skill:\/\/local\/agents\/pr-review-ko\/SKILL\.md,/);
  assert.ok(!text.includes(" ") && !text.includes("&q=주문"), "values are percent-encoded");
});

test("parse accepts URLSearchParams input and the same query string the server receives", () => {
  const params = new URLSearchParams();
  params.set("runtime", "codex,gemini");
  params.set("skill", `${SKILL_A},${SKILL_B}`);
  params.set("q", "DB 조회가 느려요");
  params.set("hour", "22");
  const parsed = parseFilter(params);
  assert.deepEqual(parsed, { runtime: ["codex", "gemini"], skill: [SKILL_A, SKILL_B], hour: 22, q: "DB 조회가 느려요" });
  assert.deepEqual(parseFilter(`?${params.toString()}`), parsed, "leading ? is tolerated");
  assert.deepEqual(parseFilter("q=a+b"), { q: "a b" }, "plus decodes as space");
});

test("invalid or unknown values are dropped instead of poisoning the filter", () => {
  assert.deepEqual(parseFilter("runtime=codex,nope&state=loaded,bogus&dow=7&hour=24&hourSpan=0&from=abc&to=-5&q=%20%20&zzz=1&automated=yes"), {
    runtime: ["codex"],
  });
  assert.deepEqual(parseFilter(""), {});
  assert.deepEqual(parseFilter("runtime=,,"), {});
  assert.deepEqual(parseFilter("runtime=codex,codex"), { runtime: ["codex"] }, "duplicates collapse");
  assert.equal(serializeFilter({}), "");
  assert.equal(serializeFilter({ runtime: [], q: "   ", skill: undefined }), "");
});

test("hash routes carry the view, the session id, and the filter", () => {
  for (const hash of ["", "#", "#/", "#/sessions"]) {
    assert.deepEqual(parseHash(hash), { view: "sessions", filter: {} }, `hash "${hash}"`);
  }
  assert.deepEqual(parseHash("#/sessions/ses_01?q=review"), { view: "trace", sessionId: "ses_01", filter: { q: "review" } });
  assert.deepEqual(parseHash("#/sessions/a%2Fb"), { view: "trace", sessionId: "a/b", filter: {} });
});

test("deleted screens' old hashes redirect to their new home so bookmarks keep working", () => {
  // 흐름·활동은 스킬(구 대시보드) 화면으로, 작업 공간은 세션 목록으로 흡수됐다.
  assert.deepEqual(parseHash("#/flow?runtime=codex"), { view: "dashboard", filter: { runtime: ["codex"] } });
  assert.deepEqual(parseHash("#/heatmap?dow=3&hour=14&hourSpan=4"), { view: "dashboard", filter: { dow: 3, hour: 14, hourSpan: 4 } });
  assert.deepEqual(parseHash("#/workspaces"), { view: "sessions", filter: {} });
  assert.deepEqual(parseHash("#/workspaces?automated=include"), { view: "sessions", filter: { automated: "include" } });
  assert.deepEqual(parseHash("#/workspaces/flow_1"), { view: "sessions", filter: {} });
});

test("unknown and extra hash segments resolve to not-found while preserving filters", () => {
  // Given
  const hashes = ["#/unknown-view", "#/sessions/a/extra", "#/flow/a/extra", "#/heatmap/a/extra"];
  // When / Then
  for (const hash of hashes) assert.deepEqual(parseHash(`${hash}?q=review`), { view: "not-found", filter: { q: "review" } });
});

test("buildHash -> parseHash round-trips every view and keeps the filter query shareable", () => {
  const routes = [
    { view: "sessions", filter: {} },
    { view: "sessions", filter: FULL_FILTER },
    { view: "trace", sessionId: "ses_abc/1", filter: { runtime: ["gajae"] } },
    { view: "dashboard", filter: { skill: [SKILL_A] } },
    { view: "dashboard", filter: { dow: 0, hour: 0, hourSpan: 1 } },
  ];
  for (const route of routes) {
    const hash = buildHash(route);
    assert.ok(hash.startsWith("#/"), hash);
    assert.deepEqual(parseHash(hash), route, hash);
  }
  assert.equal(buildHash({ view: "sessions", filter: {} }), "#/sessions");
  assert.equal(buildHash({ view: "trace", sessionId: "ses_1", filter: { q: "x" } }), "#/sessions/ses_1?q=x");
});

test("withoutFilterKey removes one field and hourSpan follows hour", () => {
  const { q, ...rest } = FULL_FILTER;
  assert.ok(q);
  assert.deepEqual(withoutFilterKey(FULL_FILTER, "q"), rest);
  assert.deepEqual(withoutFilterKey({ dow: 1, hour: 9, hourSpan: 2 }, "hour"), { dow: 1 });
  assert.equal(isEmptyFilter({}), true);
  assert.equal(isEmptyFilter({ q: "x" }), false);
});

test("skillName takes the directory segment of a skill URI", () => {
  assert.equal(skillName(SKILL_A), "pr-review-ko");
  assert.equal(skillName(SKILL_B), "db migration");
  assert.equal(skillName("not-a-uri"), "not-a-uri");
});

test("matchesFilter applies every field client-side", () => {
  const started = new Date(2026, 9, 12, 9, 30).getTime();
  const row = { id: "ses_1", runtime: "codex", startedAt: started, endedAt: started + 60e3, firstPrompt: "주문 테이블에 상태 컬럼 추가", skills: [SKILL_A], state: "loaded", attribution: "vendor_meta" };
  assert.equal(matchesFilter(row, {}), true);
  assert.equal(matchesFilter(row, { runtime: ["codex"], skill: [SKILL_A] }), true);
  assert.equal(matchesFilter(row, { runtime: ["gemini"] }), false);
  assert.equal(matchesFilter(row, { skill: [SKILL_B] }), false);
  assert.equal(matchesFilter(row, { from: started + 1 }), false);
  assert.equal(matchesFilter(row, { to: started - 1 }), false);
  assert.equal(matchesFilter(row, { from: started, to: started }), true);
  assert.equal(matchesFilter(row, { dow: new Date(started).getDay() }), true);
  assert.equal(matchesFilter(row, { dow: (new Date(started).getDay() + 1) % 7 }), false);
  assert.equal(matchesFilter(row, { hour: 9 }), true);
  assert.equal(matchesFilter(row, { hour: 8, hourSpan: 2 }), true);
  assert.equal(matchesFilter(row, { hour: 10 }), false);
  assert.equal(matchesFilter(row, { q: "상태 컬럼" }), true);
  assert.equal(matchesFilter(row, { q: "pr-review" }), true, "skill names are searchable");
  assert.equal(matchesFilter(row, { q: "terraform" }), false);
  assert.equal(matchesFilter(row, { automated: "only" }), false, "a human session is not automated");
  const recap = { ...row, firstPrompt: '{"previousRecap":""}', automated: "herdr_recap" };
  assert.equal(matchesFilter(recap, {}), false, "automated sessions are hidden by default");
  assert.equal(matchesFilter(recap, { automated: "include" }), true);
  assert.equal(matchesFilter(recap, { automated: "only" }), true);
});

test("sessions usage line: unattributed counts and per-runtime attribution with - for no data", async () => {
  const { formatRate, unattributedText, attributionRates } = await loadSessionsView();
  assert.equal(formatRate(null), "-");
  assert.equal(formatRate(undefined), "-");
  assert.equal(formatRate(0), "0%");
  assert.equal(formatRate(0.954), "95%");
  assert.equal(unattributedText(undefined), undefined);
  assert.equal(unattributedText({ searches: 0, loads: 0 }), undefined);
  assert.equal(unattributedText({ searches: 3, loads: 1 }), "세션 미연결: 검색 3건, 읽기 1건");
  assert.equal(unattributedText({ searches: 1, loads: 0 }), "세션 미연결: 검색 1건, 읽기 0건");
  const rates = attributionRates({
    attributionRate: { "claude-code": 1, codex: 0, gemini: null, cursor: null, omo: null, gajae: null, openclaw: 0.5, unknown: null },
    lastEventByRuntime: { gemini: 1, codex: 2 },
  });
  assert.deepEqual(rates.map((r) => [r.runtime, r.text, r.known]), [["claude-code", "100%", true], ["codex", "0%", true], ["gemini", "-", false], ["openclaw", "50%", true]]);
});

test("usage fixtures carry null rates and unattributed counts for both stats variants", () => {
  const usage = JSON.parse(readFileSync(new URL("dashboard/dev-fixtures-usage.json", PACKAGE_ROOT), "utf8"));
  for (const key of ["stats", "statsEmpty"]) {
    assert.equal(typeof usage[key].unattributed.searches, "number", key);
    assert.equal(typeof usage[key].unattributed.loads, "number", key);
    assert.ok(Object.values(usage[key].attributionRate).some((v) => v === null), key);
  }
  assert.deepEqual(usage.statsEmpty.unattributed, { searches: 0, loads: 0 });
});

test("sessions hash keeps period, source and resume cursor; bad values are dropped", () => {
  const route = { view: "sessions", filter: { skill: ["skill://private/00000000-0000-4000-8000-000000000001/x"] }, period: "30", src: "dev:a", cur: "abc_-123" };
  const back = parseHash(buildHash(route));
  assert.equal(back.period, "30"); assert.equal(back.src, "dev:a"); assert.equal(back.cur, "abc_-123");
  assert.equal(parseHash("#/sessions?period=7").period, "7");
  assert.equal(buildHash({ view: "sessions", filter: {}, period: "7" }), "#/sessions");
  assert.equal(parseHash("#/sessions?period=9").period, undefined);
  assert.equal(parseHash("#/sessions?cur=%3Cx%3E").cur, undefined);
});

test("hostedSkillLabel shows catalog names for private skill URIs, never the trailing digest", () => {
  const id = "00000000-0000-4000-8000-000000000001";
  const names = new Map([[id, "skillar-publish"]]);
  const digest = "a".repeat(64);
  assert.equal(state.hostedSkillLabel(`skill://private/${id}/${digest}/SKILL.md`, names), "skillar-publish");
  assert.equal(state.hostedSkillLabel(`skillar://private/${id}/${digest}/SKILL.md`, names), "skillar-publish");
  assert.equal(state.hostedSkillLabel(`skill://private/${id}/${digest}/SKILL.md`, new Map()), "비공개 스킬 00000000");
  assert.equal(state.hostedSkillLabel("skill://local/root/git-helper/SKILL.md", names), "git-helper");
  assert.equal(state.skillKey(`skill://private/${id}/${digest}/SKILL.md`), id);
  assert.equal(state.skillKey(`skillar://private/${id}/`), id);
  assert.equal(state.skillKey("skill://local/root/x/SKILL.md"), "skill://local/root/x/SKILL.md");
});

test("hosted failures keep only the latest result per request kind and ignore aborted requests", async () => {
  const state = await loadState();
  let f = state.NO_HOSTED_FAILURES;
  // 취소된 요청의 "실패"는 세지 않는다.
  f = state.recordHostedFailures(f, "list", ["a", "b"], true);
  assert.deepEqual(state.hostedFailedSources(f), []);
  // 실제 실패(취소가 아님)는 남는다.
  f = state.recordHostedFailures(f, "list", ["b"], false);
  f = state.recordHostedFailures(f, "count", ["b", "c"], false);
  assert.deepEqual(state.hostedFailedSources(f).sort(), ["b", "c"]);
  // 같은 종류의 최신 결과가 성공이면 이전 실패는 사라진다(누적하지 않는다).
  f = state.recordHostedFailures(f, "count", [], false);
  assert.deepEqual(state.hostedFailedSources(f), ["b"]);
  // 취소된 요청은 이미 있는 실패도 지우지 않는다.
  f = state.recordHostedFailures(f, "list", [], true);
  assert.deepEqual(state.hostedFailedSources(f), ["b"]);
});
