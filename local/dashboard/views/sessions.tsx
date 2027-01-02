import { kstDay } from "../time";
import { useEffect, useMemo, useState } from "react";
import type { FlowListDto, RuntimeId } from "../../src/types.js";
import { reportPressureCopy, retentionCopy } from "../../../shared/report-retention";
import { api, ApiError, goneError, isPartial, isTooLarge, type SessionListRow, type Stats } from "../api";
import { PartialNotice } from "../components/analysis";
import { installStyles } from "../charts/sankey";
import {
  RUNTIME_IDS, RUNTIME_LABEL,
  buildHash, isEmptyFilter, matchesFilter, serializeFilter, type Route, type ViewProps,
} from "../state";
import { SessionFacets } from "./sessions/facets";
import { SessionTable } from "./sessions/table";
import { SessionToolbar } from "./sessions/toolbar";
import { readSkills, sortSessions } from "./sessions/model";
import { sessionsStyles } from "./sessions/styles";
import { useNarrow } from "../components/use-narrow";
import { SessionFilterSheet } from "./sessions/filter-sheet";
import { Alert, EmptyState, StatusMessage } from "../foundation/widgets/messages";

const USAGE_CSS = `
.usage { display: flex; flex-wrap: wrap; align-items: baseline; gap: var(--s-1) var(--s-4); margin: 0; color: var(--ink-2); font-size: var(--fs-cap); font-variant-numeric: tabular-nums; }
.usage__item { display: inline-flex; flex-wrap: wrap; align-items: baseline; gap: var(--s-1) var(--s-2); }
.usage__item[data-usage="unattributed"] { flex-direction: column; align-items: flex-start; }
.usage__key { color: var(--ink-3); }
.usage__why { color: var(--ink-3); text-decoration: underline dotted; text-underline-offset: 3px; cursor: help; }
.usage__why[data-tip]::after { width: min(44ch, calc(100vw - 2 * var(--s-4))); white-space: normal; }
.usage__rate { white-space: nowrap; }
.usage__rate--none { color: var(--ink-3); }
`;

installStyles("sessions-usage", USAGE_CSS);

export const ATTRIBUTION_EXPLAINER =
  "skillar는 실행 환경의 세션 ID, 제공자 메타데이터, 검색 추적 ID 또는 최근 활동 시간으로 MCP 검색·읽기 요청을 세션과 연결합니다. 이 요청들은 연결할 세션을 찾지 못해 저장만 되었으며, 세션 목록에는 포함되지 않습니다.";

/** "-" when the runtime sent no MCP events (no data), otherwise a whole percent (0% means events arrived and none were attributed). */
export function formatRate(rate: number | null | undefined): string {
  return rate === null || rate === undefined ? "-" : `${Math.round(rate * 100)}%`;
}

export function unattributedText(counts: Stats["unattributed"]): string | undefined {
  if (!counts || counts.searches + counts.loads === 0) return undefined;
  return `세션 미연결: 검색 ${counts.searches}건, 읽기 ${counts.loads}건`;
}

/** Runtimes that sent anything or have MCP data, in the canonical runtime order. */
export function attributionRates(stats: Pick<Stats, "attributionRate" | "lastEventByRuntime">): { runtime: RuntimeId; text: string; known: boolean }[] {
  return RUNTIME_IDS
    .filter((id) => (stats.attributionRate[id] ?? null) !== null || stats.lastEventByRuntime[id] !== undefined)
    .map((id) => ({ runtime: id, text: formatRate(stats.attributionRate[id]), known: (stats.attributionRate[id] ?? null) !== null }));
}


const timeFmt = new Intl.DateTimeFormat("ko-KR", { timeZone: "Asia/Seoul", hour: "2-digit", minute: "2-digit", hour12: false });
const dateFmt = new Intl.DateTimeFormat("ko-KR", { timeZone: "Asia/Seoul", month: "short", day: "numeric" });
const dateTimeFmt = new Intl.DateTimeFormat("ko-KR", { timeZone: "Asia/Seoul", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false });

function isSameLocalDay(a: Date, b: Date): boolean {
  return kstDay(a.getTime()) === kstDay(b.getTime());
}

