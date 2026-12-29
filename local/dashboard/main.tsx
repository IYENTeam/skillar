import {} from "react";
import { render } from "./react-mount";
import { Theme } from "@astryxdesign/core/theme";
import { skillarTheme } from "./design/skillar-theme/dist/skillar.js";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { Filter } from "../src/types.js";
import { api, fixtureVariant, isPartial, type LiveState, type SessionListRow } from "./api";
import {
  DOW_LABEL, FILTER_KEYS, RUNTIME_LABEL, STATE_LABEL, buildHash, parseHash, skillName, withoutFilterKey,
  type FilterKey, type LiveInfo, type Route, type View, type ViewProps,
} from "./state";
import { SessionsView } from "./views/sessions";
import { retentionCopy } from "../../shared/report-retention";
import { HostedSessionsView, hostedSourceLabel, useHostedConfigured } from "./views/hosted-sessions";
import { TraceView } from "./views/trace";
import { DashboardView } from "./views/dashboard";
import { LocalShell } from "./components/local-shell";
import { SessionPeek } from "./views/session-peek";
import { SkillNames, useSkillNames } from "./components/skill-names";

function useRoute(): [Route, (next: Route) => void] {
  const [route, setRoute] = useState<Route>(() => parseHash(location.hash));
  useEffect(() => {
    const onChange = () => setRoute(parseHash(location.hash));
    addEventListener("hashchange", onChange);
    return () => removeEventListener("hashchange", onChange);
  }, []);
  const navigate = useCallback((next: Route) => {
    location.hash = buildHash(next);
  }, []);
  return [route, navigate];
}

function useLive(): LiveInfo & { invalidated?: boolean } {
  const [live, setLive] = useState<LiveInfo & { invalidated?: boolean }>({ state: "connecting", seq: 0 });
  useEffect(() => api.events({
    onState: (state: LiveState) => setLive((prev) => (prev.state === state ? prev : { ...prev, state })),
    onSession: (row: SessionListRow) => setLive((prev) => ({ ...prev, seq: prev.seq + 1, last: row })),
    onRefresh: () => setLive((prev) => ({ state: prev.state, seq: prev.seq + 1 })),
    onInvalidate: () => setLive({ state: "offline", seq: 0, invalidated: true }),
  }), []);
  return live;
}

const LIVE_TEXT: Record<LiveState, string> = { connecting: "연결 중", live: "연결됨", paused: "일시 중지", offline: "연결 끊김", fixtures: "예시 기록" };

