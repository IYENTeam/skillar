// 호스팅 세션 화면(cloud 모드): 리포트 작업 없이 D1 평문 요약(api.sessionIndex)만 읽는다.
// 시작 시각은 session_facts에 실제 행이 있을 때만 보이고, 없으면 "시작 알 수 없음"이다. 최근 활동(마지막
// 이벤트) 시각은 별도 열로만 보이며 시작으로 읽히지 않게 한다. 요청문·상태·토큰·자동 실행·소요 시간은
// 이 색인에 없으므로 열 자체를 두지 않는다(값을 지어내지 않는다). 본문은 리포트 화면 링크로만 연다.
import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { SESSION_EVENT_DETAILS_MAX, type SessionEventDetailsItem } from "../../../shared/activity-dashboard";
import { retentionCopy } from "../../../shared/dist/report-retention.js";
import { ApiError } from "../api";
import type { EventDetailResult, SessionIndexEvents, SessionIndexList } from "../cloud";
import { createMergedSessionIndex, type MergedCursor, type MergedRow, type SourceIndex } from "../session-index-merge";
import { Icon } from "../components/icons";
import { IconButton } from "../foundation/controls/buttons";
import { TableRow } from "../foundation/table/parts";
import { Alert, EmptyState, StatusMessage } from "../foundation/widgets/messages";
import { useSkillNames } from "../components/skill-names";
import { useNarrow } from "../components/use-narrow";
import { NO_HOSTED_FAILURES, RUNTIME_LABEL, buildHash, hostedFailedSources, hostedSkillLabel, recordHostedFailures, skillKey, type HostedFailureKind, type Route, type ViewProps } from "../state";
import { formatActivity, kstActivityWindow, kstDay } from "../time";

type Row = MergedRow;
type EventRow = SessionIndexEvents["events"][number];
export const PAGE_SIZE = 7;

