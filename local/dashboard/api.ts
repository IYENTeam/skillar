import { requestRecords, summarizeRequests } from "../src/request-status.js";
import type { Attribution, AutomatedMode, Filter, FlowDto, FlowListDto, FlowReportDto, HeatmapDto, SessionRow, SessionSkillReportDto,
  SkillEntry, SkillWeekDto, Store, TraceStep } from "../src/types.js";
import { matchesFilter, serializeFilter } from "./state";
import type { SkillScreenSummary } from "../../shared/skill-screen";
import { goneCopy, REPORT_PRESSURE } from "../../shared/report-retention";
import type { WorkflowSpec } from "../src/workflow/spec.js";

export type Stats = ReturnType<Store["stats"]>;
/** The API may attach the attribution reason for unattributed rows; SessionRow itself does not carry it. */
export type SessionListRow = SessionRow & { attributionReason?: NonNullable<Attribution["reason"]> };
export type LiveState = "connecting" | "live" | "paused" | "offline" | "fixtures";
export type EvalCaseInput = { query: string; expectedUri?: string; fromTraceId?: string };
/** GET /api/flows takes its own range and page size, not the full session Filter. */
export type FlowsQuery = { from?: number; to?: number; limit?: number; automated?: AutomatedMode };
export const FLOWS_PAGE_LIMIT = 20;
export type EventHandlers = {
  onSession?: (row: SessionListRow) => void; onState?: (state: LiveState) => void;
  onRefresh?: () => void; onInvalidate?: () => void;
};

export type Api = {
  mode: "http" | "fixtures" | "cloud";
  /** cloud 모드: 현재 출처(기기·도메인). label은 C(기기 이름) 적용 후 호스트가 채운다. */
  readonly source?: { readonly deviceId: string; readonly sourceDomain: string; readonly label?: string | null };
  dispose?: () => void;
  sessions(filter: Filter): Promise<SessionListRow[]>;
  trace(sessionId: string): Promise<TraceStep[]>;
  flow(filter: Filter, opts?: { unit?: FlowDto["unit"]; top?: number }): Promise<FlowDto>;
  /** Registered herdr flows plus the workspaces without one, newest first. */
  flows(query?: FlowsQuery): Promise<FlowListDto>;
  /** One flow: tree, per-turn finding, per-span usage and the spec comparison. `ws:<id>` addresses a workspace. */
  flowReport(id: string, opts?: FlowsQuery): Promise<FlowReportDto>;
  workflowVersions(name: string): Promise<{ version: number; steps: WorkflowSpec["steps"] }[]>;
  /** The same finding and usage analysis for one session; rejects with 404 on a daemon that predates it. */
  skillReport(sessionId: string, opts?: { automated?: AutomatedMode }): Promise<SessionSkillReportDto>;
  heatmap(filter: Filter, opts?: { tz?: string; weekStart?: 0 | 1; bucket?: 1 | 2 | 4 }): Promise<HeatmapDto>;
  skillWeek(filter: Filter): Promise<SkillWeekDto>;
  /** The filter limits only the unattributed counts (time range and runtime); the other figures stay global. */
  stats(filter?: Filter): Promise<Stats>;
  skills(): Promise<SkillEntry[]>;
  /** cloud 모드: 스킬 화면 전체를 보고서 하나로 계산한다. 없으면 화면이 세션별 trace를 읽어 같은 계산을 한다. */
  skillScreen?(filter: Filter): Promise<SkillScreenSummary>;
  addEvalCase(input: EvalCaseInput): Promise<void>;
  health(): Promise<{ ok: boolean; version: string }>;
  events(handlers: EventHandlers): () => void;
};

export class ApiError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message);
    this.name = "ApiError";
  }
}

const partialReports = new WeakSet<object>();
/** Remember that a report was built without its expired records; views must say so next to its numbers. */
export function markPartial<T>(report: T): T {
  if (typeof report === "object" && report !== null) partialReports.add(report);
  return report;
}
export const isPartial = (report: object | undefined): boolean => report !== undefined && partialReports.has(report);
/** The words for an error that says the records are gone (expired or deleted), or null. */
export const goneError = (error: unknown): string | null => error instanceof ApiError ? goneCopy(error.code) : null;
export const isTooLarge = (error: unknown): boolean => error instanceof ApiError && error.code === REPORT_PRESSURE;