const dateTime = new Intl.DateTimeFormat("ko-KR", { timeZone: "Asia/Seoul", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", hour12: false });

type Chip = { key: FilterKey; label: string; value: string };

function chipsFor(filter: Filter): Chip[] {
  const chips: Chip[] = [];
  for (const key of FILTER_KEYS) {
    const value = filter[key];
    if (value === undefined) continue;
    switch (key) {
      case "from": chips.push({ key, label: "시작", value: dateTime.format(value as number) }); break;
      case "to": chips.push({ key, label: "종료", value: dateTime.format(value as number) }); break;
      case "runtime": chips.push({ key, label: "실행 환경", value: filter.runtime!.map((r) => RUNTIME_LABEL[r]).join(", ") }); break;
      case "skill": chips.push({ key, label: "스킬", value: filter.skill!.map(skillName).join(", ") }); break;
      case "searchStatus": chips.push({ key, label: "검색 상태", value: filter.searchStatus!.map(s => STATE_LABEL[s]).join(", ") }); break;
      case "loadStatus": chips.push({ key, label: "읽기 상태", value: filter.loadStatus!.map(s => STATE_LABEL[s]).join(", ") }); break;
      case "searchResult": chips.push({ key, label: "검색 결과", value: filter.searchResult!.map(result => result === "candidates_found" ? "후보 있음" : "후보 없음").join(", ") }); break;
      case "dow": chips.push({ key, label: "요일", value: DOW_LABEL[value as number] ?? String(value) }); break;
      case "hour": {
        const span = filter.hourSpan ?? 1;
        chips.push({ key, label: "시간", value: `${String(value).padStart(2, "0")}:00-${String(((value as number) + span) % 24).padStart(2, "0")}:00` });
        break;
      }
      case "hourSpan": break;
      case "q": chips.push({ key, label: "검색", value: String(value) }); break;
      case "automated": chips.push({ key, label: "자동 실행", value: value === "only" ? "만 보기" : "포함" }); break;
    }
  }
  return chips;
}

function FilterChips({ route, navigate }: { route: Route; navigate: (next: Route) => void }) {
  const chips = chipsFor(route.filter);
  if (!chips.length) return null;
  return (
    <div className="filters" aria-label="적용된 필터">
      {chips.map((chip) => (
        <span className="chip" key={chip.key}>
          <span className="chip__k">{chip.label}</span>
          <span className="chip__v" title={chip.value}>{chip.value}</span>
          <button type="button" className="chip__x" aria-label={`${chip.label} 필터 해제`} onClick={() => navigate({ ...route, filter: withoutFilterKey(route.filter, chip.key) })}>
            {"\u00d7"}
          </button>
        </span>
      ))}
      {chips.length > 1 && (
        <button type="button" className="btn" onClick={() => navigate({ ...route, filter: {} })}>전체 해제</button>
      )}
    </div>
  );
}

export const AUTOMATED_EXPLAINER =
  "직접 시작하지 않은 세션입니다. Codex 대화 제목, herdr 패널 요약, 예약 작업, 메모리 검토·정리 작업, 요청문이나 스킬 활동이 없는 세션을 포함합니다. 표시를 켜기 전에는 모든 화면에서 숨깁니다.";

export function AutomatedToggle({ route, navigate, live }: { route: Route; navigate: (next: Route) => void; live: LiveInfo }) {
  const [hidden, setHidden] = useState(0);
  const [partial, setPartial] = useState(false);
  const { automated: _shown, ...base } = route.filter;
  const baseKey = buildHash({ view: "sessions", filter: base });
  useEffect(() => {
    let cancelled = false;
    api.stats(base).then((stats) => { if (!cancelled) { setHidden(stats.automatedSessions ?? 0); setPartial(isPartial(stats)); } }, () => { if (!cancelled) setHidden(0); });
    return () => { cancelled = true; };
  }, [baseKey, live.seq]);
  if (route.filter.automated !== undefined || hidden === 0) return null;
  return <>
    <button type="button" className="btn" data-automated-toggle title={AUTOMATED_EXPLAINER}
      onClick={() => navigate({ ...route, filter: { ...route.filter, automated: "include" } })}>
      {`자동 실행 세션 ${hidden}개 숨김 \u00b7 표시`}
    </button>
    {partial && <span className="pe-muted">{retentionCopy.partial}</span>}
  </>;
}

const VIEW_LABEL: Record<View, string> = {
  dashboard: "스킬", sessions: "세션", trace: "세션", "not-found": "페이지를 찾을 수 없습니다",
};

/** The report of one device: its skill table, and its sessions with first prompts, text search and the filters the session index does not have. */
function HostedRecords(props: ViewProps) {
  const [rows, setRows] = useState<SessionListRow[]>([]);
  return <SkillNames.Provider value={useSkillNames()}><DashboardView {...props} />
    <div className="kit hs-records pe-sessions-region"><SessionsView {...props} records onRows={setRows} />
      {props.route.peek && <SessionPeek {...props} rows={rows} />}</div></SkillNames.Provider>;
}

const TABS: { view: View; label: string }[] = [
  { view: "sessions", label: VIEW_LABEL.sessions },
  { view: "dashboard", label: VIEW_LABEL.dashboard },
];

/** The tab a detail route belongs to, so opening a trace keeps its list tab marked current. */
export const TAB_OF: Record<View, View> = {
  dashboard: "dashboard", sessions: "sessions", trace: "sessions", "not-found": "not-found",
};

export type AppOptions = { embedded?: boolean };
export function App({ embedded = false }: AppOptions = {}) {
  const [route, navigate] = useRoute();
  const live = useLive();
  const [sessionRows, setSessionRows] = useState<SessionListRow[]>([]);
  const contentRef = useRef<HTMLElement | null>(null);
  const firstRoute = useRef(true);
  const activeTab: View = TAB_OF[route.view];
  const props = { route, navigate, live, embedded };
  // cloud 모드의 세션 목록은 D1 평문 색인(sessionIndex)으로 그린다. 상세(trace)는 기존 리포트 경로 그대로다.
  const hostedConfigured = useHostedConfigured();
  const hostedList = route.view === "sessions" && api.mode === "cloud" && embedded === true && hostedConfigured;
  // The hosted report has its own back link; the local shell's tabs and session picker stay on the desktop.
  const hostedReport = route.view === "trace" && api.mode === "cloud" && embedded === true && hostedConfigured;
  const hostedRecords = route.view === "dashboard" && api.mode === "cloud" && embedded === true && hostedConfigured;
  const Header = embedded ? "div" : "header";
  const Content = embedded || route.view === "sessions" || route.view === "trace" ? "div" : "main";
  useLayoutEffect(() => {
    if (!embedded) return;
    if (firstRoute.current) { firstRoute.current = false; return; }
    const content = contentRef.current;
    if (content === null) return;
    const header = content.previousElementSibling;
    if (header === null) return;
    if (header.querySelector('[role="tablist"]')?.contains(document.activeElement)) return;
    content.style.scrollMarginTop = `${header.getBoundingClientRect().height}px`;
    content.scrollIntoView({ block: "start" });
    content.focus({ preventScroll: true });
  }, [embedded, route.view, route.sessionId]);
  useLayoutEffect(() => {
    const content = contentRef.current;
    if (!embedded || content === null) return;
    const root = content.parentElement, toolbar = content.previousElementSibling;
    if (root === null || toolbar === null) return;
    const spacing = getComputedStyle(root);
    const inset = parseFloat(spacing.getPropertyValue("--s-6")), gap = parseFloat(spacing.getPropertyValue("--s-2"));
    let active: HTMLElement | null = null;
    const position = () => {
      const tip = active;
      if (tip === null) return;
      if (!tip.isConnected || !tip.matches(":hover, :focus-visible")) {
        tip.removeAttribute("data-tip-active");
        active = null;
        return;
      }
      const rect = tip.getBoundingClientRect(), clip = (tip.closest(".hm") ?? root).getBoundingClientRect();
      const outside = rect.right <= Math.max(0, clip.left) || rect.left >= Math.min(innerWidth, clip.right)
        || rect.bottom <= Math.max(0, clip.top) || rect.top >= Math.min(innerHeight, clip.bottom);
      tip.toggleAttribute("data-tip-offscreen", outside);
      if (outside) return;
      const style = getComputedStyle(tip, "::after"), width = parseFloat(style.width), height = parseFloat(style.height);
      const above = rect.top - gap - height;
      tip.style.setProperty("--tip-left", `${Math.max(inset, Math.min(rect.left, innerWidth - inset - width))}px`);
      tip.style.setProperty("--tip-top", `${Math.max(inset, Math.min(above >= inset ? above : rect.bottom + gap, innerHeight - inset - height))}px`);
    };
    const show = (event: Event) => {
      const tip = event.target instanceof Element ? event.target.closest("[data-tip]") : null;
      if (!(tip instanceof HTMLElement) || !root.contains(tip)) return;
      if (active !== tip) active?.removeAttribute("data-tip-active");
      active = tip;
      active.setAttribute("data-tip-active", "");
      position();
    };
    const leave = (event: PointerEvent) => {
      const next = event.relatedTarget instanceof Element ? event.relatedTarget.closest("[data-tip]") : null;
      const tip = next ?? root.querySelector("[data-tip]:focus-visible");
      if (!(tip instanceof HTMLElement) || !root.contains(tip)) {
        active?.removeAttribute("data-tip-active");
        active = null;
        return;
      }
      if (active !== tip) active?.removeAttribute("data-tip-active");
      active = tip;
      active.setAttribute("data-tip-active", "");
      position();
    };
    const measure = () => {
      root.style.setProperty("--embedded-toolbar-height", `${toolbar.getBoundingClientRect().height}px`);
      position();
    };
    const observer = new ResizeObserver(measure);
    const layoutRoot = root.parentElement ?? root;
    observer.observe(toolbar); observer.observe(layoutRoot); measure();
    const mutations = new MutationObserver(position);
    mutations.observe(layoutRoot, { childList: true, characterData: true, subtree: true });
    root.addEventListener("pointerover", show); root.addEventListener("focusin", show); root.addEventListener("pointerout", leave);
    addEventListener("scroll", position, true); addEventListener("resize", position);
    return () => {
      observer.disconnect();
      mutations.disconnect();
      root.removeEventListener("pointerover", show); root.removeEventListener("focusin", show); root.removeEventListener("pointerout", leave);
      removeEventListener("scroll", position, true); removeEventListener("resize", position);
    };
  }, [embedded]);
  if (live.invalidated) return <p role="status">클라우드 활동 기록을 볼 수 없습니다. 다시 로그인하거나 출처를 선택해 주세요.</p>;
  return (
    <LocalShell {...props} automation={<AutomatedToggle route={route} navigate={navigate} live={live} />}>
      {embedded && !hostedList && !hostedReport && <Header className="top local-top">
        <div className="wrap top__row">
          <nav className="tabs local-tabs" role="tablist" aria-label="화면 선택" onKeyDown={(event) => {
            const tabs = Array.from(event.currentTarget.querySelectorAll<HTMLAnchorElement>('[role="tab"]'));
            const index = tabs.findIndex(tab => tab === event.target);
            let next: number;
            switch (event.key) {
              case "ArrowRight": next = (index + 1) % tabs.length; break;
              case "ArrowLeft": next = (index + tabs.length - 1) % tabs.length; break;
              case "Home": next = 0; break;
              case "End": next = tabs.length - 1; break;
              default: return;
            }
            event.preventDefault();
            event.stopPropagation();
            for (const [tabIndex, tab] of tabs.entries()) tab.tabIndex = tabIndex === next ? 0 : -1;
            tabs[next]?.focus();
            tabs[next]?.click();
          }}>
            {TABS.map((tab) => (
              <a key={tab.view} id={`skillar-local-tab-${tab.view}`} role="tab" aria-controls="skillar-local-panel"
                aria-selected={activeTab === tab.view} tabIndex={activeTab === tab.view || activeTab === "not-found" ? 0 : -1}
                className="tab" href={buildHash({ view: tab.view, filter: route.filter, src: route.src })} aria-current={activeTab === tab.view ? "page" : undefined}>
                {tab.label}
              </a>
            ))}
          </nav>
          <div className="top__status">
            <span className={`live live--${live.state}`} role="status" aria-live="polite">
              <span className="live__dot" aria-hidden="true" />
              {LIVE_TEXT[live.state]}
            </span>
            <FilterChips route={route} navigate={navigate} />
            <AutomatedToggle route={route} navigate={navigate} live={live} />
          </div>
        </div>
        <div className="wrap"><p className="local-location" aria-label="현재 위치">
          <span>출처: {embedded ? (hostedList ? "출처 전체" : hostedSourceLabel(route.src) ?? "선택한 출처") : api.mode === "fixtures" ? "예시 기록" : "이 기기"}</span>
          {" · "}{VIEW_LABEL[activeTab]}{route.view === "trace" && <> › <code>{route.sessionId}</code></>}
        </p></div>
      </Header>}
      <Content className={embedded ? "page wrap" : "pe-content"}
        id={embedded ? "skillar-local-panel" : undefined}
        ref={(node: HTMLElement | null) => { contentRef.current = node; }}
        tabIndex={embedded ? -1 : undefined} role={embedded ? "tabpanel" : undefined}
        aria-label={embedded ? `${VIEW_LABEL[activeTab]} 기록` : undefined}>
        <div id={embedded ? undefined : "skillar-local-panel"}>
        {(route.view === "sessions" || route.view === "trace") && (
          <div className={hostedReport ? "kit hs-report" : route.view === "trace" ? embedded ? "sessions-detail" : "pe-trace-page"
            : api.mode === "cloud" && !hostedList ? "pe-sessions-region pe-cloud" : "pe-sessions-region"}>
            {hostedList && <HostedSessionsView {...props} />}
            {!hostedList && !hostedReport && (embedded || route.view === "sessions") && <div className={route.view === "trace" ? "sessions-detail__list" : undefined}>
              <SessionsView {...props} detail={route.view === "trace"} onRows={setSessionRows} />
            </div>}
            {!hostedList && route.view === "sessions" && route.peek && <SessionPeek {...props} rows={sessionRows} />}
            {hostedReport && <a className="k-text hs-back" href={buildHash({ ...route, view: "sessions", sessionId: undefined, event: undefined })}>← 세션으로 돌아가기</a>}
            {route.view === "trace" && <TraceView {...props} key={route.sessionId} />}
            {hostedReport && <p className="hs-endlink"><a className="k-ctl" href={buildHash({ view: "dashboard", filter: route.filter, src: route.source })}>스킬 읽기 표와 요청문 목록 보기</a></p>}
          </div>
        )}
        {route.view === "dashboard" && !hostedRecords && <DashboardView {...props} />}
        {/* On the web the approved session screens have no first prompts, text search or request filters, so they stay here with the skill table. */}
        {hostedRecords && <HostedRecords {...props} />}
        {route.view === "not-found" && <section className="empty">
          {embedded ? <h2>페이지를 찾을 수 없습니다</h2> : <h1>페이지를 찾을 수 없습니다</h1>}
          <p>주소가 올바르지 않거나 더 이상 사용할 수 없는 화면입니다. 세션 목록에서 다시 시작하세요.</p>
          <a className="btn" href={buildHash({ view: "sessions", filter: route.filter })}>세션으로 돌아가기</a>
        </section>}
        </div>
      </Content>
    </LocalShell>
  );
}

export function mount(element: Element, options: AppOptions = {}): () => void {
  render(<Theme theme={skillarTheme} mode="system"><App {...options} /></Theme>, element);
  return () => render(null, element);
}
const el = typeof document === "undefined" ? null : document.getElementById("app");
// cloud 모드는 호스트(호스팅 /sessions/)가 마운트한다. 단, 개발 fixture 변형(?fixtures=cloud 등)은
// 호스트 없이 단독 렌더하므로 예외로 마운트한다(로컬 시각 검증 전용, 프로덕션 영향 없음).
if (el && (api.mode !== "cloud" || fixtureVariant() !== undefined))
  mount(el, { embedded: api.mode === "cloud" });
