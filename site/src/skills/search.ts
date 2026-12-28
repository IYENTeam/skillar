import {createElement as h} from "react";
import { useEffect, useRef, useState } from "react";
import { dashboardProviderHint, dashboardProviderPath } from "../../../shared/dist/search/agent.js";
import { parsePrivateSkillUri } from "../../../shared/dist/private-skills.js";
import type { PrivateSkillId, PrivateSkillSummary } from "../../../shared/dist/private-skills.js";
import { classifyFailure, describeFailure, isUnauthorized, searchSkills, technicalDetail } from "./api.ts";
import type { SearchCandidate, SearchResult } from "./api.ts";
import { KitIcon, Popup, StateBox } from "../kit/parts.ts";
import { Input } from "../../../local/dashboard/foundation/controls/fields";

export function skillIdOf(candidate: SearchCandidate): PrivateSkillId | null {
  try {
    return parsePrivateSkillUri(candidate.uri).skillId;
  } catch (error) {
    if (error instanceof Error) return null;
    throw error;
  }
}

export function candidateHead(candidate: SearchCandidate, skills: readonly PrivateSkillSummary[]): "current" | "different" | "unknown" {
  const skill = skills.find(entry => entry.skillId === skillIdOf(candidate));
  return skill === undefined ? "unknown" : skill.head.digest === candidate.digest ? "current" : "different";
}

type Props = {
  readonly skills: readonly PrivateSkillSummary[];
  readonly signal: AbortSignal;
  readonly onOpen: (skillId: PrivateSkillId) => void;
  readonly onUnauthorized: () => void;
  readonly query?: string;
  readonly onQueryChange?: (query: string) => void;
  /** In the library toolbar: a small field that filters the list until a search is sent. */
  readonly compact?: boolean;
  /** Tells the library that results have taken over the page. */
  readonly onResults?: (open: boolean) => void;
};