function withQuery(path: string, filter: Filter, extra: Record<string, string | number | undefined> = {}): string {
  const parts = [serializeFilter(filter)];
  for (const [key, value] of Object.entries(extra)) {
    if (value !== undefined && value !== "") parts.push(`${key}=${encodeURIComponent(String(value))}`);
  }
  const query = parts.filter(Boolean).join("&");
  return query ? `${path}?${query}` : path;
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(path, { credentials: "same-origin", ...init, headers: { Accept: "application/json", ...(init?.headers ?? {}) } });
  if (!res.ok) {
    let code = `http_${res.status}`;
    let message = `${init?.method ?? "GET"} ${path} 요청 실패 (${res.status})`;
    try {
      const body = (await res.json()) as { error?: string; message?: string };
      if (body.error) code = body.error;
      if (body.message) message = body.message;
    } catch {
      /* non-JSON error body: keep the status-based message */
    }
    if (res.status === 401) message = "이 브라우저는 대시보드에 로그인하지 않았습니다. 터미널에서 `skillar open`을 실행해 로그인 링크로 여세요.";
    throw new ApiError(res.status, code, message);
  }
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

const httpApi: Api = {
  mode: "http",
  sessions: (filter) => request(withQuery("/api/sessions", filter)),
  trace: (sessionId) => request(`/api/sessions/${encodeURIComponent(sessionId)}/trace`),
  flow: (filter, opts = {}) => request(withQuery("/api/flow", filter, { unit: opts.unit, top: opts.top })),
  flows: (query = {}) => request(withQuery("/api/flows", {}, { from: query.from, to: query.to, limit: query.limit, automated: query.automated })),
  flowReport: (id, opts = {}) => request(withQuery(`/api/flows/${encodeURIComponent(id)}`, {}, {
    automated: opts.automated, from: opts.from, to: opts.to, limit: opts.limit,
  })),
  workflowVersions: (name) => request(`/api/workflows/${encodeURIComponent(name)}/versions`),
  skillReport: (sessionId, opts = {}) =>
    request(withQuery(`/api/sessions/${encodeURIComponent(sessionId)}/skill-report`, {}, { automated: opts.automated })),
  heatmap: (filter, opts = {}) => request(withQuery("/api/heatmap", filter, { tz: opts.tz, weekStart: opts.weekStart, bucket: opts.bucket })),
  skillWeek: (filter) => request(withQuery("/api/skill-week", filter)),
  stats: (filter = {}) => request(withQuery("/api/stats", filter)),
  skills: () => request("/api/skills"),
  addEvalCase: (input) => request("/api/eval-cases", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input) }),
  health: () => request("/healthz"),
  events({ onSession, onState }) {
    onState?.("connecting");
    const source = new EventSource("/api/events/stream");
    source.addEventListener("session", (event) => {
      try {
        onSession?.(JSON.parse((event as MessageEvent<string>).data) as SessionListRow);
      } catch {
        /* a malformed frame is dropped; the next frame still arrives */
      }
    });
    source.onopen = () => onState?.("live");
    source.onerror = () => onState?.(source.readyState === EventSource.CLOSED ? "offline" : "connecting");
    return () => source.close();
  },
};

type FixtureData = {
  stats: Stats;
  statsEmpty: Stats;
  skills: SkillEntry[];
  sessions: SessionListRow[];
  sessions12: string[];
  traces: Record<string, TraceStep[]>;
  flow: FlowDto;
  flow12: FlowDto;
  heatmap: HeatmapDto;
  heatmap12: HeatmapDto;
  skillWeek: SkillWeekDto;
  skillWeek12: SkillWeekDto;
};

function fixtureRequests(steps: TraceStep[]) {
  return requestRecords(steps.map((step, i) => ({ id: `fixture-${i}`, ts: step.ts, kind: step.kind, data: step.detail })));
}

function fixtureRequestFlow(data: FixtureData, rows: SessionListRow[], unit: FlowDto["unit"]): FlowDto {
  const nodes = new Map<string, FlowDto["nodes"][number]>();
  const links = new Map<string, FlowDto["links"][number]>();
  let count = 0;
  for (const row of rows) for (const request of fixtureRequests(data.traces[row.id] ?? [])) {
    if (request.operation !== (unit === "search_requests" ? "search" : "load")) continue;
    count++;
    const values = ["unclassified", request.uri ?? "(none)", request.status];
    const ids = values.map((value, i) => `${["t", "s", "a"][i]}:${value}`);
    values.forEach((value, i) => {
      const node = nodes.get(ids[i]!) ?? { id: ids[i]!, column: i as 0 | 1 | 2, label: value, count: 0 };
      node.count++;
      nodes.set(node.id, node);
    });
    for (const i of [0, 1]) {
      const key = `${ids[i]}|${ids[i + 1]}|${request.status}`;
      const link = links.get(key) ?? { source: ids[i]!, target: ids[i + 1]!, state: request.status, count: 0 };
      link.count++; links.set(key, link);
    }
  }
  return { unit, requestCount: count, sessionCount: rows.length, columns: ["task_type", "skill", "state"], nodes: [...nodes.values()], links: [...links.values()] };
}

/** Usage figures (unattributed counts, null attribution rates) live in their own lazily loaded file and override `stats`. */
type UsageFixtureData = { stats: Partial<Stats>; statsEmpty: Partial<Stats> };

// cloud/cloud-empty: 호스팅(cloud) 모드의 화면을 로컬 예시 기록으로 렌더하는 개발 전용 변형.
// 실제 클라우드 API는 거치지 않고 mode만 "cloud"로 둔다(호스팅 시각 검증용, 운영 계정 불필요).
export type FixtureVariant = "full" | "twelve" | "empty" | "cloud" | "cloud-empty";

