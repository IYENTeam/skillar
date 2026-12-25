import { useEffect, useState } from "react";
import { dashboardPaths, dashboardSkillUsageResultSchema, type DashboardProfiles } from "../../../shared/dist/activity-dashboard.js";
import { skillKey, hostedSkillLabel } from "../../../local/dashboard/state";
import { readCatalog, isUnauthorized as isCatalogUnauthorized } from "../skills/api";
import { EXPIRED_EMPTY_NOTICE, OMITTED_NOTICE } from "../skills/activity-filters";
import { postDashboard, isMetricsUnauthorized, VersionMetricsError } from "../skills/version-metrics";
import { ApiError } from "../../../local/dashboard/api";
import { createCloudApi, type CloudApi } from "../../../local/dashboard/cloud";
import { KST_TIME_ZONE, kstActivityWindow } from "../../../local/dashboard/time";
import { Icon } from "../../../local/dashboard/components/icons";
import { formatWhen } from "./status";
import { ACTIVITY_DISABLED_MESSAGE, DashboardRequestError, isActivityDisabled, isUnauthorized, readProfiles } from "./api";
import { formatRelative } from "../time";
import { runtimeLabel } from "../../../local/dashboard/views/hosted-sessions";
import { readCountingActivity } from "./counting-activity";
import "./activity-overview.css";

const metrics = [
  ["sessions", "세션"], ["searches", "스킬 검색"],
  ["reads", "스킬 읽기"], ["searchWithoutRead", "검색 후 읽기 없음"],
] as const;
type Overview = Awaited<ReturnType<CloudApi["overview"]>>;
type Totals = { -readonly [Key in typeof metrics[number][0]]: Overview[Key] };
type TrendDay = { date: number; counts: { searches: number; reads: number } | null };
type RecentSession = { source: string; sessionId: string; lastEventMs: number; runtime: string | null; skills: readonly { skillId: string }[] };
type TopSkill = { key: string; name: string; reads: number; privateId?: string };
type SkillRanking = { kind: "ready"; rows: TopSkill[]; omitted: boolean; pending: boolean } | { kind: "unavailable" | "pending" | "failed" };
type Result = { kind: "ready"; totals: Totals; trend: TrendDay[]; recent: RecentSession[] | null; top: SkillRanking; names: ReadonlyMap<string, string>; omitted: boolean; hasCoverage: boolean; pending: boolean; historicalRevision: number; hasHistoricalCounts: boolean }
  | { kind: "mixed"; searches: number; reads: number; omitted: boolean; hasCoverage: boolean; pending: boolean; historicalRevision: number }
  | { kind: "disconnected" | "unavailable" | "disabled" | "failed" };
const recentLimit = 3;
const skillIcons = ["a", "b", "c"].map(key => `/dashboard-art/skill-${key}.png`);
const dayMs = 86_400_000;
const dayFormat = new Intl.DateTimeFormat("ko-KR", { month: "numeric", day: "numeric", timeZone: KST_TIME_ZONE });
type Period = "7" | "30" | "90";
const PENDING_COUNT = "집계 중";
const PENDING_EMPTY_NOTICE = "이전 활동을 집계하는 중이라 아직 표시할 기록이 없습니다.";

/** Pending historical activity means a zero is not yet confirmed; nonzero values are shown as partial totals. */
function formatCount(value: number, hasCoverage: boolean, pending: boolean) {
  if (pending && value === 0) return PENDING_COUNT;
  return hasCoverage || pending ? value.toLocaleString("ko-KR") : "—";
}

