import { z } from "zod";
import {
  dashboardPaths, dashboardProfilesSchema, dashboardSourceSchema, dashboardReportStatusSchema, dashboardEvalReceiptSchema,
  dashboardSessionListResultSchema, dashboardSessionCountResultSchema, dashboardSessionFilterOptionsResultSchema,
  dashboardSessionMetricsResultSchema, dashboardSessionEventsResultSchema, dashboardOverviewResultSchema,
  dashboardSessionEventDetailResultSchema, dashboardSessionEventDetailsResultSchema, type sessionEventSelectionSchema,
  type DashboardSource, type DashboardReportStatus,
} from "../../shared/activity-dashboard";
import { eventLeaseSchema, eventPaths, replaySchema } from "../../shared/activity-events";
import { goneCopy, REPORT_PRESSURE, reportPressureCopy } from "../../shared/report-retention";
import type { ActivityQuery } from "../../shared/activity-query";
import type { Filter } from "../src/types.js";
import { ApiError, goneError, isTooLarge, type Api, type EventHandlers, type LiveState, type SessionListRow } from "./api";
import { createCloudLive, type CloudLiveOptions } from "./cloud-events";
import { cloudError, readCloudReport } from "./cloud-report";

export type CloudApiOptions = {
  readonly fetch?: typeof fetch;
  readonly signal?: AbortSignal;
  readonly onReport?: (report: DashboardReportStatus) => void;
  readonly onUnauthorized: () => void;
  readonly tz?: string;
  readonly pollIntervalMs?: number;
  readonly maxPolls?: number;
  readonly timeoutMs?: number;
  /** Injectable scheduler for deterministic polling; must honor cancellation. */
  readonly wait?: (milliseconds: number, signal: AbortSignal) => Promise<void>;
  /** Enables WebSocket-first live invalidations with SSE fallback; absent keeps the snapshot-only adapter. */
  readonly live?: CloudLiveOptions;
};
/** 세션 화면용 평문 인덱스 읽기(리포트 작업 없이 D1 요약만). 필터의 기간은 최근 활동 시각 범위이고,
 *  startedMs null은 "시작 시각 모름"이다(첫 이벤트 시각으로 채우지 않는다). rowsRead는 화면별 D1 읽기 행 수(개발자용). */
