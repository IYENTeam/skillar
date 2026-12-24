// 호스팅 세션 화면(cloud 모드): 리포트 작업 없이 D1 평문 요약(api.sessionIndex)만 읽는다.
// 시작 시각은 session_facts에 실제 행이 있을 때만 보이고, 없으면 "시작 알 수 없음"이다. 최근 활동(마지막
// 이벤트) 시각은 별도 열로만 보이며 시작으로 읽히지 않게 한다. 요청문·상태·토큰·자동 실행·소요 시간은
// 이 색인에 없으므로 열 자체를 두지 않는다(값을 지어내지 않는다). 본문은 리포트 화면 링크로만 연다.
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { SESSION_EVENT_DETAILS_MAX, type SessionEventDetailsItem } from "../../../shared/activity-dashboard";
import { ApiError } from "../api";
import type { EventDetailResult, SessionIndexEvents, SessionIndexList } from "../cloud";
import { createMergedSessionIndex, type MergedCursor, type MergedRow, type SourceIndex } from "../session-index-merge";
import { Icon } from "../components/icons";
import { installStyles } from "../charts/sankey";
import { IconButton } from "../foundation/controls/buttons";
import { TimePeriodSelect } from "../foundation/controls/date-range";
import { TableRow, TableToolbar } from "../foundation/table/parts";
import { tableStyles } from "../foundation/table/styles";
import { Alert, EmptyState, StatusMessage } from "../foundation/widgets/messages";
import { NO_HOSTED_FAILURES, RUNTIME_LABEL, buildHash, hostedFailedSources, hostedSkillLabel, recordHostedFailures, skillKey, type HostedFailureKind, type Route, type ViewProps } from "../state";
import { formatActivity, kstActivityWindow, kstDay } from "../time";
import { sessionsStyles } from "./sessions/styles";

type Row = MergedRow;
type EventRow = SessionIndexEvents["events"][number];
export const PAGE_SIZE = 7;

const clock = new Intl.DateTimeFormat("ko-KR", { timeZone: "Asia/Seoul", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
const day = (ms: number) => new Date(ms).toLocaleDateString("ko-KR", { timeZone: "Asia/Seoul" });
const full = (ms: number) => new Date(ms).toLocaleString("ko-KR", { timeZone: "Asia/Seoul" });
export const runtimeLabel = (runtime: string | null): string =>
  runtime === null || runtime === "unknown" ? "실행 환경 미제공" : (RUNTIME_LABEL as Record<string, string>)[runtime] ?? runtime;
export const KIND_LABEL: Record<string, string> = {
  session_start: "세션 시작", prompt: "요청문", search: "검색", load: "스킬 읽기", read_file: "파일 읽기",
  native_skill: "기본 스킬", llm_call: "모델 호출", tool_call: "도구 호출", session_end: "세션 종료",
  error: "오류", skill_request: "스킬 요청",
};
export const kindLabel = (kind: string | null): string => kind === null ? "종류 알 수 없음" : KIND_LABEL[kind] ?? kind;

/** 호스트(app.tsx)가 보기 가능한 출처마다 색인 읽기 수단을 등록한다. select는 리포트(본문) 화면이 쓰는 출처를 바꾼다. */
export type HostedSources = { readonly sources: readonly SourceIndex[]; readonly select: (key: string) => void };
let registry: HostedSources | undefined;
const listeners = new Set<() => void>();
export function configureHostedSources(next: HostedSources | undefined): void {
  registry = next; for (const listener of listeners) listener();
}
/** 출처가 등록된 경우에만 호스팅 색인 목록을 쓴다. 등록이 없으면 기존 목록·리포트 경로를 그대로 둔다. */
export function useHostedConfigured(): boolean { return useSyncExternalStore(subscribe, () => registry !== undefined); }
const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener); }; };
const peekValue = (row: Pick<Row, "source" | "sessionId">) => `${row.source}/${row.sessionId}`;
export const splitPeek = (peek: string): { source: string; sessionId: string } => {
  const at = peek.indexOf("/");
  return at < 0 ? { source: "", sessionId: peek } : { source: peek.slice(0, at), sessionId: peek.slice(at + 1) };
};
/** 개발자용 화면별 D1 읽기 행 수(숨김 토글): 주소에 ?devrows=1 을 붙여 연 적이 있거나(주소는 곧 정리되므로 불러올 때
 *  한 번 읽는다) localStorage "skillar-dev-rows"가 "1"일 때만 보인다. 일반 사용자 화면에는 나오지 않는다. */
const devFromUrl = typeof location !== "undefined" && new URLSearchParams(location.search).has("devrows");
if (devFromUrl) { try { localStorage.setItem("skillar-dev-rows", "1"); } catch { /* 저장 불가면 이번 방문만 */ } }
export const showRowsRead = (): boolean => {
  if (devFromUrl) return true;
  try { return localStorage.getItem("skillar-dev-rows") === "1"; } catch { return false; }
};