function formatDuration(ms: number): string {
  const minutes = Math.round(ms / 60e3);
  if (minutes < 1) return "1분 미만";
  if (minutes < 60) return `${minutes}분`;
  const hours = Math.floor(minutes / 60);
  const rest = minutes % 60;
  return rest ? `${hours}시간 ${rest}분` : `${hours}시간`;
}

function When({ row }: { row: SessionListRow }) {
  const started = new Date(row.startedAt);
  const dateLabel = isSameLocalDay(started, new Date()) ? "오늘" : dateFmt.format(started);
  return (
    <time className="when" dateTime={started.toISOString()} title={started.toLocaleString("ko-KR", { timeZone: "Asia/Seoul" })}>
      <span className="when__date">{dateLabel}</span>
      <span className="when__time">{timeFmt.format(started)}</span>
      {row.endedAt !== undefined && <span className="when__dur">{formatDuration(row.endedAt - row.startedAt)}</span>}
    </time>
  );
}

// 호스팅 빈 상태의 "켜기": 같은 페이지의 기기 업로드 동의 토글(기기 및 비공개 팩 관리)을 연다.
function openUploadConsent() {
  const management = document.getElementById("dashboard-management");
  if (management instanceof HTMLDetailsElement) {
    management.open = true;
    management.scrollIntoView({ block: "start" });
    management.querySelector("summary")?.focus();
  }
}

// 요청문: 빈 상태는 "업로드 꺼짐 · 켜기" 한 줄. 켜기는 기존 기기 업로드 동의 토글 위치를 연다.
// /sessions/ 독립 화면에서 출처가 하나도 없을 때도 같은 빈 상태를 쓴다(site app.tsx).
export function UploadOffEmpty({ settingsHref }: { settingsHref?: string }) {
  return (
    <section aria-live="polite" className="upload-off">
      <p className="upload-off__line">업로드 꺼짐 ·{" "}
        {settingsHref
          ? <a className="text-link" href={settingsHref}>켜기</a>
          : <button type="button" className="text-link" onClick={openUploadConsent}>켜기</button>}
      </p>
    </section>
  );
}

function WaitingEmpty({ stats }: { stats: Stats }) {
  if (api.mode === "cloud") return <UploadOffEmpty />;
  const { ingest } = stats;
  return (
    <section className="session-waiting" aria-live="polite">
      <EmptyState title="첫 이벤트를 기다리고 있습니다" action={<p>
        아직 이벤트를 보낸 실행 환경이 없습니다. 연결된 실행 환경에서 세션을 시작하거나
        {" "}<code className="cmd">skillar doctor</code>로 연결 상태를 확인하세요.
      </p>} />
      <dl className="checklist">
        {RUNTIME_IDS.filter((id) => id !== "unknown").map((id) => {
          const ts = stats.lastEventByRuntime[id];
          return (
            <>
              <dt key={`${id}-k`}>{RUNTIME_LABEL[id]}</dt>
              <dd key={`${id}-v`} className={ts !== undefined ? "is-ok" : undefined}>{ts !== undefined ? `마지막 이벤트 ${dateTimeFmt.format(ts)}` : "이벤트 없음"}</dd>
            </>
          );
        })}
        <dt>수집</dt>
        <dd className={ingest.rejected || ingest.dropped ? "is-bad" : undefined}>
          수락 {ingest.accepted}건, 거부 {ingest.rejected}건, 누락 {ingest.dropped}건
        </dd>
        {ingest.lastError && (
          <>
            <dt>마지막 오류</dt>
            <dd className="is-bad">
              {ingest.lastError.code === "unauthorized" ? "이벤트 수집 인증에 실패했습니다. 연결 상태를 확인하세요." : "이벤트를 수집하지 못했습니다. 연결 상태를 확인하세요."}
              {" · "}{dateTimeFmt.format(ingest.lastError.ts)}
              <details><summary>기술 세부 정보</summary><code>{ingest.lastError.code}</code></details>
            </dd>
          </>
        )}
      </dl>
    </section>
  );
}

