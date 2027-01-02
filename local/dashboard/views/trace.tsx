import { hostedAgent } from "./hosted-sessions";
import { useEffect, useMemo, useRef, useState } from "react";
import type { TraceStep, SessionSkillReportDto } from "../../src/types.js";
import { reportPressureCopy, retentionCopy } from "../../../shared/report-retention";
import { api, ApiError, goneError, isPartial, isTooLarge, type SessionListRow } from "../api";
import { PartialNotice } from "../components/analysis";
import { UnresolvedLoadNotice } from "../components/skill-evidence";
import { namedReport, namedStep, SkillNames, useSkillNames } from "../components/skill-names";
import { buildHash, type ViewProps } from "../state";
import { sessionBounds, traceCounts } from "./trace/model";
import { createTimelineKeys } from "./trace/plan";
import { Header } from "./trace/header";
import { NeverConsulted } from "./trace/timeline";
import { TRACE_CSS } from "./trace/styles";
import { SessionSummary } from "./trace/summary";
import { CompactTree } from "./trace/compact-tree";
import { traceConsoleStyles } from "./trace/console-style";
import { EventConsole } from "./trace/event-console";
import { Alert, EmptyState, StatusMessage } from "../foundation/widgets/messages";
export * from "./trace/model";
export * from "./trace/plan";

function NotFound({ sessionId, backHref, embedded }: { sessionId: string; backHref: string; readonly embedded: boolean }) {
  const Title = embedded ? "h2" : "h1";
  return (
    <section className="trace pe-console empty--trace">
      <Title className="trace__title">{sessionId}</Title>
      <EmptyState title="이 세션을 찾을 수 없습니다"
        description={`${sessionId}에 기록된 이벤트가 없습니다. 보존 기간이 지나 삭제되었거나 오래된 링크일 수 있습니다.`}
        action={<a className="pe-button" href={backHref}>세션으로 돌아가기</a>} />
    </section>
  );
}

function Gone({ title, sessionId, backHref, embedded }: { title: string; sessionId: string; backHref: string; readonly embedded: boolean }) {
  return (
    <section className="trace pe-console empty--trace">
      <Header sessionId={sessionId} embedded={embedded} />
      <EmptyState title={title} action={<a className="pe-button" href={backHref}>세션으로 돌아가기</a>} />
    </section>
  );
}

const STYLE_ID = "skillar-trace-style";

function ensureStyles() {
  if (typeof document === "undefined" || document.getElementById(STYLE_ID)) return;
  const el = document.createElement("style");
  el.id = STYLE_ID;
  el.textContent = TRACE_CSS;
  document.head.append(el);
}