installStyles("hosted-sessions", `
.hs-list[hidden]{display:none}
.hs-title{margin:0 0 16px;font-size:clamp(26px,4vw,36px);letter-spacing:-.04em}
.hs-summary,.hs-unknown{color:var(--ink-2);font-size:12px}
.hs-partial{margin:0 0 8px}
.hs-source,.hs-runtime,.hs-shortcut{display:inline-flex;align-items:center;gap:6px;min-height:44px}
.hs-list select,.hs-detail select{min-height:40px;max-width:100%;padding:4px 8px;border:1px solid var(--lf-border);border-radius:8px;background:var(--lf-modal);color:inherit}
.hs-shortcut input{accent-color:var(--accent);margin:0}
.hs-src{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.hs-counts{font-variant-numeric:tabular-nums}
.hs-skills{display:block;min-width:0;padding-inline-end:24px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-family:var(--lf-font-mono,monospace)}
.hs-pager{display:flex;align-items:center;justify-content:flex-end;gap:12px;margin-top:12px;font-size:12px;color:var(--ink-2)}
.hs-rows{font-size:11px;color:var(--ink-3);text-align:right}
.session-table .cell-hscounts{width:12%}
.hs-detail{min-width:0;overflow-wrap:anywhere}
.hs-detail .hs-title{margin-top:16px}
.hs-detail-summary{display:flex;gap:8px;margin:12px 0 24px}
.hs-detail-summary span{border:1px solid var(--lf-border);padding:6px 10px;border-radius:6px}
.hs-detail-grid{display:grid;grid-template-columns:minmax(0,3fr) minmax(0,2fr);gap:16px}
.hs-detail-grid>section{min-width:0}
.hs-detail-grid h2{margin:0;font-size:18px}
.hs-detail-grid dl{display:grid;grid-template-columns:auto 1fr;gap:8px 16px}.hs-detail-grid dd{margin:0}
.hs-timeline-bar{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px}
.hs-timeline{list-style:none;padding:0;margin:12px 0}
.hs-timeline button{display:flex;align-items:center;gap:12px;width:100%;padding:8px;min-height:44px;text-align:left;border:0;border-bottom:1px solid var(--lf-border);background:transparent;color:inherit}
.hs-timeline button[aria-pressed=true]{background:var(--lf-muted);box-shadow:inset 2px 0 var(--accent)}
.hs-timeline time{font-variant-numeric:tabular-nums;color:var(--ink-2)}
.hs-timeline .hs-event-badge{flex:none}
.hs-timeline-date{margin:0;padding:12px 8px 6px;border-bottom:1px solid var(--lf-border);color:var(--ink-2);font-size:14px}
.hs-event-text{flex:1 1 0;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-family:var(--font-mono);color:var(--ink)}
@media(max-width:767px){.hs-detail-grid{grid-template-columns:minmax(0,1fr)}}
@media(max-width:639px){
  .session-table.hs-table tr{display:grid;grid-template-columns:minmax(88px,42%) minmax(0,1fr);gap:4px 8px;padding:12px 4px}
  .session-table-frame.lf-table-surface .session-table.hs-table td{display:grid;grid-template-columns:subgrid;grid-column:1/-1;align-items:center;min-height:20px}
  .session-table.hs-table td::before{content:attr(data-label);color:var(--ink-2)}
  .session-table.hs-table td .rowlink{min-height:44px}
  .hs-timeline button{flex-wrap:wrap;align-content:center}
  .hs-event-text{flex-basis:100%;font-family:inherit;font-weight:700}
}

`);

