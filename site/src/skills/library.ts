import {createElement as h} from "react";
import type {ReactNode as ComponentChildren} from "react";
import { useEffect, useRef, useState } from "react";
import type { PrivateSkillId, PrivateSkillSummary } from "../../../shared/dist/private-skills.js";
import { BarChart, FacetPanel } from "../ui/index.ts";
import { agentOf, type Agent } from "../agents.ts";
import { AgentLink, AgentTile } from "../kit/agent-tile.ts";
import { KitIcon, StateBox } from "../kit/parts.ts";
import { useWires, Wires } from "../kit/wires.ts";
import { formatWhen } from "../dashboard/status.ts";
import { SearchBox } from "./search.ts";
import { readSkillsView, skillsViewUrl } from "./view-state.ts";
import type { SkillsView, SkillSort } from "./view-state.ts";
import { formatRelative, kstDay } from "../time.ts";
import {
  CHANGED_BUCKET_IDS, CHANGED_BUCKET_LABEL, changedBucket, knownCount, READ_STATE_IDS, READ_STATE_LABEL, readStateOf,
} from "./activity-filters-core.ts";
import type { SkillActivity } from "./activity-filters-core.ts";
import { absenceUnknown, EXPIRED_EMPTY_NOTICE, OMITTED_NOTICE, SKILLS_PENDING_NOTICE } from "./activity-filters.ts";
import type { LibraryActivity } from "./activity-filters.ts";

export type LibraryProps = {
  readonly tabs?: ComponentChildren;
  /** Opens the form for a new skill from the empty library. */
  readonly onAdd?: () => void;
  readonly skills: readonly PrivateSkillSummary[];
  readonly status: "loading" | "ready" | "failed";
  readonly message: string;
  readonly notice: string;
  readonly selectedId: PrivateSkillId | null;
  readonly signal: AbortSignal;
  readonly onReload: () => void;
  readonly onOpen: (skillId: PrivateSkillId, target?: HTMLElement) => void;
  readonly onUnauthorized: () => void;
  readonly view?: SkillsView;
  readonly onViewChange?: (view: SkillsView) => void;
  readonly detail?: ComponentChildren;
  /** 스킬별 읽힘/에이전트 활동. 없으면 활동 필터는 비활성 한 줄 안내로 둔다. */
  readonly activity?: LibraryActivity;
};

export function when(ms: number) {
  return h("time", { dateTime: new Date(ms).toISOString() }, formatWhen(ms));
}

export function sortSkills(skills: readonly PrivateSkillSummary[], sort: SkillSort, descending = sort === "updated") {
  return [...skills].sort((a, b) => {
    const order = sort === "updated" ? a.updatedAt - b.updatedAt : sort === "revision" ? a.head.revision - b.head.revision
      : sort === "digest" ? a.head.digest.localeCompare(b.head.digest) : a.name.localeCompare(b.name, "ko");
    return (descending ? -order : order) || a.name.localeCompare(b.name, "ko");
  });
}

export const skillDay = (skill: PrivateSkillSummary): string => kstDay(skill.updatedAt);
export function visibleSkills(
  skills: readonly PrivateSkillSummary[], view: SkillsView,
  activity?: ReadonlyMap<string, SkillActivity>, now = Date.now(), incomplete = false,
) {
  const inReadState = (skill: PrivateSkillSummary) => {
    const state = readStateOf(activity?.get(skill.skillId), incomplete);
    return state !== null && view.readStates.includes(state);
  };
  return sortSkills(skills.filter(skill =>
    `${skill.name} ${skill.description}`.toLocaleLowerCase("ko").includes(view.q.toLocaleLowerCase("ko")) &&
    (view.readStates.length === 0 || inReadState(skill)) &&
    (view.agents.length === 0 ||
      [...(activity?.get(skill.skillId)?.agents.keys() ?? [])].some(agent => view.agents.includes(agent))) &&
    (view.days.length === 0 || view.days.includes(changedBucket(skill.updatedAt, now)))), view.sort, view.descending);
}