export function fixtureVariant(search: string = typeof location === "undefined" ? "" : location.search): FixtureVariant | undefined {
  const value = new URLSearchParams(search).get("fixtures");
  if (value === null) return undefined;
  if (value === "12") return "twelve";
  if (value === "0" || value === "empty" || value === "none") return "empty";
  if (value === "cloud") return "cloud";
  if (value === "cloud-empty") return "cloud-empty";
  return "full";
}

export let api: Api = httpApi;
// Guard the imports themselves: otherwise esbuild can emit orphan fixture chunks.
if (process.env.NODE_ENV !== "production") {
  function fixtureApi(variant: FixtureVariant): Api {
    let loaded: Promise<FixtureData> | undefined;
    const load = (): Promise<FixtureData> => (loaded ??= import("./dev-fixtures.json").then((m) => m.default as unknown as FixtureData));
    const settle = async <T>(compute: (data: FixtureData) => T): Promise<T> => compute(await load());
    let usage: Promise<UsageFixtureData> | undefined;
    const loadUsage = (): Promise<UsageFixtureData> => (usage ??= import("./dev-fixtures-usage.json").then((m) => m.default as unknown as UsageFixtureData));
    const rowsOf = (data: FixtureData): SessionListRow[] => {
      const twelve = new Set(data.sessions12);
      return (variant === "empty" || variant === "cloud-empty" ? [] : variant === "twelve" ? data.sessions.filter((row) => twelve.has(row.id)) : data.sessions).map((row) => ({ ...row, requests: summarizeRequests(fixtureRequests(data.traces[row.id] ?? [])) }));
    };
    return {
      mode: variant === "cloud" || variant === "cloud-empty" ? "cloud" : "fixtures",
      // fixture cloud 변형: label 미제공 상태의 전방호환 표시("이름 없음 · id 앞6")를 재현한다.
      source: variant === "cloud" || variant === "cloud-empty"
        ? { deviceId: "fx9c2k47d1m8", sourceDomain: "fixtures.local", label: null } : undefined,
      sessions: (filter) => settle((data) => rowsOf(data).filter((row) => matchesFilter(row, filter))),
      trace: (sessionId) => settle((data) => data.traces[sessionId] ?? []),
      // The fixture file carries no herdr topology, so the flow APIs answer like a daemon that has never seen herdr.
      flows: (query = {}) =>
        Promise.resolve({
          generatedAt: Date.now(), from: query.from ?? null, to: query.to ?? null, limit: query.limit ?? FLOWS_PAGE_LIMIT,
          automated: query.automated ?? "exclude", flows: [], nextCursor: null,
        }),
      flowReport: (id) => Promise.reject(new ApiError(404, "flow_not_found", `사용 흐름 또는 herdr 작업 공간을 찾을 수 없습니다: ${id}`)),
      workflowVersions: () => Promise.resolve([]),
      skillReport: (sessionId) => Promise.reject(new ApiError(404, "session_not_found", `세션을 찾을 수 없습니다: ${sessionId}`)),
      flow: (filter, opts = {}) =>
        settle((data) => {
          if (opts.unit === "search_requests" || opts.unit === "load_requests") return fixtureRequestFlow(data, rowsOf(data).filter((row) => matchesFilter(row, filter)), opts.unit);
          const dto = variant === "twelve" ? data.flow12 : data.flow;
          return variant === "empty" ? { ...dto, nodes: [], links: [], sessionCount: 0, unit: opts.unit ?? dto.unit } : { ...dto, unit: opts.unit ?? dto.unit };
        }),
      heatmap: () =>
        settle((data) => {
          const dto = variant === "twelve" ? data.heatmap12 : data.heatmap;
          return variant === "empty" ? { ...dto, cells: [], rowTotals: dto.rowTotals.map(() => 0), colTotals: dto.colTotals.map(() => 0) } : dto;
        }),
      skillWeek: () => settle((data) => (variant === "empty" ? { ...data.skillWeek, rows: [] } : variant === "twelve" ? data.skillWeek12 : data.skillWeek)),
      stats: async () => {
        const [data, extra] = await Promise.all([load(), loadUsage()]);
        return variant === "empty" || variant === "cloud-empty" ? { ...data.statsEmpty, ...extra.statsEmpty } : { ...data.stats, ...extra.stats };
      },
      skills: () => settle((data) => data.skills),
      addEvalCase: () => Promise.resolve(),
      health: () => Promise.resolve({ ok: true, version: "fixtures" }),
      events({ onState }) {
        onState?.("fixtures");
        return () => undefined;
      },
    };
  }
  const variant = fixtureVariant();
  if (variant) api = fixtureApi(variant);
}
/** Configure before importing/mounting main; unmount the old App before replacing. */
export function configureApi(next: Api): void {
  if (api !== next) api.dispose?.();
  api = next;
}