function encodeCursor(cursor: MergedCursor): string {
  return btoa(JSON.stringify(cursor)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
/** 주소의 커서는 신뢰하지 않는다: 모양이 맞지 않으면 처음 쪽으로 돌아간다(서버는 어차피 범위 읽기만 한다). */
function decodeCursor(value: string | undefined): MergedCursor | null {
  if (value === undefined) return null;
  try {
    const parsed: unknown = JSON.parse(atob(value.replace(/-/g, "+").replace(/_/g, "/")));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return null;
    const out: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(parsed)) {
      if (entry === "done") { out[key] = "done"; continue; }
      const cursor = entry as { lastEventMs?: unknown; sessionId?: unknown };
      if (typeof cursor?.lastEventMs !== "number" || typeof cursor.sessionId !== "string") return null;
      out[key] = { lastEventMs: cursor.lastEventMs, sessionId: cursor.sessionId };
    }
    return out as MergedCursor;
  } catch { return null; }
}

let catalogNames: ReadonlyMap<string, string> | undefined;
/** 보관함 스킬 이름표(같은 출처 /api/skills). 못 읽으면 빈 표로 두고 이름 대신 "비공개 스킬 …"을 보인다. */
function useSkillNames(): ReadonlyMap<string, string> {
  const [names, setNames] = useState<ReadonlyMap<string, string>>(catalogNames ?? new Map());
  useEffect(() => {
    if (catalogNames !== undefined) return;
    const controller = new AbortController();
    fetch("/api/skills", { credentials: "same-origin", signal: controller.signal }).then(r => r.ok ? r.json() : Promise.reject(new Error("skills"))).then((body: unknown) => {
      const list = (body as { skills?: { skillId?: unknown; name?: unknown }[] }).skills ?? [];
      catalogNames = new Map(list.flatMap(item => typeof item.skillId === "string" && typeof item.name === "string" ? [[item.skillId, item.name] as const] : []));
      setNames(catalogNames);
    }, () => undefined);
    return () => controller.abort();
  }, []);
  return names;
}

const detailKindOf = (event: EventRow) =>
  event.kind === "search" || event.kind === "read_file" || event.kind === "load" ? event.kind : null;
const DETAILS_RETRY_MS = 1000;
/** Asking again can help after a timeout, a lost connection or a server error, not after a refusal. */
const isTemporary = (error: unknown) => !(error instanceof ApiError && error.status >= 400 && error.status < 500);
/** What a timeline row may add: the search text or the skill name. Without a real value the row stays as it is. */
function eventText(item: SessionEventDetailsItem | undefined, names: ReadonlyMap<string, string>): string | undefined {
  if (item?.state !== "ok") return undefined;
  if (item.detail.kind === "search") return item.detail.value.trim() || undefined;
  // A private skill is named as in the session list. Other addresses name the skill only by the folder that holds SKILL.md.
  return item.skillUri !== undefined && (skillKey(item.skillUri) !== item.skillUri || /[^/]\/SKILL\.md$/i.test(item.skillUri))
    ? hostedSkillLabel(item.skillUri, names) : undefined;
}

/** 행 높이를 고르게 두려고 한 개만 글자로 보인다(스킬 필터 중이면 그 스킬). 나머지 이름은 title에 둔다. */
function ReadSkill({ skills, filtered, names }: { readonly skills: Row["skills"]; readonly filtered: string | undefined; readonly names: ReadonlyMap<string, string> }) {
  const labels = [...new Map(skills.map(s => [skillKey(s.skillId), s.skillId])).values()]
    .sort((a, b) => Number(filtered !== undefined && b.includes(filtered)) - Number(filtered !== undefined && a.includes(filtered)))
    .map(id => hostedSkillLabel(id, names));
  return <span className="hs-skills" title={labels.join(", ")}>{labels[0]}</span>;
}

export function HostedSessionsView({ route, navigate }: ViewProps) {
  sessionsStyles(); tableStyles();
  const hosted = useSyncExternalStore(subscribe, () => registry);
  const skillNames = useSkillNames();
  const now = Date.now();
  // 기간 기본값은 최근 7일(승인 제안서 31행). 기간은 최근 활동 시각 기준이고 위쪽 끝은 열어 둔다.
  const period = (route.period === "30" || route.period === "60" || route.period === "90" || route.period === "all" ? route.period : "7") as "7" | "30" | "60" | "90" | "all";
  const setPeriod = (value: "7" | "30" | "60" | "90" | "all") => navigate({ ...route, view: "sessions", period: value, cur: undefined, peek: undefined });
  // 스킬 보기: /skills에서 넘어온 ?skill=<UUID 또는 URI>. 세션 중 그 스킬을 읽은 적 있는 것만 보인다.
  const skillId = useMemo(() => /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/.exec(route.filter.skill?.[0] ?? "")?.[0], [route.filter.skill]);
  const activityWindow = useMemo(() => period === "all" ? undefined : kstActivityWindow(Date.now(), Number(period)), [period]);
  const openedRow = useRef<string | null>(null);
  const listHeading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (route.peek) { openedRow.current = route.peek; return; }
    if (openedRow.current === null) return;
    const key = openedRow.current;
    openedRow.current = null;
    const row = Array.from(document.querySelectorAll<HTMLElement>("[data-hosted-session]")).find(node => node.dataset.hostedSession === key);
    (row ?? listHeading.current)?.focus();
  }, [route.peek]);
  const sourceKey = route.src ?? null; // null = 출처 전체(기본). 주소에 남아 공유·새로고침에서 유지된다.
  const setSourceKey = (key: string | null) => navigate({ ...route, view: "sessions", src: key ?? undefined, cur: undefined, peek: undefined });
  const chosen = useMemo(() => hosted?.sources.filter(s => sourceKey === null || s.key === sourceKey) ?? [], [hosted, sourceKey]);
  const index = useMemo(() => hosted === undefined || chosen.length === 0 ? undefined : createMergedSessionIndex(chosen), [hosted, chosen]);
  const [failures, setFailures] = useState(NO_HOSTED_FAILURES);
  const failed = hostedFailedSources(failures);
  const recordFailed = (kind: HostedFailureKind, sources: readonly string[], aborted: boolean) => setFailures(current => recordHostedFailures(current, kind, sources, aborted));
  const labelOf = (key: string) => hosted?.sources.find(s => s.key === key)?.label ?? "알 수 없는 출처";
  const [runtimes, setRuntimes] = useState<string[]>([]);
  const shortcut = route.noRead === true;
  // URL의 cur는 "지금 쪽의 시작 커서"다. 그 쪽부터 이어 보며(앞쪽 위치는 모름) 이전 쪽 버튼은 꺼 둔다.
  const [anchor] = useState<MergedCursor | null>(() => decodeCursor(route.cur));
  const [pages, setPages] = useState<(MergedCursor | null)[]>([anchor]); // 각 쪽의 시작 커서
  const [page, setPage] = useState(0);
  const [list, setList] = useState<Awaited<ReturnType<NonNullable<typeof index>["list"]>>>();
  const [total, setTotal] = useState<number>();
  const [options, setOptions] = useState<{ runtime: string | null; sessions: number }[]>();
  const [error, setError] = useState<"permission" | "failed">();
  const [busy, setBusy] = useState(true);
  const [reload, setReload] = useState(0);
  const filter = useMemo(() => ({ activityWindow, runtimes, searchWithoutRead: shortcut, ...(skillId === undefined ? {} : { skillId }) }), [activityWindow, runtimes, shortcut, skillId]);
  const filterKey = JSON.stringify([filter, sourceKey, hosted?.sources.map(s => s.key)]);
  const rowsRead = useRef<Record<string, number | null>>({});
  const [, repaint] = useState(0);
  const track = (screen: string, value: number | null) => { rowsRead.current[screen] = value; repaint(n => n + 1); };
  // 필터가 바뀌면 처음 쪽으로 돌아간다.
  const firstFilter = useRef(true);
  useEffect(() => { if (firstFilter.current) { firstFilter.current = false; return; } setPages([null]); setPage(0); }, [filterKey]);
  // 현재 쪽의 시작 커서를 주소에 남긴다(replace: 쪽을 넘길 때마다 기록이 쌓이지 않게).
  useEffect(() => {
    const cursor = pages[page] ?? null;
    const enc = cursor === null ? undefined : encodeCursor(cursor);
    if (enc === route.cur) return;
    history.replaceState(null, "", buildHash({ ...route, cur: enc }));
  }, [pages, page]);
  useEffect(() => {
    if (index === undefined) return;
    const controller = new AbortController();
    index.filterOptions(controller.signal).then(result => { if (controller.signal.aborted) return; setOptions(result.runtimes.map(r => ({ ...r }))); track("filterOptions", result.rowsRead); recordFailed("options", result.failed.map(f => f.source), controller.signal.aborted); }, () => undefined);
    return () => controller.abort();
  }, [index, reload]);
  useEffect(() => {
    if (index === undefined) return;
    const controller = new AbortController();
    setTotal(undefined); setFailures(current => recordHostedFailures(current, "count", [], false));
    index.count(filter, controller.signal).then(result => { if (controller.signal.aborted) return; setTotal(result.total); track("count", result.rowsRead); recordFailed("count", result.failed.map(f => f.source), false); }, () => undefined);
    return () => controller.abort();
  }, [index, filterKey, reload]);
  useEffect(() => {
    if (index === undefined) return;
    const controller = new AbortController();
    setBusy(true);
    index.list(filter, { limit: PAGE_SIZE, cursor: pages[page] ?? null }, controller.signal).then(result => {
      if (controller.signal.aborted) return;
      setList(result); recordFailed("list", result.failed.map(f => f.source), false); setError(undefined); track("list", result.rowsRead);
      setPages(current => current[page + 1] !== undefined || result.nextCursor === null ? current : [...current, result.nextCursor]);
    }, (err: unknown) => {
      if (controller.signal.aborted) return;
      setError(err instanceof ApiError && err.status === 403 ? "permission" : "failed");
    }).finally(() => { if (!controller.signal.aborted) setBusy(false); });
    return () => controller.abort();
  }, [index, filterKey, page, reload]);

  const rows = list?.sessions ?? [];
  const selected = rows.find(row => peekValue(row) === route.peek);
  const detailRoute = (row: Row): Route => {
    const cursor = pages[page];
    return { ...route, view: "sessions", cur: cursor == null ? undefined : encodeCursor(cursor), peek: peekValue(row), event: undefined };
  };
  if (hosted === undefined) return <StatusMessage level="DEFAULT" announce message="출처 불러오는 중…" />;
  if (index === undefined) return <EmptyState title="세션을 불러올 수 없습니다" description="이 화면은 클라우드 출처에서만 사용할 수 있습니다." />;
  const hasFilter = runtimes.length > 0 || shortcut || period !== "7" || sourceKey !== null || skillId !== undefined;
  const clear = () => { setRuntimes([]); const { skill: _skill, ...rest } = route.filter; navigate({ ...route, filter: rest, noRead: undefined, period: "7", src: undefined, cur: undefined, peek: undefined }); };
  const runtimeChoices = (options ?? []).filter(o => o.runtime !== null)
    .map(o => ({ value: o.runtime as string, label: runtimeLabel(o.runtime), count: o.sessions }));
  const first = page * PAGE_SIZE + 1;
  const anchored = anchor !== null;
  const detailOpen = Boolean(route.peek);
  return <><section hidden={detailOpen} className="sessions-console pe-console hs-list" data-pe-screen="sessions-table" aria-busy={busy}>
    <div className="dashboard-body-hero"><img src="/dashboard-art/sessions.png" alt="" /><h1 className="hs-title" ref={listHeading} tabIndex={-1}>세션</h1>
      <TimePeriodSelect label="기간(최근 활동 기준)" hideLabel icon="calendar" value={period}
        options={[{ value: "all", label: "전체 기간" }, { value: "custom", label: "지정 기간", disabled: true },
          { value: "7", label: "최근 7일" }, { value: "30", label: "최근 30일" },
          { value: "60", label: "최근 60일" }, { value: "90", label: "최근 90일" }]}
        onChange={days => { if (days === "7" || days === "30" || days === "60" || days === "90" || days === "all") setPeriod(days); }} />
    </div>
    <div className="session-toolbar"><TableToolbar>
      <label className="hs-source"><span className="sr-only">출처</span><select value={sourceKey ?? ""} aria-label="출처" onChange={event => setSourceKey(event.currentTarget.value || null)}>
        <option value="">출처 전체</option>
        {hosted.sources.map(s => <option key={s.key} value={s.key}>{s.label}</option>)}
      </select></label>
      <label className="hs-runtime"><span className="sr-only">실행 환경</span><select value={runtimes[0] ?? ""} onChange={event => {
        const runtime = event.currentTarget.value;
        setRuntimes(runtime ? [runtime] : []);
      }}>
        <option value="">실행 환경 전체</option>
        {runtimeChoices.map(choice => <option key={choice.value} value={choice.value}>{choice.label}</option>)}
      </select></label>
      <label className="hs-shortcut"><input type="checkbox" checked={shortcut} onChange={event => navigate({ ...route, noRead: event.currentTarget.checked || undefined, cur: undefined, peek: undefined })} />검색 있음 · 읽기 없음</label>
      <span className="session-toolbar__count" role="status">{total === undefined ? "세는 중…" : `세션 ${total.toLocaleString("ko-KR")}개`}</span>
      {skillId !== undefined && <span className="hs-chip" role="status">스킬 {hostedSkillLabel(`skill://private/${skillId}/`, skillNames)} 읽은 세션만
        <button type="button" className="pe-button" aria-label="스킬 필터 해제" onClick={() => { const { skill: _s, ...rest } = route.filter; navigate({ ...route, filter: rest, cur: undefined, peek: undefined }); }}>해제</button></span>}
    </TableToolbar></div>
    {failed.length > 0 && <div className="hs-partial"><Alert variant="warning" announce>
      {`출처 ${failed.length}개(${failed.map(labelOf).join(", ")})를 불러오지 못해 빠져 있습니다. 아래 목록과 개수는 전체가 아닙니다.`}
      {" "}<button type="button" className="btn" onClick={() => { setPages([null]); setPage(0); setReload(n => n + 1); }}>다시 시도</button></Alert></div>}
    {error && <Alert variant="destructive" announce action={<button type="button" className="btn" onClick={() => { setError(undefined); setPages([null]); setPage(0); setReload(n => n + 1); }}>다시 시도</button>}>
      {error === "permission" ? "이 기록을 볼 권한이 없습니다" : "세션을 불러오지 못했습니다"}</Alert>}
    <div className="hs-body">
      <div className="session-results" tabIndex={-1} aria-label="세션 기록">
        {busy && list === undefined && <StatusMessage level="DEFAULT" announce message="세션 불러오는 중…" />}
        {list !== undefined && rows.length === 0 && (hasFilter
          ? <EmptyState title="조건에 맞는 세션이 없습니다" description="기간을 늘리거나 필터를 해제하세요."
              action={<button type="button" className="btn" onClick={clear}>필터 해제</button>} />
          : <EmptyState title="아직 기록된 세션이 없습니다" description="올린 기록에 이벤트가 있으면 여기에 나타납니다. 출처 기기에서 최신 기록을 올리고 출처를 다시 불러오세요." />)}
        {rows.length > 0 && <div className="sessions__frame session-table-frame lf-table-surface" data-density={route.density ?? "compact"}>
          <table className="sessions session-table hs-table" data-density={route.density ?? "compact"}>
            <caption className="sr-only">세션 기록. 최근 활동이 늦은 순입니다.</caption>
            <thead><tr>
              <th scope="col" className="cell-hsactive" aria-sort="descending">최근 활동 <span aria-hidden="true">↓</span></th>
              <th scope="col" className="cell-hsruntime">실행 환경</th>
              <th scope="col" className="cell-hssource">출처</th>
              <th scope="col" className="cell-hscounts">검색</th>
              <th scope="col" className="cell-hscounts">읽기</th>
              <th scope="col" className="cell-hsskills">읽은 스킬</th>
            </tr></thead>
            <tbody>{rows.map(row => <TableRow key={peekValue(row)} data-session-id={row.sessionId} data-hosted-session={peekValue(row)} selected={route.peek === peekValue(row)} onOpen={() => navigate(detailRoute(row))}>
              <td className="cell-hsactive" data-label="최근 활동"><a className="rowlink" href={buildHash(detailRoute(row))}>
                <time dateTime={new Date(row.lastEventMs).toISOString()} title={`마지막 이벤트 ${full(row.lastEventMs)}`}>{formatActivity(row.lastEventMs, now)}</time><span className="hs-row-arrow" aria-hidden="true">›</span></a></td>
              <td className="cell-hsruntime" data-label="실행 환경">{row.runtime === null ? <span className="hs-unknown">{runtimeLabel(row.runtime)}</span> : <span className="hs-runtime-name"><svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" aria-hidden="true"><rect x="3" y="5" width="18" height="14" rx="2"/><path d="m7 9 3 3-3 3m5 0h4"/></svg>{runtimeLabel(row.runtime)}</span>}</td>
              <td className="cell-hssource" data-label="출처"><span className="hs-src" title={labelOf(row.source)}>{labelOf(row.source)}</span></td>
              <td className="cell-hscounts hs-counts" data-label="검색">{row.searches}</td>
              <td className="cell-hscounts hs-counts" data-label="읽기" data-zero={row.reads === 0 || undefined}>{row.reads}</td>
              <td className="cell-hsskills" data-label="읽은 스킬">{row.skills.length === 0 ? <span className="hs-unknown" title="읽은 스킬 없음" aria-label="읽은 스킬 없음">—</span>
                : <ReadSkill skills={row.skills} filtered={skillId} names={skillNames} />}</td>
            </TableRow>)}</tbody>
          </table>
        </div>}
        {rows.length > 0 && <nav className="hs-pager" aria-label="표 페이지" aria-busy={busy}>
          <span role="status">{anchored ? `공유된 위치에서 이어서 ${rows.length}개` : total === undefined ? `${first}–${first + rows.length - 1}` : `${first}–${first + rows.length - 1} / ${total.toLocaleString("ko-KR")}`}</span>
          <IconButton label="이전" icon="chevronLeft" variant="outline" disabled={busy || page === 0} onClick={() => setPage(page - 1)} />
          <IconButton label="다음" icon="chevronRight" variant="outline" disabled={busy || list?.nextCursor === null || list === undefined} onClick={() => setPage(page + 1)} />
        </nav>}
        {showRowsRead() && <p className="hs-rows" data-testid="rows-read">D1 읽은 행(화면별): {Object.entries(rowsRead.current).map(([k, v]) => `${k} ${v ?? "알 수 없음"}`).join(" · ")}</p>}
      </div>
    </div>
  </section>
  {route.peek && <HostedPeek key={route.peek} route={route} navigate={navigate} row={selected} peek={route.peek} index={index} skillNames={skillNames} label={labelOf} select={hosted.select} />}
  </>;
}