export function SearchBox({ skills, signal, onOpen, onUnauthorized, query: controlledQuery, onQueryChange, compact, onResults }: Props) {
  const [localQuery, setLocalQuery] = useState("");
  const query = controlledQuery ?? localQuery;
  const setQuery = (value: string) => { setLocalQuery(value); onQueryChange?.(value); };
  const [result, setResult] = useState<SearchResult | null>(null);
  const [message, setMessage] = useState("");
  const [technical, setTechnical] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [active, setActive] = useState(-1);
  const [expanded, setExpanded] = useState(false);
  const searchId = compact ? "skill-search-compact" : "skill-search";
  const listId = `${searchId}-results`;
  const optionPrefix = compact ? "compact-search-result" : "search-result";
  const [details, setDetails] = useState<ReadonlySet<string>>(new Set());
  const page = !compact || busy || failed || result !== null;
  useEffect(() => { onResults?.(page); }, [page]);
  const submitting = useRef(false);
  const input = useRef<HTMLInputElement | null>(null);
  const submit = async (event: Event) => {
    event.preventDefault();
    if (submitting.current) return;
    submitting.current = true;
    setBusy(true);
    setFailed(false);
    setResult(null);
    setActive(-1);
    setExpanded(false);
    setTechnical(null);
    setDetails(new Set());
    setMessage("검색 중…");
    try {
      const outcome = await searchSkills(query, "discovery", 10, signal);
      setResult(outcome);
      setExpanded(outcome.candidates.length > 0);
      setMessage(outcome.abstained?.hint === dashboardProviderHint ? "검색하려면 검색 프로바이더를 먼저 설정하세요." : outcome.abstained !== undefined ? {
        empty_query: "할 일을 짧은 문장으로 입력하세요.",
        no_overlap: "검색어와 겹치는 스킬을 찾지 못했습니다. 스킬에서 쓰는 말로 바꾸거나 스킬 없이 계속하세요.",
        below_threshold: "충분히 관련 있는 스킬을 찾지 못했습니다. 할 일을 짧게 다시 쓰거나 스킬 없이 계속하세요.",
        explicit_only: "직접 지정해야 하는 스킬만 일치합니다. 사용할 스킬을 직접 선택하세요.",
      }[outcome.abstained.reason] :
        outcome.candidates.length === 0 ? "일치하는 스킬이 없습니다." : `“${outcome.query}” 결과 ${outcome.candidates.length}개`);
    } catch (error) {
      if (isUnauthorized(error)) { onUnauthorized(); return; }
      setFailed(true);
      setTechnical(technicalDetail(error));
      setMessage(classifyFailure(error) === "gone" ? "이 배포에서는 아직 검색을 이용할 수 없습니다." : describeFailure(error, "검색"));
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  };
  const navigate = (event: React.KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing) return;
    const candidates = result?.candidates ?? [];
    const enabled = candidates.flatMap((candidate, index) => skillIdOf(candidate) === null ? [] : [index]);
    if (event.key === "Escape") {
      if (expanded) { event.preventDefault(); event.stopPropagation(); }
      setActive(-1); setExpanded(false); return;
    }
    if (enabled.length === 0) return;
    const move = (direction: 1 | -1) => {
      setExpanded(true);
      setActive(current => {
        const position = enabled.indexOf(current);
        const next = position < 0 ? (direction === 1 ? 0 : enabled.length - 1) : (position + direction + enabled.length) % enabled.length;
        return enabled[next] ?? -1;
      });
    };
    switch (event.key) {
      case "ArrowDown": event.preventDefault(); move(1); break;
      case "ArrowUp": event.preventDefault(); move(-1); break;
      case "Home": if (expanded) { event.preventDefault(); setActive(enabled[0] ?? -1); } break;
      case "End": if (expanded) { event.preventDefault(); setActive(enabled.at(-1) ?? -1); } break;
      case "Tab": setActive(-1); break;
      case "Enter": {
        if (!expanded) return;
        const candidate = candidates[active];
        if (candidate === undefined) return;
        event.preventDefault();
        const id = skillIdOf(candidate);
        if (id !== null) onOpen(id);
        break;
      }
    }
  };
  const clear = () => {
    setQuery(""); setResult(null); setMessage(""); setTechnical(null); setFailed(false); setActive(-1); setExpanded(false); input.current?.focus();
  };
  const rewrite = () => { input.current?.focus(); input.current?.select?.(); };
  const provider = result?.abstained?.hint === dashboardProviderHint;
  const technicalInfo = technical !== null && h("details", { className: "k-technical" }, h("summary", null, "기술 정보"), h("code", null, technical));
  const short = (value: string) => value.replace(/[a-f0-9]{64}/g, digest => digest.slice(0, 8));
  return h("form", { className: page ? "search search--page" : "search", onSubmit: submit, role: "search", "aria-label": "내 스킬 검색" },
    h("div", { className: "search__row" },
      h(Input, { id: searchId, type: "search", autoComplete: "off", value: query, disabled: busy,
        placeholder: compact ? "스킬 검색" : "이름·설명·문서에서 검색",
        role: "combobox", "aria-autocomplete": "list", "aria-expanded": expanded, "aria-controls": listId,
        "aria-activedescendant": expanded && active >= 0 ? `${optionPrefix}-${active}` : undefined,
        onKeyDown: navigate, onInput: (event: React.SyntheticEvent<HTMLInputElement>) => {
          setQuery(event.currentTarget.value); setActive(-1);
        }, inputRef: input, label: "내 스킬 검색", icon: false }),
      page ? h("button", { key: "send", className: "k-primary", type: "submit", disabled: busy }, failed ? "다시 시도" : "검색")
        : h("button", { key: "icon", className: "search__send", type: "submit", title: "검색", disabled: busy }, h(KitIcon, { name: "search", size: 18 }), h("span", { className: "sr-only" }, "검색")),
      page && h("button", { key: "clear", className: "k-ctl k-icon", type: "button", title: "검색어 지우기", onClick: clear },
        h(KitIcon, { name: "close" }), h("span", { className: "sr-only" }, "검색어 지우기")),
      page && h(Popup, { key: "more", label: "검색 더보기", className: "k-menu", trigger: "⋯", closeOnChoose: true },
        h("button", { type: "button", onClick: rewrite }, "검색어 다시 쓰기"),
        h("a", { href: dashboardProviderPath }, "검색 프로바이더 설정"),
        h("p", null, "결과 선택은 ↑↓, 열기는 Enter. 정렬은 보관함에만 적용됩니다."))),
    page && (busy ? h(StateBox, { busy }, message)
      : failed ? h(StateBox, { action: technicalInfo }, message)
      : result !== null && result.candidates.length === 0 ? h(StateBox, { action: provider
          ? h("a", { className: "k-ctl", href: dashboardProviderPath }, "검색 프로바이더 설정")
          : result.abstained !== undefined ? h("button", { className: "k-ctl", type: "button", onClick: rewrite }, "검색어 다시 쓰기")
          : h("button", { className: "k-ctl", type: "button", onClick: clear }, "검색어 지우기") }, message)
      : h("p", { className: "k-note search__count", role: "status", "aria-live": "polite" }, message)),
    h("div", { className: "search__results", hidden: !expanded },
      h("ul", { id: listId, role: "listbox", "aria-label": "검색 후보", hidden: !expanded },
        result?.candidates.map((candidate, index) => {
          const skillId = skillIdOf(candidate);
          return h("li", { key: candidate.uri, id: `${optionPrefix}-${index}`, className: "search-result", role: "option", style: { gridRow: index * 2 + 1 },
            "aria-selected": active === index, "aria-disabled": skillId === null || undefined, "data-active": active === index, "data-open": details.has(candidate.uri) || undefined,
            "aria-label": `${candidate.rank}위 ${candidate.name} 현재 버전 열기`,
            onPointerMove: () => { if (skillId !== null) setActive(index); },
            onClick: () => { if (skillId !== null) onOpen(skillId); } },
            h("strong", null, candidate.name), h("span", null, candidate.description));
        })),
      // The details stay outside the listbox: an option may not contain controls.
      result?.candidates.map((candidate, index) => {
        const skillId = skillIdOf(candidate);
        const open = details.has(candidate.uri);
        const panel = `${optionPrefix}-${index}-detail`;
        return [h("button", { key: `${candidate.uri} more`, className: "k-text search-result__more", type: "button", style: { gridRow: index * 2 + 1 },
          "aria-expanded": open, "aria-controls": panel, "aria-label": `${candidate.name} 자세히`,
          onClick: () => setDetails(current => { const next = new Set(current); if (!next.delete(candidate.uri)) next.add(candidate.uri); return next; }) },
          h(KitIcon, { name: "right", size: 14 }), "자세히"),
        h("div", { key: `${candidate.uri} detail`, id: panel, className: "search-result__detail", hidden: !open, style: { gridRow: index * 2 + 2 } },
          h("dl", { className: "k-kv" },
            h("dt", null, "순위"), h("dd", null, `${candidate.rank} · ${{ automatic: "자동 추천 가능", explicit: "직접 지정 전용" }[candidate.invocation]}`),
            candidate.matched.length > 0 && h("dt", null, "일치 항목"), candidate.matched.length > 0 && h("dd", null, candidate.matched.join(", ")),
            h("dt", null, "URI"), h("dd", null, h("code", null, short(candidate.uri))),
            h("dt", null, "검색 당시 버전 값"), h("dd", null, h("code", null, candidate.digest.slice(0, 8))),
            h("dt", null, "현재 버전과"), h("dd", null, { current: "같습니다", different: "다릅니다", unknown: "같은지 확인하지 못했습니다" }[candidateHead(candidate, skills)])),
          h("p", { className: "k-note" }, "검색 후보는 작업 성공의 근거가 아닙니다. ‘현재 버전 열기’는 검색 당시 버전이 아닌 보관함의 현재 버전을 엽니다."),
          skillId !== null && h("button", { className: "k-ctl", type: "button", onClick: () => onOpen(skillId) }, "현재 버전 열기"))];
      })));
}