export type SessionIndexFilter = {
  readonly activityWindow?: { readonly fromMs: number; readonly toMs: number };
  readonly activeFromMs?: number; readonly activeToMs?: number;
  readonly runtimes?: readonly string[]; readonly searchWithoutRead?: boolean; readonly skillId?: string;
};
export type SessionIndexList = z.infer<typeof dashboardSessionListResultSchema>;
export type SessionIndexCount = z.infer<typeof dashboardSessionCountResultSchema>;
export type SessionIndexFilterOptions = z.infer<typeof dashboardSessionFilterOptionsResultSchema>;
export type SessionIndexMetrics = z.infer<typeof dashboardSessionMetricsResultSchema>;
export type SessionIndexEvents = z.infer<typeof dashboardSessionEventsResultSchema>;
export type EventSelection = z.infer<typeof sessionEventSelectionSchema>;
export type EventDetailResult = z.infer<typeof dashboardSessionEventDetailResultSchema>;
export type EventDetails = z.infer<typeof dashboardSessionEventDetailsResultSchema>;
export type SessionIndexApi = {
  /** At most SESSION_EVENT_DETAILS_MAX events; each answers with its own state. */
  eventDetails(sessionId: string, events: readonly Omit<EventSelection, "sessionId">[], signal?: AbortSignal): Promise<EventDetails>;
  eventDetail(selection: EventSelection, signal?: AbortSignal): Promise<EventDetailResult>;
  list(filter: SessionIndexFilter, page?: { limit?: number; cursor?: SessionIndexList["nextCursor"] }, signal?: AbortSignal): Promise<SessionIndexList>;
  count(filter: SessionIndexFilter, signal?: AbortSignal): Promise<SessionIndexCount>;
  filterOptions(signal?: AbortSignal): Promise<SessionIndexFilterOptions>;
  metrics(sessionIds: readonly string[], signal?: AbortSignal): Promise<SessionIndexMetrics>;
  events(sessionId: string, page?: { limit?: number; cursor?: SessionIndexEvents["nextCursor"] }, signal?: AbortSignal): Promise<SessionIndexEvents>;
};
export type CloudApi = Api & {
  dispose(): void; refresh(): void; readonly sessionIndex: SessionIndexApi;
  overview(window: NonNullable<SessionIndexFilter["activityWindow"]>, signal?: AbortSignal): Promise<z.infer<typeof dashboardOverviewResultSchema>>;
};
function wait(milliseconds: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => { clearTimeout(timer); reject(signal.reason); };
    const timer = setTimeout(() => { signal.removeEventListener("abort", abort); resolve(); }, milliseconds);
    signal.addEventListener("abort", abort, { once: true });
  });
}
/** One adapter owns one profile lifetime; replace it rather than mutating its profile. */
export function createCloudApi(input: DashboardSource & { readonly label?: string | null }, options: CloudApiOptions): CloudApi {
  const profile = dashboardSourceSchema.unwrap().extend({ label: z.string().nullable().optional() }).parse(input);
  // 요청 본문의 profile은 strict 스키마(deviceId·sourceDomain뿐)라 label을 실으면 400으로 거절된다.
  // label은 화면 표시 전용으로 유지하고, 서버로 보낼 때는 벗겨 낸다.
  const source: DashboardSource = { deviceId: profile.deviceId, sourceDomain: profile.sourceDomain };
  const lifetime = new AbortController();
  const handlers = new Set<EventHandlers>();
  const fetcher = options.fetch ?? globalThis.fetch.bind(globalThis);
  // Five minutes: a device with a month of uploads can take two. The timeout leaves room for the requests in between.
  const maxPolls = options.maxPolls ?? 300;
  const interval = options.pollIntervalMs ?? 1000;
  const timeout = options.timeoutMs ?? 330_000;
  // Single reads, and live refresh: it runs one at a time, so a slow report holds up every later change.
  const shortTimeout = Math.min(timeout, 180_000);
  if (!Number.isInteger(maxPolls) || maxPolls < 0 || !Number.isFinite(interval) || interval < 0 ||
      !Number.isFinite(timeout) || timeout <= 0) throw cloudError("cloud_options", "클라우드 조회 설정이 올바르지 않습니다.");
  let unauthorized = false;
  let liveState: LiveState = "connecting";
  /** Reports being waited for, by query. Several views ask for the same one, and a refresh must not start them again. */
  const inFlight = new Map<string, { readonly report: Promise<unknown>; runtimeSequence?: number | undefined }>();
  /** Source revisions of the reports that ended before the first head read, undefined for one worth asking again. A quick report can end before the connection is up. */
  const endedBeforeHead = new Set<number | undefined>();
  let headRead = false;
  const idle = async () => { while (inFlight.size > 0) await Promise.allSettled([...inFlight.values()].map(item => item.report)); };
  let refreshWaiting: { initial: boolean } | undefined;
  /** Views ask again on a refresh, so it waits until they have what they asked for. */
  async function refreshWhenIdle(initial: boolean) {
    if (refreshWaiting !== undefined) { refreshWaiting.initial &&= initial; return; }
    const waiting = refreshWaiting = { initial };
    await idle();
    refreshWaiting = undefined;
    if (lifetime.signal.aborted) return;
    const shown = [...endedBeforeHead];
    headRead = true;
    endedBeforeHead.clear();
    if (waiting.initial && shown.length > 0 && await isCurrent(shown)) return;
    for (const listener of handlers) listener.onRefresh?.();
  }
  /** Whether reports requested before the first head read already show the newest data. */
  async function isCurrent(sequences: readonly (number | undefined)[]): Promise<boolean> {
    try {
      const { profiles } = await run(async post => dashboardProfilesSchema.parse(await post(dashboardPaths.profiles)));
      const head = profiles.find(item => item.deviceId === source.deviceId && item.sourceDomain === source.sourceDomain);
      return head?.availability === "ready" && sequences.every(sequence => sequence === head.runtimeSequence);
    } catch (error) {
      if (error instanceof Error) return false;
      throw error;
    }
  }
  let snapshot: { readonly filter: Filter; readonly rows: readonly SessionListRow[] } | undefined;
  const live = options.live === undefined ? undefined : createCloudLive({
    changes: (since, signal) => run(async (post) => replaySchema.parse(
      await post(since === null ? eventPaths.changes : `${eventPaths.changes}?since=${since}`)), signal),
    lease: (connectionId, signal) => run(async (post) =>
      eventLeaseSchema.parse(await post(eventPaths.lease, { connectionId })).expiresAtMs, signal),
    sessions: requerySessions,
  }, {
    onState: (state) => {
      liveState = state;
      for (const listener of handlers) listener.onState?.(state);
    },
    onSession: (row) => { for (const listener of handlers) listener.onSession?.(row); },
    onRefresh: (initial = false) => { void refreshWhenIdle(initial); },
  }, options.live);
  const invalidate = () => {
    options.signal?.removeEventListener("abort", externalAbort);
    lifetime.abort();
    live?.stop();
    for (const listener of handlers) listener.onInvalidate?.();
    handlers.clear();
  };
  const externalAbort = () => invalidate();
  options.signal?.addEventListener("abort", externalAbort, { once: true });
  if (options.signal?.aborted) invalidate();
  async function run<T>(
    action: (post: (path: string, body?: object) => Promise<unknown>, signal: AbortSignal) => Promise<T>, extra?: AbortSignal,
    limit = shortTimeout,
  ): Promise<T> {
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(), limit);
    const signal = AbortSignal.any([lifetime.signal, deadline.signal, ...(extra === undefined ? [] : [extra])]);
    async function post(path: string, body?: object): Promise<unknown> {
      signal.throwIfAborted();
      const response = await fetcher(path, {
        method: body === undefined ? "GET" : "POST", credentials: "same-origin", mode: "same-origin", cache: "no-store",
        redirect: "error", signal, headers: { Accept: "application/json", "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (response.status === 401) {
        if (!unauthorized) {
          unauthorized = true;
          invalidate();
          options.onUnauthorized();
        }
        throw new ApiError(401, "cloud_unauthorized", "활동 기록을 보려면 클라우드 계정에 다시 로그인해 주세요.");
      }
      signal.throwIfAborted();
      // 410 names why the records are gone; the screens choose their words by that code.
      if (response.status === 410) {
        const code = ((await response.json().catch(() => null)) as { error?: unknown } | null)?.error;
        const gone = goneCopy(code);
        if (gone !== null) throw new ApiError(410, String(code), gone);
      }
      if (!response.ok) throw new ApiError(response.status, `cloud_http_${response.status}`,
        response.status >= 500 ? "클라우드 보고서 서비스를 일시적으로 사용할 수 없습니다. 잠시 후 다시 시도해 주세요." :
        response.status === 403 ? "이 기기나 동의 설정으로는 보고서를 볼 수 없습니다. 출처를 새로 불러오고 동의 설정을 확인해 주세요." :
        "클라우드 대시보드 요청을 완료하지 못했습니다. 출처를 새로 불러온 뒤 다시 시도해 주세요.");
      const value: unknown = await response.json();
      signal.throwIfAborted();
      return value;
    }
    try {
      signal.throwIfAborted();
      const result = await action(post, signal);
      signal.throwIfAborted();
      return result;
    } catch (error) {
      if (error instanceof ApiError) throw error;
      if (signal.aborted) {
        if (unauthorized) throw new ApiError(401, "cloud_unauthorized", "활동 기록을 보려면 클라우드 계정에 다시 로그인해 주세요.");
        if (lifetime.signal.aborted || extra?.aborted) throw new DOMException("클라우드 대시보드 요청이 취소되었습니다.", "AbortError");
        throw cloudError("cloud_timeout", "클라우드 보고서 요청 시간이 초과되었습니다. 새로고침해 다시 시도해 주세요.");
      }
      throw cloudError("cloud_report", "클라우드 보고서를 읽지 못했습니다. 클라우드 연결을 확인하고 다시 시도해 주세요.");
    } finally {
      clearTimeout(timer);
    }
  }
  /** Live invalidations name no sessions: the last subscribed filter is requeried and diffed row by row. */
  async function requerySessions(signal: AbortSignal): Promise<readonly SessionListRow[]> {
    // The reports in flight show the data before this change; the views ask again after this one.
    await idle();
    signal.throwIfAborted();
    const filter = snapshot?.filter ?? {};
    const previous = new Map((snapshot?.rows ?? []).map((row) => [row.id, JSON.stringify(row)]));
    const rows = await requestReport<SessionListRow[]>({ kind: "sessions", filter }, signal, shortTimeout);
    snapshot = { filter, rows };
    return rows.filter((row) => previous.get(row.id) !== JSON.stringify(row));
  }
  function query<T>(query: ActivityQuery): Promise<T> {
    const key = JSON.stringify(query), pending = inFlight.get(key);
    // The key holds the whole query, so the report has the type this caller asks for.
    if (pending !== undefined) return pending.report as Promise<T>;
    const report = requestReport<T>(query, undefined, timeout, status => { item.runtimeSequence = status.inputRevision.runtimeSequence; })
      .catch((error: unknown) => {
        // Expiry and capacity stay as they are; any other failure may pass.
        if (goneError(error) === null && !isTooLarge(error)) item.runtimeSequence = undefined;
        throw error;
      })
      .finally(() => {
        // After a rebuild the entry belongs to a newer request.
        if (inFlight.get(key) !== item) return;
        inFlight.delete(key);
        if (!headRead) endedBeforeHead.add(item.runtimeSequence);
      });
    const item: { readonly report: Promise<unknown>; runtimeSequence?: number | undefined } = { report };
    inFlight.set(key, item);
    return report;
  }
  function requestReport<T>(
    query: ActivityQuery, extra: AbortSignal | undefined, limit: number, onStatus?: (status: DashboardReportStatus) => void,
  ): Promise<T> {
    return run(async (post, signal) => {
      let status = dashboardReportStatusSchema.parse(await post(dashboardPaths.query, {
        profile: source, requestId: crypto.randomUUID(), query, tz: options.tz ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
      }));
      const jobId = status.jobId;
      let polls = 0;
      for (;;) {
        if (status.jobId !== jobId) throw cloudError("cloud_integrity", "클라우드 보고서 식별 정보가 변경되었습니다.");
        signal.throwIfAborted();
        onStatus?.(status);
        options.onReport?.(status);
        signal.throwIfAborted();
        switch (status.state) {
          case "failed": throw cloudError(status.error ?? "cloud_failed", goneCopy(status.error) ??
            (status.error === REPORT_PRESSURE ? reportPressureCopy :
            "클라우드 보고서 생성에 실패했습니다. 출처를 사용할 수 있는지 확인하고 다시 시도해 주세요."));
          case "complete":
            if (status.pending) throw cloudError("cloud_integrity", "클라우드 보고서의 완료 상태가 올바르지 않습니다.");
            return readCloudReport<T>(status, (part) => post(dashboardPaths.reportResult, { profile: source, jobId, part }), signal);
          case "preparing": case "queued": case "running":
            if (polls++ >= maxPolls) throw cloudError("cloud_pending", "클라우드 보고서가 아직 준비 중입니다. 새로고침해 다시 시도해 주세요.");
            await (options.wait ?? wait)(interval, signal);
            signal.throwIfAborted();
            status = dashboardReportStatusSchema.parse(await post(dashboardPaths.reportStatus, { profile: source, jobId }));
            break;
          default: {
            const exhaustive: never = status.state;
            return exhaustive;
          }
        }
      }
    }, extra, limit);
  }
  const indexFilter = (filter: SessionIndexFilter) => ({
    ...(filter.activityWindow === undefined ? {} : { activityWindow: filter.activityWindow }),
    ...(filter.activeFromMs === undefined ? {} : { activeFromMs: filter.activeFromMs }),
    ...(filter.activeToMs === undefined ? {} : { activeToMs: filter.activeToMs }),
    ...(filter.runtimes === undefined || filter.runtimes.length === 0 ? {} : { runtimes: [...filter.runtimes] }),
    ...(filter.searchWithoutRead === true ? { searchWithoutRead: true } : {}),
    ...(filter.skillId === undefined ? {} : { skillId: filter.skillId }),
  });
  const indexRead = <S extends z.ZodType>(path: string, schema: S, body: object, extra?: AbortSignal): Promise<z.infer<S>> =>
    run(async (post) => schema.parse(await post(path, { profile: source, requestId: crypto.randomUUID(), ...body })), extra);
  const sessionIndex: SessionIndexApi = {
    eventDetail: (selection, signal) => indexRead(dashboardPaths.sessionEventDetail, dashboardSessionEventDetailResultSchema, selection, signal),
    eventDetails: (sessionId, events, signal) => indexRead(dashboardPaths.sessionEventDetails, dashboardSessionEventDetailsResultSchema,
      { sessionId, events }, signal),
    list: (filter, page = {}, signal) => indexRead(dashboardPaths.sessions, dashboardSessionListResultSchema, {
      ...indexFilter(filter), ...(page.limit === undefined ? {} : { limit: page.limit }),
      ...(page.cursor == null ? {} : { cursor: page.cursor }),
    }, signal),
    count: (filter, signal) => indexRead(dashboardPaths.sessionsCount, dashboardSessionCountResultSchema, indexFilter(filter), signal),
    filterOptions: (signal) => indexRead(dashboardPaths.sessionsFilterOptions, dashboardSessionFilterOptionsResultSchema, {}, signal),
    metrics: (sessionIds, signal) => indexRead(dashboardPaths.sessionsMetrics, dashboardSessionMetricsResultSchema, { sessionIds: [...sessionIds] }, signal),
    events: (sessionId, page = {}, signal) => indexRead(dashboardPaths.sessionsEvents, dashboardSessionEventsResultSchema, {
      sessionId, ...(page.limit === undefined ? {} : { limit: page.limit }), ...(page.cursor == null ? {} : { cursor: page.cursor }),
    }, signal),
  };
  return {
    mode: "cloud",
    source: profile,
    sessionIndex,
    overview: (activityWindow, signal) => indexRead(dashboardPaths.overview, dashboardOverviewResultSchema, { activityWindow }, signal),
    sessions: async (filter) => {
      const rows = await query<SessionListRow[]>({ kind: "sessions", filter });
      snapshot = { filter, rows };
      return rows;
    },
    trace: (sessionId) => query({ kind: "trace", sessionId }),
    flow: (filter, opts = {}) => query({ kind: "flow", filter, unit: opts.unit ?? "first_load", top: opts.top ?? 20 }),
    flows: (opts = {}) => query({ kind: "flows", ...opts, limit: opts.limit ?? 20, automated: opts.automated ?? "exclude" }),
    flowReport: (flowId, opts = {}) => query({ kind: "flow-report", flowId, ...opts, limit: opts.limit ?? 100, automated: opts.automated ?? "exclude" }),
    workflowVersions: (name) => query({ kind: "workflow-versions", name }),
    skillReport: (sessionId, opts = {}) => query({ kind: "session-report", sessionId, automated: opts.automated ?? "exclude" }),
    heatmap: (filter, opts = {}) => query({
      kind: "heatmap", filter, tz: opts.tz ?? options.tz ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
      weekStart: opts.weekStart ?? 1, bucketHours: opts.bucket ?? 1,
    }),
    skillWeek: (filter) => query({ kind: "skill-week", filter }),
    stats: (filter = {}) => query({ kind: "stats", filter }),
    skills: () => query({ kind: "skills" }),
    skillScreen: (filter) => query({ kind: "skill-screen", filter }),
    addEvalCase: (input) => run(async (post) => {
      dashboardEvalReceiptSchema.parse(await post(dashboardPaths.evalCases, { profile: source, requestId: crypto.randomUUID(), input }));
    }),
    health: () => run(async (post) => {
      return z.object({ ok: z.boolean(), version: z.string(), transport: z.enum(["snapshot", "live"]) })
        .parse(await post(dashboardPaths.status));
    }),
    events(listener) {
      if (lifetime.signal.aborted) { listener.onInvalidate?.(); return () => undefined; }
      handlers.add(listener);
      if (live === undefined) listener.onState?.("offline");
      else if (handlers.size === 1) live.start();
      else listener.onState?.(liveState);
      return () => {
        handlers.delete(listener);
        if (handlers.size === 0) live?.stop();
      };
    },
    refresh() {
      lifetime.signal.throwIfAborted();
      // Asked for by the user: the views must get new reports, not the ones in flight.
      inFlight.clear();
      for (const listener of handlers) listener.onRefresh?.();
    },
    dispose() {
      options.signal?.removeEventListener("abort", externalAbort);
      invalidate();
    },
  };
}