function FilteredEmpty({ route, navigate }: { route: Route; navigate: ViewProps["navigate"] }) {
  return (
    <EmptyState title="조건에 맞는 세션이 없습니다"
      description="기간을 늘리거나 필터를 해제하면 더 많은 세션을 볼 수 있습니다."
      action={<button type="button" className="btn" onClick={() => navigate({ ...route, filter: {} })}>필터 해제</button>} />
  );
}

function NoSessionsEmpty() {
  // 이벤트는 올라왔지만 세션이 없는 경우(업로드는 켜져 있다): 기존 안내를 유지한다.
  return (
    <EmptyState title="아직 기록된 세션이 없습니다"
      description={api.mode === "cloud" ? "올린 기록에 이벤트는 있지만 세션은 없습니다. 출처 기기에서 최신 기록을 올리고 출처를 다시 불러오세요." : undefined}
      action={api.mode !== "cloud" ? <p>이벤트는 도착했지만 세션을 시작한 이벤트가 없습니다. 연결된 실행 환경에 요청문을 입력하거나 <code className="cmd">skillar doctor</code>를 실행하세요.</p> : undefined} />
  );
}

/** The report's session when the list does not have it. Without a start record only its id is known. */
type PickerRow = SessionListRow | Pick<SessionListRow, "id">;

/** The list leaves out sessions the report can still open: automated ones, ones outside the address's filter, ones with no start record. */
async function openedSession(sessionId: string): Promise<PickerRow | undefined> {
  const [rows, trace] = await Promise.allSettled([api.sessions({ automated: "include" }), api.trace(sessionId)]);
  const row = rows.status === "fulfilled" ? rows.value.find(item => item.id === sessionId) : undefined;
  return row ?? (trace.status === "fulfilled" && trace.value.length > 0 ? { id: sessionId } : undefined);
}

function withOpened(rows: SessionListRow[], opened: PickerRow | undefined): PickerRow[] {
  if (!opened || rows.some(row => row.id === opened.id)) return rows;
  if (!("startedAt" in opened)) return [opened, ...rows];
  return [...rows, opened].sort((a, b) => b.startedAt - a.startedAt);
}

const WORKSPACE_MISSING = "선택한 작업 공간을 찾을 수 없습니다";
const LIVE_REFRESH_DEBOUNCE_MS = 300;