function HostedPeek({ route, navigate, row, peek, index, skillNames, label, select }: Pick<ViewProps, "route" | "navigate"> & {
  readonly row?: Row; readonly peek: string; readonly index: ReturnType<typeof createMergedSessionIndex>;
  readonly skillNames: ReadonlyMap<string, string>;
  readonly label: (key: string) => string; readonly select: (key: string) => void;
}) {
  const now = Date.now();
  const { source, sessionId } = splitPeek(peek);
  const [events, setEvents] = useState<EventRow[]>([]);
  const [cursor, setCursor] = useState<SessionIndexEvents["nextCursor"]>(null);
  const [state, setState] = useState<"loading" | "ready" | "failed">("loading");
  const [request, setRequest] = useState<{ cursor: SessionIndexEvents["nextCursor"] }>({ cursor: null });
  const [eventKind, setEventKind] = useState("all");
  const [selectedEvent, setSelectedEvent] = useState<string>();
  const [copyStatus, setCopyStatus] = useState<"copied" | "failed">();
  const copySessionId = async () => {
    setCopyStatus(undefined);
    try {
      await navigator.clipboard.writeText(sessionId);
      setCopyStatus("copied");
    } catch {
      setCopyStatus("failed");
    }
  };
  const copyMessage = copyStatus === "copied" ? "전체 세션 ID를 복사했습니다." :
    copyStatus === "failed" ? "세션 ID를 복사하지 못했습니다." : "";
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => { heading.current?.focus(); }, []);
  useEffect(() => {
    const controller = new AbortController();
    index.events(source, sessionId, { limit: 200, cursor: request.cursor }, controller.signal).then(result => {
      if (controller.signal.aborted) return;
      setEvents(current => request.cursor === null ? [...result.events] : [...current, ...result.events]);
      setCursor(result.nextCursor);
      setState("ready");
    }, () => { if (!controller.signal.aborted) setState("failed"); });
    return () => controller.abort();
  }, [index, source, sessionId, request]);
  const load = (next: SessionIndexEvents["nextCursor"]) => { setState("loading"); setRequest({ cursor: next }); };
  const close = () => navigate({ ...route, peek: undefined, event: undefined });
  const report = buildHash({ ...route, view: "trace", sessionId, peek: undefined, event: undefined });
  const visible = events.filter(event => eventKind === "all" || (eventKind === "search" ? event.kind === "search" : event.kind === "load" || event.kind === "read_file"));
  // The heading has the day of the last event, so the first row shows its own date when the session began on another day.
  const lastEventMs = row?.lastEventMs ?? events.at(-1)?.timestampMs;
  const severalDays = events[0] !== undefined && lastEventMs !== undefined && kstDay(events[0].timestampMs) !== kstDay(lastEventMs);
  const active = visible.find(event => event.entityKey === selectedEvent) ?? visible[0];
  const detailKind = active === undefined ? null : detailKindOf(active);
  const eventKey = active?.entityKey;
  const eventTime = active?.timestampMs;
  const [detail, setDetail] = useState<{ key: string; time: number; kind: string; result: EventDetailResult }>();
  useEffect(() => {
    if (eventKey === undefined || eventTime === undefined || detailKind === null) return;
    const controller = new AbortController();
    setDetail(undefined);
    const publish = (result: EventDetailResult) => {
      if (!controller.signal.aborted) setDetail({ key: eventKey, time: eventTime, kind: detailKind, result });
    };
    index.eventDetail(source, { sessionId, entityKey: eventKey, timestampMs: eventTime, kind: detailKind }, controller.signal)
      .then(result => publish(result.detail?.kind === detailKind ? result : { detail: null }), () => publish({ detail: null }));
    return () => controller.abort();
  }, [index, source, sessionId, eventKey, eventTime, detailKind]);
  const activeDetail = detail?.key === eventKey && detail?.time === eventTime && detail?.kind === detailKind ? detail : undefined;
  // Row texts arrive after the rows, one page at a time. undefined means a row was asked for and has none.
  const [rowDetails, setRowDetails] = useState<ReadonlyMap<string, SessionEventDetailsItem | undefined>>(new Map());
  const failedOnce = useRef(new Set<string>());
  // An event whose time moved between two pages is listed twice; the later entry is the current one.
  const pending = [...new Map(visible.map(event => [event.entityKey, event])).values()]
    .filter(event => detailKindOf(event) !== null && !rowDetails.has(event.entityKey)).slice(0, SESSION_EVENT_DETAILS_MAX);
  const pendingKey = JSON.stringify(pending.map(event => event.entityKey));
  useEffect(() => {
    if (pending.length === 0) return;
    const controller = new AbortController();
    let retry: ReturnType<typeof setTimeout> | undefined;
    const publish = (items: readonly SessionEventDetailsItem[]) => {
      if (controller.signal.aborted) return;
      const found = new Map(items.map(item => [item.entityKey, item]));
      // Deferred rows stay pending for the next request, as long as this one settled another row.
      const settled = pending.filter(event => found.get(event.entityKey)?.state !== "deferred");
      setRowDetails(current => new Map([...current, ...(settled.length > 0 ? settled : pending)
        .map(event => [event.entityKey, found.get(event.entityKey)] as const)]));
    };
    const ask = () => {
      index.eventDetails(source, sessionId, pending.flatMap(event => {
        const kind = detailKindOf(event);
        return kind === null ? [] : [{ entityKey: event.entityKey, timestampMs: event.timestampMs, kind }];
      }), controller.signal).then(result => publish(result.events), error => {
        if (controller.signal.aborted) return;
        const again = isTemporary(error) && pending.every(event => !failedOnce.current.has(event.entityKey));
        for (const event of pending) failedOnce.current.add(event.entityKey);
        if (again) retry = setTimeout(ask, DETAILS_RETRY_MS);
        else publish([]);
      });
    };
    ask();
    return () => { controller.abort(); clearTimeout(retry); };
  }, [index, source, sessionId, pendingKey]);
  const eventName = (event: EventRow) => event.kind === "search" ? "스킬 검색" : kindLabel(event.kind);
  const eventBadge = (event: EventRow) => {
    const kind = event.kind === "search" ? "search" : event.kind === "load" || event.kind === "read_file" ? "read" : "other";
    return <span className="hs-event-badge" data-event-kind={kind}>
      {kind !== "other" && <Icon name={kind === "search" ? "search" : "file"} />}{eventName(event)}
    </span>;
  };
  return <section className="hs-detail pe-console" aria-labelledby="hs-detail-title" data-pe-screen="sessions-peek">
    <button type="button" className="pe-button" onClick={close}>← 세션 목록</button>
    <div className="dashboard-body-hero hs-detail-hero"><img src="/dashboard-art/session-detail.png" alt="" /><div><h1 className="hs-title" id="hs-detail-title" ref={heading} tabIndex={-1}>{row ? runtimeLabel(row.runtime) : "세션 상세"}</h1>
    <p className="hs-detail-meta">
      <span className="hs-detail-context">
        <span className="hs-detail-source" title={label(source)}>{label(source)}</span>
        {row && <> <span>· <time dateTime={new Date(row.lastEventMs).toISOString()} title={full(row.lastEventMs)}>{day(row.lastEventMs)}</time></span></>}
      </span>{" "}
      <span className="hs-detail-id">· 세션 <code>{sessionId.slice(0, 8)}</code>
        <button type="button" className="hs-copy-id" aria-label="전체 세션 ID 복사" title={copyMessage || "전체 세션 ID 복사"} onClick={copySessionId}>
          <Icon name={copyStatus === "copied" ? "check" : copyStatus === "failed" ? "close" : "copy"} />
        </button>
      </span>
      <span className="sr-only" role="status">{copyMessage}</span>
    </p></div>
    {row && <div className="hs-detail-summary" aria-label="세션 요약"><span>검색 {row.searches}회</span><span>읽기 {row.reads}회</span></div>}</div>
    <div className="hs-detail-grid">
      <section aria-labelledby="hs-timeline-title">
        <div className="hs-timeline-bar"><h2 id="hs-timeline-title">활동 타임라인</h2>
          <select aria-label="이벤트 종류" value={eventKind} onChange={event => setEventKind(event.currentTarget.value)}>
            <option value="all">전체 이벤트</option><option value="search">스킬 검색</option><option value="read">스킬 읽기</option>
          </select>
        </div>
        {state === "loading" && <StatusMessage level="DEFAULT" announce message="이벤트 불러오는 중…" />}
        {state === "failed" && <Alert variant="destructive" announce action={<button type="button" className="btn" onClick={() => load(request.cursor)}>다시 시도</button>}>이벤트를 불러오지 못했습니다</Alert>}
        {state === "ready" && visible.length === 0 && <p className="hs-unknown">{eventKind === "read" ? "표시할 읽기 이벤트가 없습니다." : "표시할 이벤트가 없습니다."}</p>}
        <ol className="hs-timeline">{visible.map((event, at) => {
          const text = eventText(rowDetails.get(event.entityKey), skillNames);
          const previous = visible[at - 1];
          const newDay = previous === undefined ? severalDays || kstDay(event.timestampMs) !== kstDay(lastEventMs!) : kstDay(previous.timestampMs) !== kstDay(event.timestampMs);
          return <li key={event.entityKey} data-kind={event.kind ?? "unknown"}>
          {newDay && <p className="hs-timeline-date"><time dateTime={new Date(event.timestampMs).toISOString()}>{day(event.timestampMs)}</time></p>}
          <button type="button" aria-pressed={active?.entityKey === event.entityKey} onClick={() => setSelectedEvent(event.entityKey)}>
            <time dateTime={new Date(event.timestampMs).toISOString()} title={full(event.timestampMs)}>{clock.format(event.timestampMs)}</time>{eventBadge(event)}
            {text !== undefined && <span className="hs-event-text">{text}</span>}
          </button>
        </li>; })}</ol>
        {cursor !== null && state === "ready" && <button type="button" className="btn" onClick={() => load(cursor)}>이벤트 더 보기</button>}
      </section>
      <section className="hs-event-panel" aria-labelledby="hs-event-title"><h2 id="hs-event-title">이벤트 상세</h2>
        {active && <><h3 className="hs-event-kind">{eventBadge(active)}</h3><dl><dt>시각</dt><dd><time dateTime={new Date(active.timestampMs).toISOString()} title={full(active.timestampMs)}>{clock.format(active.timestampMs)}</time></dd>
          {activeDetail?.result.skillName !== undefined && <><dt>스킬</dt><dd>{activeDetail.result.skillName}</dd></>}
          {(detailKind === "search" || detailKind === "read_file") && <><dt>{detailKind === "search" ? "검색어" : "읽은 파일"}</dt><dd>{activeDetail === undefined ? "확인 중…" : activeDetail.result.detail?.value ?? "미확인"}</dd></>}</dl></>}
        {row?.reads === 0 && <p className="hs-unknown">읽기 기록 없음</p>}
      </section>
      <footer className="hs-detail-footer"><a className="pe-button" onClick={() => select(source)} href={report}>세션 보고서 열기 <Icon name="external" /></a></footer>
    </div>
  </section>;
}
