import type { TraceStep } from "../../../src/types.js";
import { useState, type ReactNode } from "react";
import type { SessionListRow } from "../../api";
import { CopyButton } from "../../components/copy-button";
import { Icon } from "../../components/icons";
import { useNarrow } from "../../components/use-narrow";
import { useSkillLabel } from "../../components/skill-names";
import { ATTRIBUTION_LABEL, RUNTIME_LABEL } from "../../state";
import { firstPromptOf, formatCost, formatDuration, sessionBounds, traceCounts } from "./model";

const date = new Intl.DateTimeFormat("ko-KR", { timeZone: "Asia/Seoul", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
export function summaryFacts(steps: readonly TraceStep[]) {
  const reads = [...new Set(steps.flatMap(step => step.kind === "load" && typeof step.detail.uri === "string" ? [step.detail.uri] : []))];
  // 읽은 스킬의 버전: load 이벤트의 manifestDigest를 URI별 첫 값으로 기억한다(칩의 @digest 표시).
  const readDigests: Record<string, string> = {};
  for (const step of steps) {
    if (step.kind !== "load" || typeof step.detail.uri !== "string") continue;
    const digest = step.detail.manifestDigest;
    if (typeof digest === "string" && digest !== "" && readDigests[step.detail.uri] === undefined) readDigests[step.detail.uri] = digest;
  }
  const models = steps.filter(step => step.kind === "llm_call");
  const costs = models.flatMap(step => typeof step.detail.costUsd === "number" ? [step.detail.costUsd] : []);
  const unmeasuredSearches = steps.filter(step => step.kind === "search" && step.detail.elapsedMs === undefined).length;
  return { reads, readDigests, modelCount: models.length, costCount: costs.length, cost: costs.reduce((sum, cost) => sum + cost, 0), unmeasuredSearches };
}

export function SessionSummary({ sessionId, steps, row, peek, embedded, mark, runtimeName, backHref, partial }: {
  readonly sessionId: string; readonly steps: TraceStep[]; readonly row?: SessionListRow;
  readonly peek: boolean; readonly embedded: boolean; readonly mark?: ReactNode;
  /** The hosted list's name for the runtime, so both say the same. */
  readonly runtimeName?: string; readonly backHref: string; readonly partial: boolean;
}) {
  const label = useSkillLabel();
  // Without the session's own row the first kept event is not its start.
  const bounds = partial && !row ? {} : sessionBounds(steps, row), counts = traceCounts(steps), facts = summaryFacts(steps);
  const Title = embedded || peek ? "h2" : "h1";
  const prompt = firstPromptOf(steps, row);
  // 2차 declutter: 길이·검색 수·오류 수는 제거(이벤트 목록이 같은 정보를 보여준다).
  // icon-swap: 시작=clock, 읽은 스킬=book-open+숫자(0이면 생략). 시각은 텍스트가 남으므로
  // 아이콘은 장식(aria-hidden), 읽은 스킬은 dt를 숨기고 dd에 이름/툴팁을 단다(inbox85).
  const line = [
    { id: "runtime", label: "실행 환경", hidden: true, value: <span className="pe-pill">{runtimeName ?? (row ? RUNTIME_LABEL[row.runtime] : "미측정")}</span> },
    { id: "started", label: "시작", hidden: true, value: bounds.startedAt === undefined ? "미측정" : <><Icon name="clock" size={16} /><time dateTime={new Date(bounds.startedAt).toISOString()}>{date.format(bounds.startedAt)}</time></> },
    ...(facts.reads.length > 0 ? [{ id: "reads", label: "읽은 스킬", hidden: true, labelled: `읽은 스킬 ${facts.reads.length}개`,
      value: <><Icon name="book-open" size={16} />{facts.reads.length}</> }] : []),
  ];
  return <header className="trace-summary" data-component="session-summary">
    <div className="trace-summary__title">{mark}<Title className="trace__title" title={sessionId}><code>{mark === undefined ? sessionId : sessionId.slice(0, 8)}</code></Title>{!peek && <CopyButton value={sessionId} />}</div>
    <dl className="trace-summary__line trace__meta" aria-label="세션 요약">
      {line.map(fact => <div key={fact.id} data-fact={fact.id}><dt className={fact.hidden ? "sr-only" : undefined}>{fact.label}</dt>
        <dd {...("labelled" in fact ? { role: "img", "aria-label": fact.labelled, title: fact.labelled } : {})}>{fact.value}</dd></div>)}
    </dl>
    {facts.reads.length > 0 && <div className="trace-summary__reads">{facts.reads.map(uri => {
      const digest = facts.readDigests[uri];
      const short = digest === undefined ? undefined : digest.replace(/^sha256:/, "").slice(0, 7);
      return <span className="pe-pill" key={uri} title={digest === undefined ? uri : `${uri}\n버전 다이제스트 ${digest}`}>
        {mark !== undefined && <span className="k-doc"><Icon name="file" /></span>}<code>{label(uri)}</code>{short !== undefined && <code className="pe-pill__digest">@{short}</code>}
      </span>;
    })}</div>}
    {(peek || mark !== undefined) && <dl className="trace-summary__kv">
      {peek && <div><dt>시작</dt><dd>{bounds.startedAt === undefined ? "미측정" : date.format(bounds.startedAt)}</dd></div>}
      <div><dt>이벤트</dt><dd>{counts.steps}개</dd></div>
      <div><dt>읽기</dt><dd>{counts.loads}회</dd></div>
      <div><dt>세션 연결</dt><dd>{row ? ATTRIBUTION_LABEL[row.attribution] : "미측정"}</dd></div>
      <div><dt>모델 호출</dt><dd>{facts.modelCount}회 · 비용 {facts.costCount}/{facts.modelCount} 측정</dd></div>
    </dl>}
  </header>;
}
