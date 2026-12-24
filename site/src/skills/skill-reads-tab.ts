import {createElement as h} from "react";
import type { ChangeEvent, ReactNode } from "react";
import type { PrivateSkillDetail } from "../../../shared/dist/private-skills.js";
import { EXPIRED_EMPTY_NOTICE, OMITTED_NOTICE, useLibraryActivity } from "./activity-filters.ts";
import { knownCount } from "./activity-filters-core.ts";
import { iconEl } from "../icon";
import { DigestReadsPanel, useDigestReads } from "./skill-digest-reads.ts";

const PERIODS = [7, 30, 90] as const;

/**
 * "읽힘" 탭: 위쪽은 평문 일별 집계(기간 안의 읽힘·검색 노출·읽은 에이전트), 아래쪽은 버전별 처음 읽은 세션이다.
 * "처음 읽은 세션" 칸은 버전 표와 같은 조회의 서로 다른 세션 수다. 두 지표는 기준이 달라(일별 집계 vs 처음 읽은 시각) 제목에 기준을 적고 같은 기간 값으로 보이지 않게 따로 둔다.
 * 본문은 열지 않는다. 집계 전이거나 읽을 수 없거나 빠진 기록 때문에 0을 확정할 수 없으면 0이 아니라 "—"다.
 */
export function SkillReadsTab({ detail, signal, onUnauthorized, active, days, onDays, onVersion }: {
  /** 목록 상단의 기간(주소의 period)을 그대로 따른다. onDays는 목록이 없는 전체 화면에서만 주어진다. */
  readonly days: 7 | 30 | 90; readonly onDays?: (days: 7 | 30 | 90) => void;
  readonly onVersion?: ((digest: string) => void) | undefined;
  readonly detail: PrivateSkillDetail; readonly signal: AbortSignal; readonly onUnauthorized: () => void; readonly active: boolean;
}) {
  const activity = useLibraryActivity([detail.skill], active, signal, onUnauthorized, days);
  const digestReads = useDigestReads(detail.skill.skillId, active, days, signal, onUnauthorized);
  if (!active) return null;
  const mine = activity.kind === "ready" ? activity.bySkill.get(detail.skill.skillId) : undefined;
  const dash = h("span", { className: "pe-muted" }, "—");
  const known = activity.kind === "ready";
  const incomplete = activity.kind !== "loading" && activity.incomplete === true;
  const firstReadSessions = known && digestReads.state.kind === "ready" ? digestReads.state.data.totalSessions : 0;
  const firstReadKnown = known && digestReads.state.kind === "ready" && (firstReadSessions > 0 || !incomplete);
  const count = (value: number | undefined) => known ? knownCount(value, incomplete) ?? dash : dash;
  const agents = mine === undefined ? [] : [...mine.agents.keys()];
  const big = (label: string, value: ReactNode) => h("div", { className: "skill-reads-stat" },
    h("span", { className: "skill-reads-stat__value" }, value), h("span", { className: "skill-reads-stat__label" }, label));
  return h("div", { className: "skill-reads-tab" },
    onDays === undefined
      ? h("p", { className: "note skill-reads-period", role: "status" }, `기간 최근 ${days}일 · 목록의 기간 버튼으로 바꿉니다(좁은 화면에서는 패널을 닫은 뒤)`)
      : h("label", { className: "skill-reads-period" }, h("span", { className: "sr-only" }, "기간"), iconEl("calendar", 24),
        h("select", { value: days, onChange: (event: ChangeEvent<HTMLSelectElement>) => {
          const value = Number(event.currentTarget.value);
          if (value === 7 || value === 30 || value === 90) onDays(value);
        } }, PERIODS.map(value => h("option", { key: value, value }, `최근 ${value}일`)))),
    h("section", { className: "skill-reads-kpi", "aria-labelledby": "reads-kpi-title" },
      h("h3", { id: "reads-kpi-title", className: "panel__subtitle" }, "읽힘 · 노출 (일별 집계)"),
      activity.kind === "loading" ? h("p", { className: "note", role: "status" }, "읽힘을 집계하는 중…") :
        h("div", { className: "skill-reads-stats" },
          big("검색 노출", count(mine?.exposures)),
          big("읽기", count(mine?.reads)),
          big("처음 읽은 세션", h("span", { title: "선택 기간에 이 스킬의 어느 버전이든 처음 읽은 세션을 한 번씩 센 수입니다." }, firstReadKnown ? firstReadSessions : dash)),
          big("읽은 에이전트", agents.length === 0 ? count(0) :
            h("details", { className: "skill-read-agents" },
              h("summary", { "aria-label": `읽은 에이전트 ${agents.length}개 보기` }, agents.length),
              h("p", { className: "note" }, agents.join(", "))))),
      activity.kind !== "loading" && activity.omitted === true && h("p", { className: "note", role: "status" },
        OMITTED_NOTICE),
      activity.kind === "unavailable" && h("p", { className: "note", role: "status" },
        activity.reason === "empty" ? incomplete ? EXPIRED_EMPTY_NOTICE : "수집된 기록이 아직 없습니다." :
          activity.reason === "pending" ? "스킬 읽기 집계 준비 중입니다." : "스킬 읽기 집계를 조회할 수 없습니다.")),
    h(DigestReadsPanel, { detail, reads: digestReads, period: days, incomplete, onVersion }));
}

export function SkillReadsHelp({ days }: { readonly days: number }) {
  return h("details", { className: "skill-reads-tools" }, h("summary", null, "읽힘 도움말"),
      h("h3", { className: "panel__subtitle" }, "집계 기준"),
      h("p", { className: "note" }, `최근 ${days}일 일별 집계의 읽힘·노출 횟수입니다. 동의한 보존 기간 안의 기록만 포함하며 90일 보기는 일부만 보일 수 있습니다. 기록이 없는 것이 읽히지 않았다는 뜻은 아닙니다. 본문은 열지 않습니다.`),
      h("p", { className: "note" }, "처음 읽은 세션은 선택 기간에 이 스킬의 어느 버전이든 처음 읽은 세션을 한 번씩 센 수이며, 기간 전에 읽은 버전만 다시 읽은 세션은 포함하지 않습니다."),
      h("p", { className: "note" }, "버전 표는 선택 기간에 각 버전을 처음 읽은 세션을 셉니다. 누적 읽기에는 해당 세션의 기간 밖 읽기도 포함합니다. 한 세션이 여러 버전을 읽으면 버전마다 한 번씩 세므로 표의 합과 전체 세션 수는 다를 수 있습니다. 세션 목록은 최근 활동 기준으로 표시합니다. 날짜는 KST입니다."));
}