const clock = new Intl.DateTimeFormat("ko-KR", { timeZone: "Asia/Seoul", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
const day = (ms: number) => new Date(ms).toLocaleDateString("ko-KR", { timeZone: "Asia/Seoul" });
const full = (ms: number) => new Date(ms).toLocaleString("ko-KR", { timeZone: "Asia/Seoul" });
export const runtimeLabel = (runtime: string | null): string =>
  runtime === null || runtime === "unknown" ? "알 수 없는 에이전트" : (RUNTIME_LABEL as Record<string, string>)[runtime] ?? runtime;
export const KIND_LABEL: Record<string, string> = {
  session_start: "세션 시작", prompt: "요청문", search: "검색", load: "스킬 읽기", read_file: "파일 읽기",
  native_skill: "기본 스킬", llm_call: "모델 호출", tool_call: "도구 호출", session_end: "세션 종료",
  error: "오류", skill_request: "스킬 요청",
};
export const kindLabel = (kind: string | null): string => kind === null ? "종류 알 수 없음" : KIND_LABEL[kind] ?? kind;

/** 호스트(app.tsx)가 보기 가능한 출처마다 색인 읽기 수단을 등록한다. */
export type HostedSources = {
  readonly sources: readonly SourceIndex[];
  /** The host draws agent names and tiles; without it a row shows the recorded name only. */
  readonly agent?: (runtime: string | null) => { readonly name: string; readonly tile: ReactNode };
};
let registry: HostedSources | undefined;
const listeners = new Set<() => void>();
export function configureHostedSources(next: HostedSources | undefined): void {
  registry = next; for (const listener of listeners) listener();
}
/** The host's agent name and tile, when a host drew them. */
export const hostedAgent = (runtime: string | null) => registry?.agent?.(runtime);
/** The name of the device an address chooses. */
export const hostedSourceLabel = (key: string | undefined) => registry?.sources.find(source => source.key === key)?.label;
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

/** 스킬 필터 중이면 그 스킬을 먼저, 최대 두 개를 조각으로 보인다. 모든 이름은 title에 둔다. */
function ReadSkill({ skills, filtered, names }: { readonly skills: Row["skills"]; readonly filtered: string | undefined; readonly names: ReadonlyMap<string, string> }) {
  const labels = [...new Map(skills.map(s => [skillKey(s.skillId), s.skillId])).values()]
    .sort((a, b) => Number(filtered !== undefined && b.includes(filtered)) - Number(filtered !== undefined && a.includes(filtered)))
    .map(id => hostedSkillLabel(id, names));
  return <span className="hs-skills" title={labels.join(", ")}>{labels.slice(0, 2).map(label => <span key={label} className="k-chip"><span className="k-doc"><Icon name="file" /></span>{label}</span>)}
    {labels.length > 2 && <span className="k-chip" aria-hidden="true">+{labels.length - 2}</span>}</span>;
}

export function HostedSessionsView({ route, navigate }: ViewProps) {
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
  const agentOf = (runtime: string | null) => hosted.agent?.(runtime) ?? { name: runtimeLabel(runtime), tile: null };
  const setSkillOff = () => { const { skill: _s, ...rest } = route.filter; navigate({ ...route, filter: rest, cur: undefined, peek: undefined }); };
  const first = page * PAGE_SIZE + 1;
  const anchored = anchor !== null;
  const detailOpen = Boolean(route.peek);
  return <><section hidden={detailOpen} className="kit hs-list" data-pe-screen="sessions-table" aria-busy={busy}>
    <div className="k-heading"><h1 ref={listHeading} tabIndex={-1}>세션</h1>
      <span className="k-select"><select aria-label="기간(최근 활동 기준)" value={period} onChange={event => setPeriod(event.currentTarget.value as typeof period)}>
        <option value="all">전체 기간</option><option value="custom" disabled>지정 기간</option>
        <option value="7">최근 7일</option><option value="30">최근 30일</option><option value="60">최근 60일</option><option value="90">최근 90일</option>
      </select></span>
    </div>
    <div className="hs-bar">
      <label className="hs-source k-select"><span className="sr-only">출처</span><select value={sourceKey ?? ""} aria-label="출처" onChange={event => setSourceKey(event.currentTarget.value || null)}>
        <option value="">출처 전체</option>
        {hosted.sources.map(s => <option key={s.key} value={s.key}>{s.label}</option>)}
      </select></label>
      <label className="hs-runtime k-select"><span className="sr-only">실행 환경</span><select value={runtimes[0] ?? ""} onChange={event => {
        const runtime = event.currentTarget.value;
        setRuntimes(runtime ? [runtime] : []);
      }}>
        <option value="">실행 환경 전체</option>
        {runtimeChoices.map(choice => <option key={choice.value} value={choice.value}>{agentOf(choice.value).name}</option>)}
      </select></label>
      <label className="hs-shortcut"><input type="checkbox" checked={shortcut} onChange={event => navigate({ ...route, noRead: event.currentTarget.checked || undefined, cur: undefined, peek: undefined })} />검색 있음 · 읽기 없음</label>
      {skillId !== undefined && <span className="hs-chip" role="status"><span className="k-chip">스킬 {hostedSkillLabel(`skill://private/${skillId}/`, skillNames)} 읽은 세션만</span>
        <button type="button" className="k-ctl" aria-label="스킬 필터 해제" onClick={setSkillOff}>해제</button></span>}
      <span className="hs-count" role="status">{total === undefined ? "세는 중…" : `세션 ${total.toLocaleString("ko-KR")}개`}</span>
    </div>
    {failed.length > 0 && <div className="hs-partial k-box k-pad" role="alert">
      <p>{`출처 ${failed.length}개(${failed.map(labelOf).join(", ")})를 불러오지 못해 빠져 있습니다. 아래 목록과 개수는 전체가 아닙니다.`}</p>
      <button type="button" className="k-ctl" onClick={() => { setPages([null]); setPage(0); setReload(n => n + 1); }}>다시 시도</button></div>}
    {list?.expired && <p className="k-note" role="status">{retentionCopy.partial}</p>}
    {list?.skillsPending && <p className="k-note" role="status">스킬 기록을 다시 정리하는 중이라 스킬 수가 다른 화면과 다를 수 있습니다.</p>}
    {error && <div className="k-box k-state" role="alert"><p>{error === "permission" ? "이 기록을 볼 권한이 없습니다" : "세션을 불러오지 못했습니다"}</p>
      <button type="button" className="k-ctl" onClick={() => { setError(undefined); setPages([null]); setPage(0); setReload(n => n + 1); }}>다시 시도</button></div>}
    <div className="session-results" tabIndex={-1} aria-label="세션 기록">
      {busy && list === undefined && <div className="hs-loading" role="status"><span className="sr-only">세션 불러오는 중…</span><span className="k-skel" /><span className="k-skel" /><span className="k-skel" /></div>}
      {list !== undefined && rows.length === 0 && <div className="k-box k-state">{hasFilter
        ? <><h2>조건에 맞는 세션이 없습니다</h2><p>기간을 늘리거나 필터를 해제하세요.</p><button type="button" className="k-ctl" onClick={clear}>필터 해제</button></>
        : <><h2>아직 기록된 세션이 없습니다</h2><p>올린 기록에 이벤트가 있으면 여기에 나타납니다. 출처 기기에서 최신 기록을 올리고 출처를 다시 불러오세요.</p></>}</div>}
      {rows.length > 0 && <table className="hs-table">
        <caption className="sr-only">세션 기록. 최근 활동이 늦은 순입니다.</caption>
        <thead><tr>
          <th scope="col"><span className="sr-only">에이전트 그림</span></th>
          <th scope="col">실행 환경</th>
          <th scope="col" aria-sort="descending">최근 활동 <span aria-hidden="true">↓</span></th>
          <th scope="col">출처</th>
          <th scope="col">검색</th>
          <th scope="col">읽기</th>
          <th scope="col">읽은 스킬</th>
        </tr></thead>
        <tbody>{rows.map(row => { const agent = agentOf(row.runtime); return <TableRow key={peekValue(row)} data-session-id={row.sessionId} data-hosted-session={peekValue(row)} selected={route.peek === peekValue(row)} onOpen={() => navigate(detailRoute(row))}>
          <td className="hs-mark" aria-hidden="true">{agent.tile}</td>
          <td className="hs-agent" data-label="실행 환경"><strong>{agent.name}</strong></td>
          <td className="hs-when" data-label="최근 활동"><a className="rowlink" href={buildHash(detailRoute(row))}>
            <time dateTime={new Date(row.lastEventMs).toISOString()} title={`마지막 이벤트 ${full(row.lastEventMs)}`}>{formatActivity(row.lastEventMs, now)}</time><span className="sr-only">, {agent.name} 세션 열기</span></a></td>
          <td className="hs-src" data-label="출처"><span title={labelOf(row.source)}>{labelOf(row.source)}</span></td>
          <td className="hs-num" data-label="검색">{row.searches}</td>
          <td className="hs-num" data-label="읽기" data-zero={row.reads === 0 || undefined}>{row.reads}</td>
          <td className="hs-read" data-label="읽은 스킬">{row.skills.length === 0 ? <span className="hs-unknown" title="읽은 스킬 없음" aria-label="읽은 스킬 없음">—</span>
            : <ReadSkill skills={row.skills} filtered={skillId} names={skillNames} />}</td>
        </TableRow>; })}</tbody>
      </table>}
      {rows.length > 0 && <nav className="hs-pager" aria-label="표 페이지" aria-busy={busy}>
        <span role="status">{anchored ? `공유된 위치에서 이어서 ${rows.length}개` : total === undefined ? `${first}–${first + rows.length - 1}` : `${first}–${first + rows.length - 1} / ${total.toLocaleString("ko-KR")}`}</span>
        <button type="button" className="k-ctl k-icon" aria-label="이전" disabled={busy || page === 0} onClick={() => setPage(page - 1)}><span aria-hidden="true">‹</span></button>
        <button type="button" className="k-ctl k-icon" aria-label="다음" disabled={busy || list?.nextCursor === null || list === undefined} onClick={() => setPage(page + 1)}><span aria-hidden="true">›</span></button>
      </nav>}
      {showRowsRead() && <p className="hs-rows" data-testid="rows-read">D1 읽은 행(화면별): {Object.entries(rowsRead.current).map(([k, v]) => `${k} ${v ?? "알 수 없음"}`).join(" · ")}</p>}
    </div>
  </section>
  {route.peek && <HostedPeek key={route.peek} route={route} navigate={navigate} row={selected} peek={route.peek} index={index} skillNames={skillNames} label={labelOf} agentOf={agentOf} />}
  </>;
}

function HostedPeek({ route, navigate, row, peek, index, skillNames, label, agentOf }: Pick<ViewProps, "route" | "navigate"> & {
  readonly agentOf: NonNullable<HostedSources["agent"]>;
  readonly row?: Row; readonly peek: string; readonly index: ReturnType<typeof createMergedSessionIndex>;
  readonly skillNames: ReadonlyMap<string, string>;
  readonly label: (key: string) => string;
}) {
  const narrow = useNarrow("(max-width: 700px)");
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
  const report = buildHash({ ...route, view: "trace", sessionId, source, peek: undefined, event: undefined });
  const visible = events.filter(event => eventKind === "all" || (eventKind === "search" ? event.kind === "search" : event.kind === "load" || event.kind === "read_file"));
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
  const agent = row ? agentOf(row.runtime) : undefined;
  const facts = active && <dl className="k-kv"><dt>시각</dt><dd><time dateTime={new Date(active.timestampMs).toISOString()} title={full(active.timestampMs)}>{clock.format(active.timestampMs)}</time></dd>
    {activeDetail?.result.skillName !== undefined && <><dt>스킬</dt><dd>{activeDetail.result.skillName}</dd></>}
    {(detailKind === "search" || detailKind === "read_file") && <><dt>{detailKind === "search" ? "검색어" : "읽은 파일"}</dt><dd>{activeDetail === undefined ? "확인 중…" : activeDetail.result.detail?.value === "" ? "검색 글은 남기지 않았어요" : activeDetail.result.detail?.value ?? "미확인"}</dd></>}</dl>;
  const panel = <>{active && <><h3 className="hs-event-kind">{eventBadge(active)}</h3>{facts}</>}
    {row?.reads === 0 && <p className="hs-unknown">읽기 기록 없음</p>}</>;
  return <section className="kit hs-detail" aria-labelledby="hs-detail-title" data-pe-screen="sessions-peek">
    <button type="button" className="k-text hs-back" onClick={close}>← 세션 목록</button>
    <div className="k-box hs-head">{agent?.tile}
      <div><h1 id="hs-detail-title" ref={heading} tabIndex={-1}>{agent?.name ?? "세션 상세"}</h1>
        <p className="hs-detail-meta">
          <span title={label(source)}>{label(source)}</span>
          {row && <span>· <time dateTime={new Date(row.lastEventMs).toISOString()} title={full(row.lastEventMs)}>{day(row.lastEventMs)}</time></span>}
          <span>· 세션 <code>{sessionId.slice(0, 8)}</code></span>
          <button type="button" className="k-ctl k-icon hs-copy-id" aria-label="전체 세션 ID 복사" title={copyMessage || "전체 세션 ID 복사"} onClick={copySessionId}>
            <Icon name={copyStatus === "copied" ? "check" : copyStatus === "failed" ? "close" : "copy"} />
          </button>
          <span className="sr-only" role="status">{copyMessage}</span>
        </p></div>
      {row && <div className="hs-sum" aria-label="세션 요약"><span><b>{row.searches}</b>검색</span><span><b>{row.reads}</b>읽기</span></div>}</div>
    <div className="hs-detail-grid">
      <section aria-labelledby="hs-timeline-title">
        <div className="k-colhead"><h2 id="hs-timeline-title">활동 타임라인</h2>
          <span className="k-select"><select aria-label="이벤트 종류" value={eventKind} onChange={event => setEventKind(event.currentTarget.value)}>
            <option value="all">전체 이벤트</option><option value="search">스킬 검색</option><option value="read">스킬 읽기</option>
          </select></span>
        </div>
        {state === "loading" && <p className="k-note" role="status">이벤트 불러오는 중…</p>}
        {state === "failed" && <div className="k-box k-state" role="alert"><p>이벤트를 불러오지 못했습니다</p><button type="button" className="k-ctl" onClick={() => load(request.cursor)}>다시 시도</button></div>}
        {state === "ready" && visible.length === 0 && <p className="hs-unknown">{eventKind === "read" ? "표시할 읽기 이벤트가 없습니다." : "표시할 이벤트가 없습니다."}</p>}
        <ol className="hs-timeline">{visible.map((event, at) => {
          const text = eventText(rowDetails.get(event.entityKey), skillNames);
          const previous = visible[at - 1];
          const newDay = previous === undefined || kstDay(previous.timestampMs) !== kstDay(event.timestampMs);
          const pressed = active?.entityKey === event.entityKey;
          return <li key={event.entityKey} data-kind={event.kind ?? "unknown"}>
          {newDay && <p className="hs-timeline-date"><time dateTime={new Date(event.timestampMs).toISOString()}>{day(event.timestampMs)}</time></p>}
          <button type="button" aria-pressed={pressed} onClick={() => setSelectedEvent(event.entityKey)}>
            <time dateTime={new Date(event.timestampMs).toISOString()} title={full(event.timestampMs)}>{clock.format(event.timestampMs)}</time>{eventBadge(event)}
            {text !== undefined && <span className="hs-event-text">{text}</span>}
          </button>
          {narrow && pressed && <div className="k-box hs-inline" role="region" aria-label="이벤트 상세">{panel}</div>}
        </li>; })}</ol>
        {cursor !== null && state === "ready" && <button type="button" className="k-ctl" onClick={() => load(cursor)}>이벤트 더 보기</button>}
      </section>
      {!narrow && <section className="k-box k-pad hs-event-panel" aria-labelledby="hs-event-title"><h2 id="hs-event-title">이벤트 상세</h2>{panel}</section>}
    </div>
    <p className="hs-endlink"><a className="k-ctl" href={report}>세션 보고서 열기</a></p>
  </section>;
}