export function TraceView({ route, navigate, live, embedded = false, presentation = "page" }: ViewProps & { readonly presentation?: "page" | "peek" }) {
  ensureStyles();
  traceConsoleStyles();
  const sessionId = route.sessionId ?? "";
  const timelineKeys = useMemo(() => createTimelineKeys(sessionId), [sessionId]);
  const backHref = buildHash({ ...route, view: "sessions", sessionId: undefined, event: undefined, peek: undefined });
  const [steps, setSteps] = useState<TraceStep[]>();
  const [row, setRow] = useState<SessionListRow>();
  const [report, setReport] = useState<SessionSkillReportDto>();
  const [error, setError] = useState<string>();
  const [gone, setGone] = useState<string | null>(null);
  const [refresh, setRefresh] = useState(0);
  const [busy, setBusy] = useState(true);
  const lastReport = useRef<SessionSkillReportDto | undefined>(undefined);
  const skillNames = useSkillNames();

  useEffect(() => {
    setSteps(undefined);
    setRow(undefined);
    setReport(undefined);
    lastReport.current = undefined;
    setError(undefined);
    setGone(null);
  }, [sessionId]);

  useEffect(() => {
    let cancelled = false;
    setBusy(true);
    // The list reads the whole source and may be too large although this session is not.
    const list = api.sessions({}).then(rows => ({ rows, tooLarge: undefined }), (reason: unknown) => {
      if (!isTooLarge(reason)) throw reason;
      return { rows: undefined, tooLarge: reason };
    });
    Promise.all([api.trace(sessionId), list,
      Promise.allSettled([api.skillReport(sessionId, { automated: "include" })])])
      .then(([trace, { rows, tooLarge }, skillReport]) => {
        if (cancelled) return;
        // Without the list an empty trace does not prove that the session is unknown.
        if (rows === undefined && trace.length === 0) throw tooLarge;
        setGone(null);
        setSteps(trace);
        if (rows !== undefined) setRow(rows.find((r) => r.id === sessionId));
        const result = skillReport[0];
        switch (result.status) {
          case "fulfilled":
            lastReport.current = result.value;
            setReport(result.value);
            setError(undefined);
            break;
          case "rejected":
            if (lastReport.current !== undefined) setError(isTooLarge(result.reason) ? reportPressureCopy : "보고서를 새로 고치지 못했습니다. 마지막으로 확인한 보고서를 표시합니다.");
            else setError(undefined);
            break;
          default: { const exhaustive: never = result; return exhaustive; }
        }
      })
      .catch((err: unknown) => {
        if (cancelled) return;
        const why = goneError(err);
        if (why !== null) { setGone(why); setError(undefined); return; }
        setError(err instanceof ApiError && err.status === 403 ? "이 기록을 볼 권한이 없습니다" : isTooLarge(err) ? reportPressureCopy : "추적 기록을 불러오지 못했습니다");
      }).finally(() => { if (!cancelled) setBusy(false); });
    return () => { cancelled = true; };
  }, [sessionId, refresh]);

  useEffect(() => {
    if (live.seq === 0 || (live.last && live.last.id !== sessionId)) return;
    setRefresh((n) => n + 1);
  }, [live.seq, sessionId]);

  const retryable = error !== reportPressureCopy;
  if (gone !== null) return <Gone title={gone} sessionId={sessionId} backHref={backHref} embedded={embedded} />;
  if (steps === undefined) {
    return (
      <section className="trace pe-console" aria-busy={busy}>
        <Header sessionId={sessionId} embedded={embedded} />
        {busy && <StatusMessage level="DEFAULT" announce message="추적 기록 불러오는 중…" />}
        {error && <Alert variant="destructive" announce action={retryable && <button type="button" className="btn"
          onClick={() => { setError(undefined); setRefresh(n => n + 1); }}>다시 시도</button>}>{error}</Alert>}
      </section>
    );
  }
  if (steps.length === 0 && !row) return <NotFound sessionId={sessionId} backHref={backHref} embedded={embedded} />;

  const bounds = sessionBounds(steps, row);
  const counts = traceCounts(steps);
  const source = timelineKeys(steps).map(item => ({ ...item, step: namedStep(item.step, skillNames) }));
  const partial = isPartial(steps) || isPartial(report);
  // Without a recorded runtime the list's picture is a bare "?", so the report draws none.
  const agent = api.mode === "cloud" && embedded ? hostedAgent(row?.runtime ?? null) : undefined;
  const mark = row === undefined || row.runtime === "unknown" ? agent && null : agent?.tile;
  if (presentation === "peek") return <SkillNames.Provider value={skillNames}><section className="trace pe-console" aria-busy={busy}>
    <SessionSummary sessionId={sessionId} steps={steps} row={row} runtimeName={agent?.name} peek embedded backHref={backHref} partial={partial} />
    {partial && <PartialNotice />}
    {error && <Alert variant="destructive" announce action={retryable && <button className="pe-button" onClick={() => setRefresh(value => value + 1)}>다시 시도</button>}>{error}</Alert>}
    <CompactTree items={source} startedAt={bounds.startedAt} endedAt={bounds.endedAt} route={route} navigate={navigate} />
  </section></SkillNames.Provider>;
  return (
    <SkillNames.Provider value={skillNames}><section className="trace trace-console pe-console" data-pe-screen="session-detail" aria-busy={busy}>
      {error && <Alert variant="destructive" announce action={retryable && <button type="button" className="btn"
        onClick={() => { setError(undefined); setRefresh(n => n + 1); }}>다시 시도</button>}>실시간 갱신 실패: {error}</Alert>}
      <SessionSummary sessionId={sessionId} row={row} steps={steps} backHref={backHref} embedded={embedded} peek={false} partial={partial}
        mark={mark} runtimeName={agent?.name} />
      {partial && <PartialNotice />}
      {busy && <StatusMessage level="DEFAULT" announce message="추적 기록 불러오는 중…" />}
      {report && <UnresolvedLoadNotice loads={report.unattributedLoads} names={skillNames} />}
      {!partial && counts.searches === 0 && (report?.unattributedLoads.count ?? 0) === 0 && <NeverConsulted counts={counts} />}
      <EventConsole clock={api.mode === "cloud" && embedded} source={source} report={report && namedReport(report, skillNames)} bounds={bounds} route={route} navigate={navigate} embedded={embedded} />
    </section></SkillNames.Provider>
  );
}
