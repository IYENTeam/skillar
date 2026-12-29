import {createRef, Fragment, type RefObject} from "react";
import { useRef } from "react";
import type { SessionSkillReportDto, TraceStep } from "../../../src/types.js";
import { EVENT_ICON, Icon } from "../../components/icons";
import { useNarrow } from "../../components/use-narrow";
import { type ViewProps } from "../../state";
import { STATE_LABEL } from "../../state";
import { StepBody } from "./bodies";
import { EventInspector } from "./event-inspector";
import { KIND_LABEL, formatOffset, sessionBounds } from "./model";
import { planTimeline, type KeyedStep, type TimelineItem } from "./plan";
import { SpanGroup } from "./timeline";
import { useEventRoving } from "./roving";
import { useSkillLabel } from "../../components/skill-names";

const CLOCK = new Intl.DateTimeFormat("ko-KR", { timeZone: "Asia/Seoul", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });

type EventProps = Pick<ViewProps, "route" | "navigate"> & {
  readonly item: TimelineItem; readonly selected: boolean; readonly narrow: boolean;
  readonly bounds: ReturnType<typeof sessionBounds>;
  readonly argumentIds?: ReadonlySet<string>;
  readonly trigger: RefObject<HTMLButtonElement | null>;
  readonly index?: number; readonly count?: number;
  readonly active?: boolean; readonly onFocus?: () => void;
  /** The hosted report shows the time of day first and keeps the elapsed time beside it. */
  readonly clock?: boolean;
};

function EventRow({ item, selected, bounds, trigger, route, navigate, index, count, active, onFocus, clock }: EventProps) {
  const label = useSkillLabel();
  const step = item.kind === "step" ? item.step : undefined;
  const kind = step?.kind ?? "skill_span", title = step ? KIND_LABEL[step.kind] : "스킬 구간";
  const ts = item.kind === "step" ? item.step.ts : item.span.startedAt;
  const summary = item.kind === "step" ? item.step.summary : item.span.name;
  // 2차 declutter: 아래 "검색 및 읽기 요청" 표를 지운 대신 행에 상태와 스킬 경로(툴팁)를 둔다.
  const status = step && typeof step.detail.currentStatus === "string" && step.detail.currentStatus in STATE_LABEL
    ? step.detail.currentStatus as keyof typeof STATE_LABEL : undefined;
  const skillUri = step && typeof step.detail.uri === "string" ? step.detail.uri
    : step && typeof step.detail.skillUri === "string" ? step.detail.skillUri : undefined;
  return <li className="trace-event" role="none" data-kind={kind} data-event-id={item.key}>
    <button ref={trigger} className="trace-event-row" data-event-kind={kind}
      role="treeitem" aria-selected={selected} aria-level={1}
      aria-posinset={index} aria-setsize={count}
      tabIndex={active ? 0 : -1} onFocus={onFocus}
      onClick={() => navigate({ ...route, event: item.key })}>
      <Icon name={step ? EVENT_ICON[step.kind] : "book"} /><span className="trace-event-row__kind">{title}</span>
      <code className="trace-event-row__summary" title={summary}>{summary}</code>
      {skillUri && <span className="trace-event-row__skill pe-muted" title={`${label(skillUri)}\n${skillUri}`}>{label(skillUri)}</span>}
      {status && <span className={`badge badge--${status}`}>{STATE_LABEL[status]}</span>}
      <time className="pe-muted" dateTime={new Date(ts).toISOString()}>{clock && <span className="trace-event-row__clock">{CLOCK.format(ts)} </span>}{bounds.startedAt === undefined ? "미측정" : formatOffset(ts - bounds.startedAt)}</time>
    </button>
  </li>;
}

function EventBody({ item, selected, narrow, bounds, argumentIds, trigger, route, navigate, clock }: EventProps) {
  const kind = item.kind === "step" ? item.step.kind : "skill_span";
  const title = item.kind === "step" ? KIND_LABEL[item.step.kind] : "스킬 구간";
  return <EventInspector id={item.key} kind={kind} title={title} value={item.kind === "step" ? item.step : item.span}
      selected={selected} narrow={narrow} trigger={trigger} route={route} navigate={navigate}>
      {clock && <dl className="k-kv"><dt>시각</dt><dd>{CLOCK.format(item.kind === "step" ? item.step.ts : item.span.startedAt)}</dd></dl>}
      {item.kind === "step" ? <StepBody step={item.step} bounds={bounds} /> : <ol className="tl"><SpanGroup item={item} bounds={bounds} argumentIds={argumentIds} /></ol>}
    </EventInspector>;
}