async function readTopSkills(profiles: DashboardProfiles["profiles"], days: number, signal: AbortSignal, catalogNames: Promise<ReadonlyMap<string, string>>, expire: () => void): Promise<SkillRanking> {
  try {
    const [usage, names] = await Promise.all([
      Promise.all(profiles.map(async ({ deviceId, sourceDomain }) => dashboardSkillUsageResultSchema.parse(await postDashboard(dashboardPaths.skillUsage, {
        profile: { deviceId, sourceDomain }, days, requestId: crypto.randomUUID(),
      }, signal)))),
      catalogNames,
    ]);
    const byKey = new Map<string, TopSkill>();
    for (const result of usage) for (const { skillUri, reads } of result.rows) {
      if (reads === 0) continue;
      const key = skillKey(skillUri);
      const row = byKey.get(key);
      if (row) row.reads += reads;
      else byKey.set(key, { key, reads, name: hostedSkillLabel(skillUri, names), ...(names.has(key) ? { privateId: key } : {}) });
    }
    const pending = usage.some(result => result.coverage === "pending_backfill");
    // Without a counted read, a source still being counted cannot confirm that there were none.
    if (pending && byKey.size === 0) return { kind: "pending" };
    return { kind: "ready", pending, omitted: usage.some(result => result.omitted === true), rows: [...byKey.values()].sort((a, b) => b.reads - a.reads || a.name.localeCompare(b.name)).slice(0, skillIcons.length) };
  } catch (error) {
    if (isMetricsUnauthorized(error) || isCatalogUnauthorized(error)) expire();
    return { kind: error instanceof VersionMetricsError && error.status === 403 ? "unavailable" : "failed" };
  }
}

async function readTotals(profiles: DashboardProfiles, days: number, window: ReturnType<typeof kstActivityWindow>,
    signal: AbortSignal, expire: () => void): Promise<Result> {
  const active = profiles.profiles.filter(item => item.availability !== "revoked");
  if (active.length === 0 && !profiles.devices.some(device => device.revokedAt === null)) return { kind: "disconnected" };
  const counting = await readCountingActivity(profiles, days, signal, window);
  const hasFullCoverage = (profiles: DashboardProfiles["profiles"], rows: readonly Overview[]) =>
    profiles.some(({ deviceId, sourceDomain }, index) => rows[index]!.sessions > 0 ||
      counting.coverageBySource.get(JSON.stringify([deviceId, sourceDomain])) !== false);
  const hasCountingCoverage = counting.results.some(({ result }) => result.hasCoverage);
  if (counting.hasPartial || (counting.results.length > 0 && active.some(source => source.availability === "awaiting-runtime"))) {
    const full = active.filter(profile => profile.availability === "ready");
    const sources = full.map(({ deviceId, sourceDomain }) => createCloudApi({ deviceId, sourceDomain }, { signal, onUnauthorized: expire }));
    try {
      const fullRows = await Promise.all(sources.map(source => source.overview(window, signal)));
      const totals = [...fullRows, ...counting.results.map(({ result }) => result)];
      return { kind: "mixed", searches: totals.reduce((sum, row) => sum + row.searches, 0),
        reads: totals.reduce((sum, row) => sum + row.reads, 0), historicalRevision: Math.max(0, ...fullRows.map(row => row.historicalRevision ?? 0)), pending: fullRows.some(row => row.pendingHistoricalActivity === true), hasCoverage: hasCountingCoverage || hasFullCoverage(full, fullRows), omitted: counting.omitted || active.some(source => source.availability === "awaiting-runtime") };
    } finally {
      for (const source of sources) source.dispose();
    }
  }
  if (!profiles.ingestEnabled || active.length === 0 || active.some(item => item.availability !== "ready")) {
    return { kind: "unavailable" };
  }
  const sources = active.map(({ deviceId, sourceDomain }) => createCloudApi({ deviceId, sourceDomain }, { signal, onUnauthorized: expire }));
  try {
    const catalogNames = readCatalog(signal).then(catalog => new Map(catalog.skills.map(skill => [skill.skillId as string, skill.name])));
    const [result, recentPages, top, names] = await Promise.all([
      Promise.all(sources.map(source => source.overview(window, signal))),
      Promise.all(sources.map(async (source, index) => {
        const { deviceId, sourceDomain } = active[index];
        const key = `${deviceId}:${sourceDomain}`.replaceAll("/", "_");
        const page = await source.sessionIndex.list({ activityWindow: window }, { limit: recentLimit }, signal);
        return page.sessions.map(session => ({ ...session, source: key }));
      })).catch(() => null),
      readTopSkills(active, days, signal, catalogNames, expire),
      catalogNames.catch(() => new Map<string, string>()),
    ]);
    const totals: Totals = { sessions: 0, searches: 0, reads: 0, searchWithoutRead: 0 };
    const incompleteDays = new Set(counting.results.flatMap(({ result }) => result.incompleteDays ?? []));
    // Older Workers can report omissions without identifying the affected dates.
    const unknownCoverage = counting.results.some(({ result }) => result.omitted && result.incompleteDays === undefined);
    const trend: TrendDay[] = Array.from({ length: days }, (_, day) => ({ date: window.fromMs + day * dayMs,
      counts: unknownCoverage || incompleteDays.has(day) ? null : { searches: 0, reads: 0 } }));
    for (const row of result) {
      for (const [key] of metrics) totals[key] += row[key];
      for (const day of row.trend) {
        const bucket = trend[day.day]?.counts;
        if (!bucket) continue;
        bucket.searches += day.searches;
        bucket.reads += day.reads;
      }
    }
    const recent = recentPages?.flat().sort((a, b) => b.lastEventMs - a.lastEventMs).slice(0, recentLimit) ?? null;
    for (const { result } of counting.results) {
      totals.searches += result.searches;
      totals.reads += result.reads;
    }
    return { kind: "ready", totals, trend, recent, top, names, omitted: counting.omitted, historicalRevision: Math.max(0, ...result.map(row => row.historicalRevision ?? 0)), pending: result.some(row => row.pendingHistoricalActivity === true), hasCoverage: hasCountingCoverage || hasFullCoverage(active, result),
      hasHistoricalCounts: counting.results.some(({ result }) => result.searches > 0 || result.reads > 0) };
  } finally {
    for (const source of sources) source.dispose();
  }
}

