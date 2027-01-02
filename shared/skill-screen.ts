// 스킬 화면의 계산. hosted 보고서(Worker)와 로컬 daemon 화면(브라우저)이 같은 코드를 쓴다.
import { requestRecords, searchResult, type RequestRecord } from "./facts/request-status.js";
import type { TraceStep } from "./facts/types.js";

const str = (value: unknown): string | undefined => typeof value === "string" ? value : undefined;
const candidateUris = (value: unknown): string[] =>
  Array.isArray(value)
    ? value.map(candidate => str((candidate as Record<string, unknown> | null)?.uri)).filter((uri): uri is string => uri !== undefined)
    : [];

export function traceRequests(steps: readonly TraceStep[]): RequestRecord[] {
  return requestRecords(steps.map((step, index) => ({ id: `event-${index}`, ts: step.ts, kind: step.kind, data: step.detail })), new Set());
}

/**
 * 검색 후보로 표시된 횟수를 스킬 URI별로 센다 (스킬 화면 "검색 후보" 열).
 * 한 검색에서 같은 URI는 1회만 세고, skill_request가 추적하는 원시 search 이벤트는 건너뛴다.
 */
export function searchCandidateCounts(steps: readonly TraceStep[]): ReadonlyMap<string, number> {
  const counts = new Map<string, number>();
  const tracked = new Set(
    steps.filter(step => step.kind === "skill_request").map(step => str(step.detail.requestId)).filter((id): id is string => id !== undefined),
  );
  const seen = new Set<string>();
  steps.forEach((step, index) => {
    const data = step.detail;
    let key: string, uris: string[];
    if (step.kind === "skill_request" && data.operation === "search") {
      if (data.status === "in_progress" || searchResult(data).result !== "candidates_found") return;
      key = str(data.traceId) ?? str(data.requestId) ?? `wrapped-search-${index}`;
      uris = candidateUris(data.candidates);
      const first = str(data.firstCandidateUri) ?? uris[0];
      if (!uris.length && first) uris = [first];
    } else if (step.kind === "search") {
      if (tracked.has(str(data.requestId) ?? "")) return;
      key = str(data.traceId) ?? str(data.trace_id) ?? `search-${index}`;
      uris = candidateUris(data.candidates);
    } else return;
    if (seen.has(key)) return;
    seen.add(key);
    for (const uri of new Set(uris)) counts.set(uri, (counts.get(uri) ?? 0) + 1);
  });
  return counts;
}

export type SkillDigest = { readonly digest: string; readonly ts: number };
/** 읽은 스킬 URI → 매니페스트 다이제스트 (버전 표시용). 같은 URI의 나중 읽기가 앞 읽기를 덮어쓴다. */
export function loadDigests(steps: readonly TraceStep[]): ReadonlyMap<string, string> {
  return new Map([...latestLoads(steps)].map(([uri, load]) => [uri, load.digest]));
}
/** 세션을 넘어 고를 수 있게 읽은 시각도 함께 둔다. */
function latestLoads(steps: readonly TraceStep[]): ReadonlyMap<string, SkillDigest> {
  const digests = new Map<string, SkillDigest>();
  for (const step of steps) {
    if (step.kind !== "load") continue;
    const uri = str(step.detail.uri), digest = str(step.detail.manifestDigest);
    if (uri && digest) digests.set(uri, { digest, ts: step.ts });
  }
  return digests;
}

export type ObservedSession = {
  readonly session: string; readonly events: number; readonly requests: readonly RequestRecord[];
  readonly candidates: ReadonlyMap<string, number>; readonly digests: ReadonlyMap<string, SkillDigest>;
};
export function observeSession(session: string, steps: readonly TraceStep[]): ObservedSession {
  return { session, events: steps.length, requests: traceRequests(steps),
    candidates: searchCandidateCounts(steps), digests: latestLoads(steps) };
}

const DAY_MS = 86_400_000, KST_OFFSET_MS = 9 * 3_600_000;
function weekStartOf(timestamp: number): number {
  const day = Math.floor((timestamp + KST_OFFSET_MS) / DAY_MS);
  return (day - (new Date(day * DAY_MS).getUTCDay() + 6) % 7) * DAY_MS - KST_OFFSET_MS;
}

export type SkillScreenRow = {
  readonly uri: string; readonly name?: string; readonly digest?: string;
  readonly candidates: number; readonly reads: number; readonly sessions: number;
  /** KST 주 시작 시각별 읽기 수. 화면이 오늘 기준 4주를 고르므로 다시 쓴 보고서도 주가 밀리지 않는다. */
  readonly weeks: readonly (readonly [number, number])[];
};
export type SkillScreenSummary = {
  readonly sessions: number;
  /** 요청 수를 셀 수 있었는지. 세션이 하나도 읽히지 않았으면 false. */
  readonly measured: boolean;
  readonly searches: number; readonly loads: number;
  readonly skills: readonly SkillScreenRow[];
  /** 읽지 못한 세션이 있어 빠진 값이 있다. */
  readonly partial: boolean;
};

export function summarizeSkillScreen(
  input: { readonly sessions: number; readonly observed: readonly ObservedSession[]; readonly partial: boolean },
  range: { readonly from?: number | undefined; readonly to?: number | undefined },
  names: ReadonlyMap<string, string> = new Map(),
): SkillScreenSummary {
  let searches = 0, loads = 0;
  const candidates = new Map<string, number>();
  const digests = new Map<string, SkillDigest>();
  const skills = new Map<string, { reads: number; sessions: Set<string>; weeks: Map<number, number> }>();
  for (const result of input.observed) {
    for (const [uri, count] of result.candidates) candidates.set(uri, (candidates.get(uri) ?? 0) + count);
    for (const [uri, digest] of result.digests) {
      const held = digests.get(uri);
      if (held === undefined || digest.ts >= held.ts) digests.set(uri, digest);
    }
    for (const record of result.requests) {
      const ts = record.startedAt ?? record.endedAt;
      if (ts === undefined || range.from !== undefined && ts < range.from || range.to !== undefined && ts >= range.to) continue;
      if (record.operation === "search") searches++; else loads++;
      if (record.operation !== "load" || record.status !== "succeeded" || !record.uri) continue;
      let skill = skills.get(record.uri);
      if (!skill) skills.set(record.uri, skill = { reads: 0, sessions: new Set(), weeks: new Map() });
      skill.reads++;
      skill.sessions.add(result.session);
      const week = weekStartOf(ts);
      skill.weeks.set(week, (skill.weeks.get(week) ?? 0) + 1);
    }
  }
  return {
    sessions: input.sessions, measured: input.observed.length > 0, searches, loads, partial: input.partial,
    skills: [...skills].map(([uri, skill]) => {
      const name = names.get(uri), digest = digests.get(uri)?.digest;
      return { uri, ...(name === undefined ? {} : { name }), ...(digest === undefined ? {} : { digest }),
        candidates: candidates.get(uri) ?? 0, reads: skill.reads, sessions: skill.sessions.size, weeks: [...skill.weeks] };
    }),
  };
}