function reportOnlyArguments(source: readonly KeyedStep[], spans: readonly Extract<TimelineItem, { kind: "span" }>[]) {
  const recorded = new Map<string, TraceStep>(), legacy = new Map<number, TraceStep[]>();
  for (const { step } of source) {
    if (step.kind !== "tool_call") continue;
    if (typeof step.detail.eventId === "string") recorded.set(step.detail.eventId, step);
    else {
      const queue = legacy.get(step.ts) ?? [];
      queue.push(step); legacy.set(step.ts, queue);
    }
  }
  return new Map(spans.map(item => [item.key, new Set(item.span.events.filter(event => {
    if (event.kind !== "tool_call") return false;
    const raw = recorded.get(event.id) ?? legacy.get(event.ts)?.shift();
    // The original event owns a captured argument disclosure. A report supplies
    // one only when that capture is absent, never a second copy of the same text.
    return raw === undefined || typeof raw.detail.args !== "string";
  }).map(event => event.id))]));
}

export function EventConsole({ source, report, bounds, route, navigate, embedded = false, prefix = "event", clock = false }: Pick<ViewProps, "route" | "navigate" | "embedded"> & {
  readonly source: readonly KeyedStep[]; readonly report?: SessionSkillReportDto; readonly bounds: ReturnType<typeof sessionBounds>; readonly prefix?: string; readonly clock?: boolean;
}) {
  const narrow = useNarrow();
  const triggers = useRef(new Map<string, RefObject<HTMLButtonElement | null>>());
  const triggerFor = (key: string) => {
    let ref = triggers.current.get(key);
    if (!ref) { ref = createRef<HTMLButtonElement>(); triggers.current.set(key, ref); }
    return ref;
  };
  // Keep every source body in its original keyed parent. Report spans are additional
  // measured observations, not replacement identities for their member events.
  const spans = planTimeline(source, report).filter(item => item.kind === "span");
  const argumentsBySpan = reportOnlyArguments(source, spans);
  const items: TimelineItem[] = [...source, ...spans].sort((a, b) =>
    (a.kind === "step" ? a.step.ts : a.span.startedAt) - (b.kind === "step" ? b.step.ts : b.span.startedAt));
  const selected = route.event === undefined
    ? source.find(item => item.step.kind === "prompt")?.key ?? items[0]?.key
    : items.find(item => item.key === route.event)?.key;
  // "읽은 뒤" 구분선: 마지막 스킬 읽기(load) 직후의 모든 활동을 시각적으로 구분한다.
  const lastLoadKey = [...items].reverse().find(item => item.kind === "step" && item.step.kind === "load")?.key;
  const roving = useEventRoving(items.map(item => item.key), selected);
  const Heading = embedded ? "h3" : "h2";
  const TreeRoot = embedded ? "div" : "main";
  return <section className="event-console" data-component="linked-event-console">
    {route.event !== undefined && selected === undefined && <p role="status">선택한 이벤트를 찾을 수 없습니다. 목록에서 다시 선택하세요.</p>}
    <div className="event-console__split">
      <TreeRoot className="event-console__tree" aria-label="세션 이벤트" tabIndex={-1} data-component="event-tree">
       <div id={`${prefix}-tree-panel`}>
        <div className="event-console__heading"><Heading>이벤트 순서</Heading><span className="pe-muted">{source.length}개{spans.length ? ` · 구간 ${spans.length}개` : ""}</span></div>
        <ol aria-label="세션 이벤트 순서" role="tree"
          onKeyDown={roving.onKeyDown}>{items.map((item, index) => <Fragment key={item.key}><EventRow item={item} selected={selected === item.key}
          index={index + 1} count={items.length} clock={clock} active={roving.active === item.key} onFocus={() => roving.onFocus(item.key)}
          narrow={narrow} bounds={bounds} trigger={triggerFor(item.key)} route={route} navigate={navigate} />
          {item.key === lastLoadKey && <li className="trace-after-read" role="separator" aria-label="읽은 뒤"><span className="trace-after-read__label">읽은 뒤</span></li>}
          </Fragment>)}</ol>
        {!items.length && <p>이 세션에 수집된 이벤트가 없습니다.</p>}
       </div>
      </TreeRoot>
      <aside className="event-console__inspector" aria-label="선택한 이벤트 상세">
        {items.map(item => <EventBody key={item.key} item={item} selected={selected === item.key} narrow={narrow} clock={clock}
          bounds={bounds} argumentIds={argumentsBySpan.get(item.key)} trigger={triggerFor(item.key)} route={route} navigate={navigate} />)}
      </aside>
    </div>
  </section>;
}