export function SessionsView({ route, navigate, live, embedded = false, detail = false, records = false, onRows }: ViewProps & {
  /** The hosted records page: every column, and a row opens the report of the session. */
  readonly records?: boolean;
  readonly detail?: boolean; readonly onRows?: (rows: SessionListRow[]) => void;
}) {
  sessionsStyles();
  const Title = embedded || detail ? "h2" : "h1";
  const Results = embedded ? "div" : "main";
  const filterKey = serializeFilter(route.filter);
  const [matched, setMatched] = useState<SessionListRow[]>();
  const [facetRows, setFacetRows] = useState<SessionListRow[]>();
  const [facetsOpen, setFacetsOpen] = useState(false);
  const narrow = useNarrow();
  const [stats, setStats] = useState<Stats>();
  const [flowList, setFlowList] = useState<FlowListDto>();
  const [error, setError] = useState<string>();
  const [refresh, setRefresh] = useState(0);
  const [busy, setBusy] = useState(true);
  const [active, setActive] = useState(route.sessionId);
  useEffect(() => setActive(route.sessionId), [route.sessionId]);
  const flows = flowList?.flows;
  // 작업 공간 필터: 선택한 흐름/작업 공간의 세션 ID 목록으로 좁힌다(구 작업 공간 화면 병합분).
  const workspace = route.workspace ? flows?.find(item => item.id === route.workspace) : undefined;
  const workspaceMissing = route.workspace !== undefined && matched !== undefined && workspace === undefined;
  const rows = useMemo(() => {
    if (!route.workspace) return matched;
    const ids = new Set(workspace?.sessionIds);
    return matched?.filter(row => ids.has(row.id));
  }, [matched, route.workspace, workspace]);
  const ordered = useMemo(() => sortSessions(rows ?? [], route.sort), [rows, route.sort]);
  useEffect(() => { if (rows !== undefined && !detail) onRows?.(ordered); }, [ordered, detail, onRows]);

  const unlisted = detail && route.sessionId !== undefined && rows !== undefined && !rows.some(row => row.id === route.sessionId)
    ? route.sessionId : undefined;
  const [found, setFound] = useState<{ readonly sessionId: string; readonly row: PickerRow | undefined }>();
  useEffect(() => {
    if (unlisted === undefined) return;
    let cancelled = false;
    void openedSession(unlisted).then(row => { if (!cancelled) setFound({ sessionId: unlisted, row }); });
    return () => { cancelled = true; };
  }, [unlisted, matched]);
  const looking = unlisted !== undefined && found?.sessionId !== unlisted;
  const listed = rows && withOpened(rows, unlisted !== undefined && found?.sessionId === unlisted ? found.row : undefined);

  useEffect(() => {
    if (live.seq === 0) return;
    const timer = setTimeout(() => setRefresh((n) => n + 1), LIVE_REFRESH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [live.seq]);

  useEffect(() => {
    let cancelled = false;
    setBusy(true);
    const scope = { from: route.filter.from, to: route.filter.to, automated: route.filter.automated };
    Promise.all([api.sessions(detail ? route.filter : scope), api.stats(route.filter),
      // flows 는 선택 기능(클라우드 mock 등 미구현 허용): 호출 자체가 실패해도 목록은 그대로 둔다.
      Promise.resolve().then(() => api.flows({ automated: route.filter.automated })).catch(() => undefined)])
      .then(([nextRows, nextStats, nextFlows]) => {
        if (cancelled) return;
        setFlowList(nextFlows);
        setFacetRows(nextRows);
        setMatched(nextRows.filter(row => detail || matchesFilter(row, route.filter)
          && (!route.filter.skill || readSkills(row).some(uri => route.filter.skill?.includes(uri)))));
        setStats(nextStats);
        setError(undefined);
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setError(err instanceof ApiError && err.status === 403 ? "permission" : goneError(err) ?? (isTooLarge(err) ? "pressure" : "failed"));
          if (err instanceof ApiError && err.status === 403) { setMatched(undefined); setFacetRows(undefined); setStats(undefined); }
        }
      }).finally(() => { if (!cancelled) setBusy(false); });
    return () => { cancelled = true; };
  }, [filterKey, refresh]);

  const failureText = error === "permission" ? "이 기록을 볼 권한이 없습니다" : error === "pressure" ? reportPressureCopy : "세션을 불러오지 못했습니다";
  // A "records are gone" state carries its own words.
  const gone = error === retentionCopy.all || error === retentionCopy.removed ? error : null;
  const failure = gone !== null ? <EmptyState title={gone} /> : error && <Alert variant="destructive" announce action={error !== "pressure" &&
    <button type="button" className="btn" onClick={() => { setError(undefined); setRefresh(n => n + 1); }}>다시 시도</button>
  }>{failureText}</Alert>;
  // The session beside this list already says the retention period has passed.
  if (detail && gone !== null) return null;
  if (detail && error === "pressure") return <StatusMessage level="ERROR" announce message={failureText} />;
  if (detail && error) return <section className="session-picker" role="group" aria-label="세션 목록 다시 시도" tabIndex={0} aria-busy={busy}
    onKeyDown={event => {
      if (event.key !== "Enter") return;
      event.preventDefault(); setError(undefined); setRefresh(n => n + 1);
    }}>
    <StatusMessage level="ERROR" announce message={failureText} />
    <p>엔터 키로 목록을 다시 불러올 수 있습니다.</p>
    <button type="button" className="btn" tabIndex={-1} onClick={() => { setError(undefined); setRefresh(n => n + 1); }}>다시 시도</button>
  </section>;
  if (detail) return <section aria-busy={busy || looking}>
    {failure}
    {isPartial(facetRows) && <p className="pe-muted">{retentionCopy.partial}</p>}
    {(busy || looking) && <StatusMessage level="DEFAULT" announce message="세션 불러오는 중…" />}
    {listed && <div className="session-picker" role="listbox" aria-label="세션 목록" tabIndex={0}
      aria-activedescendant={listed.some(row => row.id === active) ? `session-option-${encodeURIComponent(active ?? "")}` : undefined}
      onKeyDown={event => {
        const index = listed.findIndex(row => row.id === active);
        let next: number;
        switch (event.key) {
          case "ArrowDown": next = Math.min(listed.length - 1, index + 1); break;
          case "ArrowUp": next = Math.max(0, index - 1); break;
          case "Home": next = 0; break;
          case "End": next = listed.length - 1; break;
          case "Enter": {
            const row = listed[index];
            if (row) navigate({ view: "trace", sessionId: row.id, source: route.source, filter: route.filter });
            event.preventDefault(); return;
          }
          default: return;
        }
        event.preventDefault();
        const row = listed[next];
        if (row) {
          setActive(row.id);
          document.getElementById(`session-option-${encodeURIComponent(row.id)}`)?.scrollIntoView({ block: "nearest" });
        }
      }}>
      {listed.map(row => <a key={row.id} id={`session-option-${encodeURIComponent(row.id)}`} role="option" tabIndex={-1}
        aria-selected={row.id === route.sessionId} className="session-picker__row" data-active={row.id === active}
        href={buildHash({ view: "trace", sessionId: row.id, source: route.source, filter: route.filter })}>
        <span>{row.id === route.sessionId ? "✓ " : ""}<code>{row.id}</code></span>
        {"startedAt" in row && <><When row={row} /><span className="rowlink">{row.firstPrompt ?? "(요청문 기록 없음)"}</span></>}
      </a>)}
      {listed.length === 0 && !looking && <p>{workspaceMissing ? `${WORKSPACE_MISSING}. 세션 목록에서 작업 공간 필터를 해제하세요.` : "조건에 맞는 세션이 없습니다. 세션 목록에서 필터를 조정하세요."}</p>}
    </div>}
  </section>;

  let body;
  if (rows === undefined) {
    body = null;
  } else if (workspaceMissing) {
    body = <EmptyState title={WORKSPACE_MISSING}
      description="작업 공간 기록을 확인할 수 없어 세션을 고를 수 없습니다. 작업 공간 필터를 해제하면 다른 세션을 볼 수 있습니다."
      action={<button type="button" className="btn" onClick={() => navigate({ ...route, workspace: undefined })}>작업 공간 필터 해제</button>} />;
  } else if (rows.length === 0 && stats && stats.lastEventTs === undefined) {
    body = <WaitingEmpty stats={stats} />;
  } else if (rows.length === 0 && !isEmptyFilter(route.filter)) {
    body = <FilteredEmpty route={route} navigate={navigate} />;
  } else if (rows.length === 0) {
    body = <NoSessionsEmpty />;
  } else {
    body = <SessionTable rows={ordered} route={route} navigate={navigate} records={records} />;
  }

  return (
    <section className="sessions-console pe-console" data-pe-screen="sessions-table" data-peek={Boolean(route.peek)} aria-busy={busy}>
      <div className="page-title">
        <Title>세션</Title>
      </div>
      <SessionToolbar route={route} navigate={navigate} count={gone !== null ? null : rows?.length} facetsOpen={facetsOpen} sheet={narrow}
        toggleFacets={() => setFacetsOpen(value => !value)} />
      {failure}
      {(isPartial(facetRows) || isPartial(flowList)) && <PartialNotice />}
      {busy && <StatusMessage level="DEFAULT" announce message="세션 불러오는 중…" />}
      <div className="sessions-body" data-facets-open={facetsOpen}>
        {facetRows && !(narrow && facetsOpen) && <SessionFacets rows={facetRows} route={route} navigate={navigate} flows={flows} />}
        <Results className="session-results" aria-label="세션 기록" tabIndex={-1}>
          {body}
        </Results>
      </div>
      {narrow && facetsOpen && facetRows && <SessionFilterSheet rows={facetRows} route={route} navigate={navigate} flows={flows} close={() => setFacetsOpen(false)} />}
    </section>
  );
}