export function updatedHistogram(skills: readonly PrivateSkillSummary[], catalog: readonly PrivateSkillSummary[] = skills) {
  if (catalog.length === 0) return { labels: [], series: [] };
  const end = Math.max(...catalog.map(skill => Date.parse(skillDay(skill))));
  const start = end - 6 * 86400000;
  const days = Array.from({ length: Math.round((end - start) / 86400000) + 1 },
    (_, index) => new Date(start + index * 86400000).toISOString().slice(0, 10));
  return { labels: days.map(day => `${Number(day.slice(5, 7))}/${Number(day.slice(8, 10))}\nKST`),
    series: [{ label: "스킬 수 · 최근 7개 KST 날짜", values: days.map(day => skills.filter(skill => skillDay(skill) === day).length) }] };
}

const PAGE_SIZE = 12;

export function LibraryPanel(props: LibraryProps) {
  const { skills, status, message, notice, selectedId, onReload, onOpen } = props;
  const [localView, setView] = useState(() => readSkillsView("https://skillar.sh/skills/"));
  const view = props.view ?? localView;
  const [pageIndex, setPageIndex] = useState(0);
  const [searching, setSearching] = useState(false);
  const [filterOpen, setFilterOpen] = useState(false);
  const filterButton = useRef<HTMLButtonElement>(null);
  const filterClose = useRef<HTMLButtonElement>(null);
  const closeFilter = () => { setFilterOpen(false); filterButton.current?.focus(); };
  useEffect(() => { if (filterOpen) filterClose.current?.focus(); }, [filterOpen]);
  const stage = useRef<HTMLDivElement>(null);
  const [pointed, setPointed] = useState<string | null>(null);
  const update = (next: SkillsView) => { setPageIndex(0); setView(next); props.onViewChange?.(next); };
  const activity = props.activity;
  const activityMap = activity?.kind === "ready" ? activity.bySkill : undefined;
  const incomplete = absenceUnknown(activity);
  const now = Date.now();
  const visible = visibleSkills(skills, view, activityMap, now, incomplete);
  const agentCounts = new Map<string, number>();
  if (activityMap !== undefined) {
    for (const skill of skills) {
      for (const agent of activityMap.get(skill.skillId)?.agents.keys() ?? []) {
        agentCounts.set(agent, (agentCounts.get(agent) ?? 0) + 1);
      }
    }
  }
  // 비활성 안내는 상태/사유별로 다르다: 불러오는 중 ≠ 0건(기록이 쌓이면) ≠ 응답 형식 불일치 ≠ 조회 불가.
  const activityNote = activity?.kind === "loading"
    ? "읽기 기록을 불러오는 중이에요."
    : activity?.kind === "unavailable" && activity.reason === "incompatible"
    ? "활동 기록 응답 형식이 맞지 않아 지금은 사용할 수 없어요."
    : activity?.kind === "unavailable" && activity.reason === "unavailable"
      ? "지금은 읽기 기록을 확인할 수 없어요."
      : activity?.incomplete === true
        ? EXPIRED_EMPTY_NOTICE
        : "읽기 기록이 쌓이면 사용할 수 있어요.";
  const groups = [
    ...(activityMap === undefined ? [{
      id: "read", label: `읽힘 상태 · 최근 ${view.period}일 · KST`, values: [],
      disabledNote: activityNote,
    }, {
      id: "agent", label: `읽은 에이전트 · 최근 ${view.period}일 · KST`, values: [],
      disabledNote: activityNote,
    }] : [{
      id: "read", label: `읽힘 상태 · 최근 ${view.period}일 · KST`,
      values: READ_STATE_IDS.map(id => ({
        id, label: READ_STATE_LABEL[id],
        count: skills.filter(skill => readStateOf(activityMap.get(skill.skillId), incomplete) === id).length,
      })),
    }, {
      id: "agent", label: `읽은 에이전트 · 최근 ${view.period}일 · KST`,
      values: [...agentCounts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], "ko"))
        .map(([id, count]) => ({ id, label: agentOf(id).name, count })),
      ...(activityMap.size === 0 ? { disabledNote: activityNote } : {}),
    }]),
    { id: "day", label: "최근 변경 기간 · KST", values: CHANGED_BUCKET_IDS.map(id => ({
      id, label: CHANGED_BUCKET_LABEL[id],
      count: skills.filter(skill => changedBucket(skill.updatedAt, now) === id).length })) },
  ];
  // 승인 제안서 3.3: 목록은 이름(+설명 한 줄)을 유지하고 "읽힘 · 노출", "읽은 에이전트", "최근 변경" 열을 더한다.
  // (이전 오너 피드백 ts 1795084225.603299 "이름만"은 승인된 제안 ts 1795260652.308149가 대체한다.)
  // 읽힘·노출·에이전트는 평문 일별 집계의 조회 창(period) 값이고, 집계 전이거나 읽을 수 없거나 빠진 기록 때문에 0을 확정할 수 없으면 0이 아니라 "—"다.
  const reads = (skill: PrivateSkillSummary) => activityMap === undefined ? null : knownCount(activityMap.get(skill.skillId)?.reads, incomplete);
  const shows = (column: string) => !view.hidden.includes(column);
  const agentsOf = (skill: PrivateSkillSummary): readonly Agent[] =>
    [...new Map([...activityMap?.get(skill.skillId)?.agents.keys() ?? []].map(name => { const agent = agentOf(name); return [agent.id, agent]; })).values()];
  const pageCount = Math.max(1, Math.ceil(visible.length / PAGE_SIZE));
  const page = Math.min(pageIndex, pageCount - 1);
  const shown = visible.slice(page * PAGE_SIZE, (page + 1) * PAGE_SIZE);
  const readers = [...new Map([...agentCounts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], "ko"))
    .map(([name]) => { const agent = agentOf(name); return [agent.id, agent]; })).values()];
  const pointedSkill = shown.find(skill => skill.skillId === pointed);
  const pointedAgents = pointedSkill ? agentsOf(pointedSkill).map(agent => agent.id) : [];
  // Lines exist only between a skill and the agents recorded as reading it in this period.
  const wires = useWires(stage, (box, root) => {
    const card = pointed === null ? null : root.querySelector(`[data-card="${pointed}"]`);
    const hub = root.querySelector<HTMLElement>(".library-hub");
    if (!card || !hub || hub.offsetParent === null) return [];
    const from = box(card), left = shown.findIndex(skill => skill.skillId === pointed) % 2 === 0;
    return pointedAgents.flatMap((id, i) => {
      const tile = Array.from(hub.querySelectorAll<HTMLElement>("[data-agent]")).find(node => node.dataset["agent"] === id)?.querySelector(".k-tile");
      if (!tile) return [];
      const to = box(tile);
      return [{ key: `${pointed} ${id}`, hot: true, from: { x: left ? from.right : from.left, y: from.middle + (i - (pointedAgents.length - 1) / 2) * 16 },
        to: { x: left ? to.left - 3 : to.right + 3, y: to.middle } }];
    });
  }, [pointed, pointedAgents.join(" "), page]);
  const unreadNote = activityMap === undefined ? activityNote : OMITTED_NOTICE;
  const card = (skill: PrivateSkillSummary) => {
    const count = reads(skill), agents = agentsOf(skill), changed = `${formatRelative(skill.updatedAt, now)} 변경`, digest = skill.head.digest.slice(0, 8);
    const leave = () => setPointed(current => current === skill.skillId ? null : current);
    return h("li", { key: skill.skillId },
      h("a", { id: `skill-row-${skill.skillId}`, className: "library-card", "data-card": skill.skillId, "data-pointed": pointed === skill.skillId || undefined,
        "aria-current": selectedId === skill.skillId ? "true" : undefined,
        href: skillsViewUrl({ ...view, selected: skill.skillId, full: true, digest: "", tab: "reads" }),
        "aria-label": [skill.name, skill.description, shows("digest") && `현재 버전 ${digest}`, `최근 ${view.period}일 읽기 ${count ?? "확인할 수 없음"}`, changed,
          agents.length > 0 && `읽은 에이전트: ${agents.map(agent => agent.name).join(", ")}`].filter(Boolean).join(", "),
        onClick: (event: React.MouseEvent<HTMLAnchorElement>) => {
          if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
          event.preventDefault();
          onOpen(skill.skillId, event.currentTarget);
        },
        onPointerEnter: () => setPointed(skill.skillId), onPointerLeave: leave, onFocus: () => setPointed(skill.skillId), onBlur: leave },
        h("span", { className: "k-doc" }, h(KitIcon, { name: "doc", size: 20 })),
        h("strong", null, skill.name),
        shows("usage") && h("span", { className: "library-card__reads", title: count === null ? unreadNote : undefined }, h("b", null, count ?? "—"), h("small", null, "읽기")),
        h("span", { className: "library-card__description", title: skill.description }, skill.description),
        h("span", { className: "library-card__meta" }, shows("digest") && h("code", null, `@${digest}`),
          shows("updated") && h("time", { dateTime: new Date(skill.updatedAt).toISOString(), title: formatWhen(skill.updatedAt) }, changed),
          shows("agents") && h("span", { className: "library-card__agents" }, agents.map(agent => h(AgentTile, { key: agent.id, agent }))))));
  };
  const sortControl = h("label", { className: "k-select" }, h("select", { "aria-label": "스킬 정렬", value: `${view.sort}:${view.descending}`,
      onChange: (event: Event) => {
        const [sort, direction] = (event.currentTarget as HTMLSelectElement).value.split(":");
        if (sort === "updated" || sort === "name" || sort === "revision" || sort === "digest") update({ ...view, sort, descending: direction === "true" });
      } }, [["updated:true", "최근 변경순"], ["updated:false", "오래된 변경순"], ["name:false", "스킬 이름순"], ["name:true", "스킬 이름 역순"], ["revision:true", "버전 높은 순"], ["revision:false", "버전 낮은 순"], ["digest:false", "다이제스트순"], ["digest:true", "다이제스트 역순"]].map(([value, label]) => h("option", { key: value, value }, label))));
  const filters = view.readStates.length + view.agents.length + view.days.length;
  const options = h("aside", { id: "library-filter", className: "k-box library-filter", hidden: !filterOpen, "aria-label": "필터 및 보기 설정",
      onKeyDown: (event: React.KeyboardEvent<HTMLElement>) => { if (event.key === "Escape") { event.preventDefault(); closeFilter(); } } },
      h("div", { className: "k-colhead" }, h("h2", null, "필터 및 보기 설정"),
        h("button", { ref: filterClose, className: "k-ctl k-icon", type: "button", "aria-label": "닫기", onClick: closeFilter }, h(KitIcon, { name: "close" }))),
      h("label", { className: "k-field" }, "읽힘 조회 기간",
        h("span", { className: "k-select" }, h("select", { "aria-label": "읽힘 조회 기간", value: view.period,
          onChange: (event: Event) => {
            const period = Number((event.currentTarget as HTMLSelectElement).value);
            if (period === 7 || period === 30 || period === 90) update({ ...view, period });
          } }, ([7, 30, 90] as const).map(days => h("option", { key: days, value: days }, `최근 ${days}일`))))),
      h(FacetPanel, { title: "스킬 필터", groups,
        selected: { read: view.readStates, agent: view.agents, day: view.days },
        onChange: (group, values) => update({ ...view,
          ...(group === "read" ? { readStates: values } : group === "agent" ? { agents: values } : { days: values }) }) }),
      skills.length > 0 && h("details", { className: "library-distribution" },
        h("summary", null, "최근 변경일 분포 · KST"),
        h(BarChart, { title: "최근 변경일 분포 · 스킬 수 · KST", data: updatedHistogram(visible, skills), height: 112 })),
      h("p", { className: "k-note" }, "최근 성공 읽기 시각: 미확인"),
      h("button", { className: "k-ctl", type: "button", disabled: status === "loading", onClick: onReload }, "새로고침"));
  const retry = h("button", { className: "k-ctl", type: "button", onClick: onReload }, "다시 시도");
  return h("section", { className: "library", "aria-labelledby": "library-title", "data-searching": searching || undefined },
    h("h2", { id: "library-title", className: "sr-only", tabIndex: -1 }, "스킬 보관함"),
    h("div", { className: "library-toolbar" }, !searching && props.tabs,
      h("div", { className: "library-tools" },
        h(SearchBox, { skills, signal: props.signal, onOpen, onUnauthorized: props.onUnauthorized,
          compact: true, query: view.q, onQueryChange: q => update({ ...view, q }), onResults: setSearching }),
        !searching && sortControl,
        !searching && h("button", { ref: filterButton, className: "k-ctl", type: "button", "aria-expanded": filterOpen, "aria-controls": "library-filter",
          "aria-label": filters === 0 ? "필터 및 보기 설정" : `필터 및 보기 설정, ${filters}개 적용 중`,
          onClick: () => filterOpen ? closeFilter() : setFilterOpen(true) }, h(KitIcon, { name: "filter" }), "필터", filters > 0 && h("b", null, filters)))),
    options,
    notice !== "" && h("p", { className: "k-note library-notice", role: "status" }, notice),
    h("div", { hidden: searching },
      (activity?.kind === "ready" || activity?.kind === "unavailable") && activity.omitted === true &&
        h("p", { className: "k-note library-notice", role: "status" }, OMITTED_NOTICE),
      (activity?.kind === "ready" || activity?.kind === "unavailable") && activity.skillsPending === true &&
        h("p", { className: "k-note library-notice", role: "status" }, SKILLS_PENDING_NOTICE),
      status === "loading" && skills.length === 0 && h(StateBox, { busy: true }, "스킬 불러오는 중…"),
      status === "loading" && skills.length > 0 && h("p", { className: "k-note library-notice", role: "status" }, "스킬 불러오는 중…"),
      status === "failed" && h(StateBox, { action: retry }, message),
      status === "ready" && skills.length === 0 && h(StateBox, { action: props.onAdd && h("button", { className: "k-primary", type: "button", onClick: props.onAdd }, "+ 스킬 추가") },
        "아직 게시한 비공개 스킬이 없습니다. 위의 ‘+ 스킬 추가’에서 SKILL.md가 있는 폴더를 선택하고 업로드에 동의하세요."),
      skills.length > 0 && visible.length === 0 && h(StateBox, { action: h("button", { className: "k-ctl",
        type: "button", onClick: () => update({ ...view, q: "", readStates: [], agents: [], days: [] }) }, "검색·필터 해제") }, "조건에 맞는 항목이 없습니다."),
      shown.length > 0 && h("div", { ref: stage, className: "library-stage", "data-picking": pointedAgents.length > 0 || undefined, "data-alone": readers.length === 0 || undefined },
        h(Wires, { wires, className: "k-wires library-wires" }),
        h("ul", { className: "library-cards", "aria-label": "스킬 보관함", "aria-busy": status === "loading" }, shown.map(card)),
        readers.length > 0 && h("section", { className: "library-hub", "aria-label": "읽은 에이전트" }, h("p", { className: "k-note" }, "읽은 에이전트"),
          readers.map(agent => h(AgentLink, { key: agent.id, agent, className: pointedAgents.includes(agent.id) ? "k-agent is-on" : "k-agent" })))),
      shown.length > 0 && h("div", { className: "library-foot" },
        h("nav", { className: "library-pager", "aria-label": "표 페이지" },
          h("span", { role: "status" }, `${page * PAGE_SIZE + 1}–${Math.min((page + 1) * PAGE_SIZE, visible.length)} / ${visible.length}`),
          h("button", { className: "k-ctl k-icon", type: "button", "aria-label": "이전", disabled: page === 0, onClick: () => setPageIndex(page - 1) }, h(KitIcon, { name: "left" })),
          h("button", { className: "k-ctl k-icon", type: "button", "aria-label": "다음", disabled: page === pageCount - 1, onClick: () => setPageIndex(page + 1) }, h(KitIcon, { name: "right" }))))),
    props.detail);
}