export function ActivityOverview({ signal, onUnauthorized }: { signal: AbortSignal; onUnauthorized: () => void }) {
  const [period, setPeriod] = useState<Period>("7");
  const [attempt, setAttempt] = useState(0);
  const [loaded, setLoaded] = useState<{ period: Period; attempt: number; result: Result; excluded: boolean; checkedAt: number; historicalUpdated: boolean }>();
  const current = loaded?.period === period && loaded.attempt === attempt ? loaded : undefined;
  const result = current?.result;
  useEffect(() => {
    const controller = new AbortController();
    const request = AbortSignal.any([signal, controller.signal]);
    const expire = () => { if (!request.aborted) onUnauthorized(); };
    let refresh: ReturnType<typeof setTimeout> | undefined;
    let lastResult: Result | undefined;
    const scheduleRefresh = (delay: number) => { refresh = setTimeout(load, delay); };
    let previousHistoricalRevision: number | undefined;
    let historicalUpdated = false;
    const update = (next: Result, excluded = false, checkedAt = Date.now()) => {
      if (next.kind === "ready" || next.kind === "mixed") {
        const revision = next.historicalRevision;
        if (!next.pending && previousHistoricalRevision !== undefined &&
            revision > previousHistoricalRevision) {
          historicalUpdated = true;
        }
        if (next.pending) historicalUpdated = false;
        if (!next.pending || previousHistoricalRevision === undefined) previousHistoricalRevision = revision;
      }
      lastResult = next;
      setLoaded({ period, attempt, result: next, excluded, checkedAt, historicalUpdated });
    };
    async function load() {
      if (request.aborted) return;
      try {
        const days = Number(period);
        const checkedAt = Date.now();
        const window = kstActivityWindow(checkedAt, days);
        const profiles = await readProfiles(request, window);
        const next = await readTotals(profiles, days, window, request, expire);
        if (request.aborted) return;
        update(next, profiles.revokedHistoricalActivity === true, checkedAt);
        if (profiles.ingestEnabled) {
          const pending = (next.kind === "ready" || next.kind === "mixed") && next.pending ||
            next.kind === "ready" && (next.top.kind === "pending" || next.top.kind === "ready" && next.top.pending);
          scheduleRefresh(pending ? 30_000 : 60_000);
        }
      } catch (error) {
        if (request.aborted) return;
        if (isUnauthorized(error) || isMetricsUnauthorized(error)) { expire(); return; }
        // A TypeError is a request that never reached the server, such as one sent while the device was waking up.
        if (error instanceof TypeError || (error instanceof ApiError || error instanceof DashboardRequestError || error instanceof VersionMetricsError) &&
            error.status >= 500 && error.status < 600) {
          // Keep a pending result visible, but never present stale counts as confirmed zero after a failed read.
          if (!((lastResult?.kind === "ready" || lastResult?.kind === "mixed") && lastResult.pending)) update({ kind: "failed" });
          scheduleRefresh(30_000);
          return;
        }
        update({ kind: isActivityDisabled(error) ? "disabled" : error instanceof ApiError && error.status === 403 ? "unavailable" : "failed" });
        // A device disconnected between two reads answers 403 once; the next read no longer asks for it.
        if (!isActivityDisabled(error)) scheduleRefresh(60_000);
      }
    }
    void load();
    return () => { clearTimeout(refresh); controller.abort(); };
  }, [signal, onUnauthorized, period, attempt]);
  const periodQuery = period === "7" ? "" : `period=${period}&`;
  const now = Date.now();
  return <section className="activity-overview" aria-labelledby="activity-overview-title">
    <div className="activity-overview__heading">
      <div className="activity-overview__hero"><img src="/dashboard-art/overview.png" alt="" /><h1 id="activity-overview-title">활동 개요</h1></div>
      <label className="activity-overview__period"><Icon name="calendar" size={24} /><select aria-label="기간 (한국 표준시)" value={period} onChange={event => {
        const next = event.currentTarget.value;
        if (next === "7" || next === "30" || next === "90") {
          setPeriod(next); setAttempt(value => value + 1);
        }
      }}>
        <option value="7">최근 7일</option><option value="30">최근 30일</option><option value="90">최근 90일</option>
      </select></label>
    </div>
    {result?.kind !== "mixed" && <dl className="activity-overview__metrics" aria-busy={result === undefined}>
      {metrics.map(([key, label]) => <div key={key}>
        <dt>{label}</dt><dd>{result?.kind === "ready" && result.pending
          ? formatCount(result.totals[key], result.hasCoverage, true)
          : result?.kind !== "ready" || !result.hasCoverage ? "—" : key !== "searchWithoutRead"
          ? result.totals[key].toLocaleString("ko-KR")
          : <a href={`/sessions/#/sessions?${periodQuery}noRead=1`} aria-label={`검색 후 읽기 없음 ${result.totals[key]}개: 세션 보기`}>{result.totals[key].toLocaleString("ko-KR")}</a>}</dd>
      </div>)}
    </dl>}
    {result?.kind === "mixed" && <dl className="activity-overview__metrics">
      <div><dt>스킬 검색</dt><dd>{formatCount(result.searches, result.hasCoverage, result.pending)}</dd></div>
      <div><dt>스킬 읽기</dt><dd>{formatCount(result.reads, result.hasCoverage, result.pending)}</dd></div>
    </dl>}
    <div className="activity-overview__status" role="status">
      {result === undefined && "활동 지표를 불러오는 중…"}
      {result?.kind === "disconnected" && <>연결된 기기가 없습니다. <a href="/connections/">연결 안내</a></>}
      {(result?.kind === "mixed" && result.omitted || result?.kind === "ready" && (result.omitted || result.top.kind === "ready" && result.top.omitted)) && OMITTED_NOTICE}
      {(result?.kind === "mixed" || result?.kind === "ready") && result.pending && <p className="note">이전 활동을 집계하는 중이라 표시된 건수가 달라질 수 있어요.</p>}
      {(result?.kind === "mixed" || result?.kind === "ready") && !result.pending && current && <>
        {current.historicalUpdated && <p className="note">이전 활동 집계가 반영됐어요.</p>}
        <p className="note">{formatWhen(current.checkedAt)} 조회 기준이에요. 이후 수신한 기록은 다음 조회에 반영돼요.</p>
      </>}
      {result?.kind === "unavailable" && "조회할 수 있는 활동 기록이 없습니다. 연결 및 활동 기록 권한을 확인하세요."}
      {current?.excluded && <p className="note">집계 제외: 연결을 해제한 기기의 미집계 과거 기록은 반영되지 않아요.</p>}
      {result?.kind === "disabled" && ACTIVITY_DISABLED_MESSAGE}
      {result?.kind === "failed" && <>활동 지표를 불러오지 못했습니다. <button type="button" onClick={() => setAttempt(value => value + 1)}>다시 시도</button></>}
    </div>
    {result?.kind === "ready" && result.hasCoverage && <div className="activity-overview__lower">
      <section className="activity-overview__panel" aria-labelledby="activity-trend-title">
        <h2 id="activity-trend-title">활동 추이</h2>
        {result.hasHistoricalCounts && <p className="note">이전 집계 전용 활동은 위 건수에 포함되며 이 그래프에는 표시되지 않습니다.</p>}
        {result.trend.every(({ counts }) => counts !== null && counts.searches + counts.reads === 0) ? <p className="note">{result.pending ? "이전 활동을 집계하는 중이라 그래프에 아직 표시할 기록이 없습니다." : "선택 기간에 그래프로 표시할 검색·읽기 기록이 없습니다."}</p>
          : <ActivityTrend trend={result.trend} />}
      </section>
      <section className="activity-overview__panel activity-overview__popular" aria-labelledby="activity-popular-title">
        <div className="activity-overview__heading"><h2 id="activity-popular-title"><a href="/skills/">많이 읽힌 스킬 <span aria-hidden="true">↗</span></a></h2><small>읽기</small></div>
        {result.top.kind === "failed" ? <p className="note">스킬 읽기 집계를 불러오지 못했습니다. <button type="button" onClick={() => setAttempt(value => value + 1)}>다시 시도</button></p>
          : result.top.kind === "pending" ? <p className="note" role="status">스킬 읽기 집계 준비 중입니다.</p>
          : result.top.kind === "unavailable" ? <p className="note">스킬 읽기 집계를 조회할 수 없습니다.</p>
          : result.top.kind === "ready" && (result.top.rows.length === 0 ? <p className="note">{result.pending ? PENDING_EMPTY_NOTICE : result.top.omitted ? EXPIRED_EMPTY_NOTICE : "선택 기간에 스킬 읽기 기록이 없습니다."}</p>
            : <>
              {result.top.pending && <p className="note" role="status">새 기록을 집계하는 중이라 순위가 바뀔 수 있습니다.</p>}
              <ul>{result.top.rows.map((skill, index) => <li key={skill.key}>
                <img src={skillIcons[index]} alt="" />
                {skill.privateId ? <a href={`/skills/?skill=${encodeURIComponent(skill.privateId)}`}>{skill.name}</a> : <span>{skill.name}</span>}
                <span>{skill.reads.toLocaleString("ko-KR")}</span>
              </li>)}</ul>
            </>)}
      </section>
      <section className="activity-overview__panel activity-overview__recent" aria-labelledby="activity-recent-title">
        <div className="activity-overview__heading">
          <h2 id="activity-recent-title">최근 세션</h2>
          <a href={`/sessions/#/sessions${period === "7" ? "" : `?period=${period}`}`}>전체 보기 ↗</a>
        </div>
        {result.recent === null ? <p className="note">최근 세션을 불러오지 못했습니다. <button type="button" onClick={() => setAttempt(value => value + 1)}>다시 시도</button></p>
          : result.recent.length === 0 ? <p className="note">{result.pending ? PENDING_EMPTY_NOTICE : "선택 기간에 세션이 없습니다."}</p>
          : <ul>{result.recent.map(session => {
            const skillId = session.skills[0]?.skillId;
            return <li key={JSON.stringify([session.source, session.sessionId])}>
            <a href={`/sessions/#/sessions?${periodQuery}peek=${encodeURIComponent(`${session.source}/${session.sessionId}`)}`}>
              <strong>{runtimeLabel(session.runtime)}</strong>
              <span className="activity-overview__session-meta">{skillId === undefined
                ? <span className="activity-overview__session-skill" title="읽은 스킬 없음" aria-label="읽은 스킬 없음">—</span>
                : <span className="activity-overview__session-skill">{hostedSkillLabel(skillId, result.names)}</span>}<time dateTime={new Date(session.lastEventMs).toISOString()} title={formatWhen(session.lastEventMs)}>{formatRelative(session.lastEventMs, now)}</time></span><span className="activity-overview__recent-arrow" aria-hidden="true">›</span>
            </a>
            <span className="activity-overview__recent-icon" aria-hidden="true">
              <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5"><path d="M4 5h16v14H4zM7 9l3 3-3 3m5 0h4"/></svg>
            </span>
          </li>; })}</ul>}
      </section>
    </div>}
  </section>;
}

function ActivityTrend({ trend }: { trend: TrendDay[] }) {
  const peak = Math.max(1, ...trend.flatMap(({ counts }) => counts ? [counts.searches, counts.reads] : []));
  const step = Math.ceil(peak / 4);
  const tickCount = Math.ceil(peak / step);
  const ticks = Array.from({ length: tickCount + 1 }, (_, level) => level * step);
  const unit = tickCount * step;
  const left = 5;
  const right = 97;
  const bottom = 100;
  const x = (index: number) => left + (right - left) * (index + .5) / trend.length;
  const y = (value: number) => bottom - 95 * value / unit;
  const series = (["searches", "reads"] as const).map(key => {
    const runs: { x: number; y: number }[][] = [];
    trend.forEach(({ counts }, index) => {
      if (!counts) return;
      if (!trend[index - 1]?.counts) runs.push([]);
      runs.at(-1)!.push({ x: x(index), y: y(counts[key]) });
    });
    const paths = runs.filter(points => points.length > 1).map(points => {
      // Horizontal control handles keep the curve between adjacent measured values.
      const line = points.map((p, i) => {
        const prev = points[i - 1];
        if (!prev) return `M ${p.x} ${p.y}`;
        const middle = (prev.x + p.x) / 2;
        return `C ${middle} ${prev.y}, ${middle} ${p.y}, ${p.x} ${p.y}`;
      }).join(" ");
      return { line, area: `${line} L ${points.at(-1)!.x} ${bottom} H ${points[0]!.x} Z` };
    });
    return { key, points: runs.filter(run => trend.length <= 7 || run.length === 1).flat(), paths };
  });
  const labels = trend.map((day, index) => ({ ...day, index }))
    .filter(({ index }) => index % Math.ceil(trend.length / 7) === 0 || index === trend.length - 1);
  return <div className="activity-overview__chart">
    <p className="activity-overview__legend"><span>검색</span><span>읽기</span></p>
    {trend.some(day => day.counts === null) && <p className="note">그래프의 빈 구간과 표의 —는 집계할 수 없는 날짜입니다.</p>}
    <div className="activity-overview__plot" aria-hidden="true">
      <svg viewBox="0 0 100 105" preserveAspectRatio="none">
        {ticks.map(tick => <line key={tick} x1={left} x2={right} y1={y(tick)} y2={y(tick)} />)}
        {series.flatMap(({ key, paths }) => paths.map(({ area }, i) => <path key={`${key}-${i}`} className={`trend-area trend-${key}`} d={area} />))}
        {series.flatMap(({ key, paths }) => paths.map(({ line }, i) => <path key={`${key}-${i}`} className={`trend-line trend-${key}`} d={line} vectorEffect="non-scaling-stroke" />))}
      </svg>
      {series.flatMap(({ key, points }) => points.map((point, index) =>
        <span key={`${key}-${index}`} className={`trend-point trend-${key}`} style={{ left: `${point.x}%`, top: `${point.y / 1.05}%` }} />))}
      {ticks.map(tick => <span key={tick} className="trend-value" style={{ top: `${y(tick) / 1.05}%` }}>{tick}</span>)}
      {labels.map(({ index, date }) => <span key={date} className="trend-date" style={{ left: `${x(index)}%` }}>{dayFormat.format(date).replace(/\s/g, "").replace(/\.$/, "")}</span>)}
    </div>
    <details className="activity-overview__chart-data"><summary aria-label="일별 활동 수 보기">표 보기</summary>
      <table><thead><tr><th scope="col">날짜</th><th scope="col">스킬 검색</th><th scope="col">스킬 읽기</th></tr></thead>
        <tbody>{trend.map(day => <tr key={day.date}><th scope="row">{dayFormat.format(day.date)}</th><td>{day.counts?.searches ?? "—"}</td><td>{day.counts?.reads ?? "—"}</td></tr>)}</tbody>
      </table>
    </details>
  </div>;
}
