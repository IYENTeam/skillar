import { useEffect, useState } from "react";
import { dashboardPaths, dashboardSkillUsageResultSchema, type DashboardProfiles } from "../../../shared/dist/activity-dashboard.js";
import { skillKey, hostedSkillLabel } from "../../../local/dashboard/state";
import { readCatalog, isUnauthorized as isCatalogUnauthorized } from "../skills/api";
import { postDashboard, isMetricsUnauthorized, VersionMetricsError } from "../skills/version-metrics";
import { ApiError } from "../../../local/dashboard/api";
import { createCloudApi, type CloudApi } from "../../../local/dashboard/cloud";
import { KST_TIME_ZONE, kstActivityWindow } from "../../../local/dashboard/time";
import { formatWhen, shortId } from "./status";
import { isUnauthorized, readProfiles } from "./api";
import "./activity-overview.css";

const metrics = [
  ["sessions", "세션"], ["searches", "스킬 검색"],
  ["reads", "스킬 읽기"], ["searchWithoutRead", "검색 후 읽기 없음"],
] as const;
type Overview = Awaited<ReturnType<CloudApi["overview"]>>;
type Totals = { -readonly [Key in typeof metrics[number][0]]: Overview[Key] };
type TrendDay = { date: number; searches: number; reads: number };
type RecentSession = { source: string; sessionId: string; lastEventMs: number; runtime: string | null };
type TopSkill = { key: string; name: string; reads: number; privateId?: string };
type SkillRanking = { kind: "ready"; rows: TopSkill[] } | { kind: "unavailable" | "failed" };
type Result = { kind: "ready"; totals: Totals; trend: TrendDay[]; recent: RecentSession[] | null; top: SkillRanking }
  | { kind: "disconnected" | "unavailable" | "failed" };
const recentLimit = 5;
const dayMs = 86_400_000;
const dayFormat = new Intl.DateTimeFormat("ko-KR", { month: "numeric", day: "numeric", timeZone: KST_TIME_ZONE });
type Period = "7" | "30" | "90";

async function readTopSkills(profiles: DashboardProfiles["profiles"], days: number, signal: AbortSignal, expire: () => void): Promise<SkillRanking> {
  try {
    const [usage, catalog] = await Promise.all([
      Promise.all(profiles.map(async ({ deviceId, sourceDomain }) => dashboardSkillUsageResultSchema.parse(await postDashboard(dashboardPaths.skillUsage, {
        profile: { deviceId, sourceDomain }, days, requestId: crypto.randomUUID(),
      }, signal)))),
      readCatalog(signal),
    ]);
    if (usage.some(result => result.coverage === "pending_backfill")) return { kind: "unavailable" };
    const names = new Map(catalog.skills.map(skill => [skill.skillId as string, skill.name]));
    const byKey = new Map<string, TopSkill>();
    for (const result of usage) for (const { skillUri, reads } of result.rows) {
      if (reads === 0) continue;
      const key = skillKey(skillUri);
      const row = byKey.get(key);
      if (row) row.reads += reads;
      else byKey.set(key, { key, reads, name: hostedSkillLabel(skillUri, names), ...(names.has(key) ? { privateId: key } : {}) });
    }
    return { kind: "ready", rows: [...byKey.values()].sort((a, b) => b.reads - a.reads || a.name.localeCompare(b.name)).slice(0, 5) };
  } catch (error) {
    if (isMetricsUnauthorized(error) || isCatalogUnauthorized(error)) expire();
    return { kind: error instanceof VersionMetricsError && error.status === 403 ? "unavailable" : "failed" };
  }
}

async function readTotals(profiles: DashboardProfiles, days: number, signal: AbortSignal, expire: () => void): Promise<Result> {
  const active = profiles.profiles.filter(item => item.availability !== "revoked");
  if (active.length === 0 && !profiles.devices.some(device => device.revokedAt === null)) return { kind: "disconnected" };
  if (!profiles.ingestEnabled || active.length === 0 || active.some(item => item.availability !== "ready")) {
    return { kind: "unavailable" };
  }
  const window = kstActivityWindow(Date.now(), days);
  const sources = active.map(({ deviceId, sourceDomain }) => createCloudApi({ deviceId, sourceDomain }, { signal, onUnauthorized: expire }));
  try {
    const [result, recentPages, top] = await Promise.all([
      Promise.all(sources.map(source => source.overview(window, signal))),
      Promise.all(sources.map(async (source, index) => {
        const { deviceId, sourceDomain } = active[index];
        const key = `${deviceId}:${sourceDomain}`.replaceAll("/", "_");
        const page = await source.sessionIndex.list({ activityWindow: window }, { limit: recentLimit }, signal);
        return page.sessions.map(session => ({ ...session, source: key }));
      })).catch(() => null),
      readTopSkills(active, days, signal, expire),
    ]);
    const totals: Totals = { sessions: 0, searches: 0, reads: 0, searchWithoutRead: 0 };
    const trend = Array.from({ length: days }, (_, day) => ({ date: window.fromMs + day * dayMs, searches: 0, reads: 0 }));
    for (const row of result) {
      for (const [key] of metrics) totals[key] += row[key];
      for (const day of row.trend) {
        const bucket = trend[day.day];
        if (bucket === undefined) continue;
        bucket.searches += day.searches;
        bucket.reads += day.reads;
      }
    }
    const recent = recentPages?.flat().sort((a, b) => b.lastEventMs - a.lastEventMs).slice(0, recentLimit) ?? null;
    return { kind: "ready", totals, trend, recent, top };
  } finally {
    for (const source of sources) source.dispose();
  }
}

export function ActivityOverview({ signal, onUnauthorized }: { signal: AbortSignal; onUnauthorized: () => void }) {
  const [period, setPeriod] = useState<Period>("7");
  const [attempt, setAttempt] = useState(0);
  const [loaded, setLoaded] = useState<{ period: Period; attempt: number; result: Result }>();
  const result = loaded?.period === period && loaded.attempt === attempt ? loaded.result : undefined;
  useEffect(() => {
    const controller = new AbortController();
    const request = AbortSignal.any([signal, controller.signal]);
    const expire = () => { if (!request.aborted) onUnauthorized(); };
    const update = (next: Result) => { if (!request.aborted) setLoaded({ period, attempt, result: next }); };
    readProfiles(request).then(profiles => readTotals(profiles, Number(period), request, expire)).then(update, error => {
      if (request.aborted) return;
      if (isUnauthorized(error)) { expire(); return; }
      update({ kind: error instanceof ApiError && error.status === 403 ? "unavailable" : "failed" });
    });
    return () => controller.abort();
  }, [signal, onUnauthorized, period, attempt]);
  const periodQuery = period === "7" ? "" : `period=${period}&`;
  return <section className="activity-overview" aria-labelledby="activity-overview-title">
    <div className="activity-overview__heading">
      <h2 id="activity-overview-title">활동 개요</h2>
      <label>기간 <select value={period} onChange={event => {
        const next = event.currentTarget.value;
        if (next === "7" || next === "30" || next === "90") {
          setPeriod(next); setAttempt(value => value + 1);
        }
      }}>
        <option value="7">최근 7일</option><option value="30">최근 30일</option><option value="90">최근 90일</option>
      </select></label>
    </div>
    <dl className="activity-overview__metrics" aria-busy={result === undefined}>
      {metrics.map(([key, label]) => <div key={key}>
        <dt>{label}</dt><dd>{result?.kind !== "ready" ? "—" : key !== "searchWithoutRead"
          ? result.totals[key].toLocaleString("ko-KR")
          : <a href={`/sessions/#/sessions?${periodQuery}noRead=1`} aria-label={`검색 후 읽기 없음 ${result.totals[key]}개: 세션 보기`}>{result.totals[key].toLocaleString("ko-KR")}</a>}</dd>
      </div>)}
    </dl>
    <div className="activity-overview__status" role="status">
      {result === undefined && "활동 지표를 불러오는 중…"}
      {result?.kind === "disconnected" && <>연결된 기기가 없습니다. <a href="/connections/">연결 안내</a></>}
      {result?.kind === "unavailable" && "조회할 수 있는 활동 기록이 없습니다. 연결 및 활동 기록 권한을 확인하세요."}
      {result?.kind === "failed" && <>활동 지표를 불러오지 못했습니다. <button type="button" onClick={() => setAttempt(value => value + 1)}>다시 시도</button></>}
    </div>
    <p className="note">시간대: 한국 표준시 (KST)</p>
    {result?.kind === "ready" && <div className="activity-overview__lower">
      <section className="activity-overview__panel" aria-labelledby="activity-trend-title">
        <h3 id="activity-trend-title">활동 추이</h3>
        {result.totals.searches + result.totals.reads === 0 ? <p className="note">선택 기간에 검색·읽기 기록이 없습니다.</p>
          : <ActivityTrend trend={result.trend} />}
      </section>
      <section className="activity-overview__panel" aria-labelledby="activity-popular-title">
        <h3 id="activity-popular-title"><a href="/skills/">많이 읽힌 스킬 <span aria-hidden="true">↗</span></a></h3>
        {result.top.kind === "failed" ? <p className="note">스킬 읽기 집계를 불러오지 못했습니다. <button type="button" onClick={() => setAttempt(value => value + 1)}>다시 시도</button></p>
          : result.top.kind === "unavailable" ? <p className="note">스킬 읽기 집계를 조회할 수 없습니다.</p>
          : result.top.kind === "ready" && (result.top.rows.length === 0 ? <p className="note">선택 기간에 스킬 읽기 기록이 없습니다.</p>
            : <ul>{result.top.rows.map(skill => <li key={skill.key}>
              {skill.privateId ? <a href={`/skills/?skill=${encodeURIComponent(skill.privateId)}`}>{skill.name}</a> : <span>{skill.name}</span>}
              <span>{skill.reads.toLocaleString("ko-KR")} 읽기</span>
            </li>)}</ul>)}
      </section>
      <section className="activity-overview__panel activity-overview__recent" aria-labelledby="activity-recent-title">
        <div className="activity-overview__heading">
          <h3 id="activity-recent-title">최근 세션</h3>
          <a href={`/sessions/#/sessions${period === "7" ? "" : `?period=${period}`}`}>세션 전체 보기</a>
        </div>
        {result.recent === null ? <p className="note">최근 세션을 불러오지 못했습니다. <button type="button" onClick={() => setAttempt(value => value + 1)}>다시 시도</button></p>
          : result.recent.length === 0 ? <p className="note">선택 기간에 세션이 없습니다.</p>
          : <ul>{result.recent.map(session => <li key={JSON.stringify([session.source, session.sessionId])}>
            <a href={`/sessions/#/sessions?${periodQuery}peek=${encodeURIComponent(`${session.source}/${session.sessionId}`)}`}>
              {session.runtime ?? "실행 환경 미제공"} · <code>{shortId(session.sessionId)}</code>
            </a>
            <time dateTime={new Date(session.lastEventMs).toISOString()}>{formatWhen(session.lastEventMs)}</time>
          </li>)}</ul>}
      </section>
    </div>}
  </section>;
}

function ActivityTrend({ trend }: { trend: TrendDay[] }) {
  const peak = Math.max(1, ...trend.flatMap(day => [day.searches, day.reads]));
  return <>
    <p className="activity-overview__legend"><span>스킬 검색</span><span>스킬 읽기</span></p>
    <div className="activity-overview__bars" aria-hidden="true">{trend.map(day => <div key={day.date}>
      <span style={{ height: `${day.searches / peak * 100}%` }} />
      <span style={{ height: `${day.reads / peak * 100}%` }} />
    </div>)}</div>
    <div className="activity-overview__axis" aria-hidden="true"><span>{dayFormat.format(trend[0].date)}</span><span>{dayFormat.format(trend[trend.length - 1].date)}</span></div>
    <details><summary>일별 활동 수 보기</summary>
      <table><thead><tr><th scope="col">날짜</th><th scope="col">스킬 검색</th><th scope="col">스킬 읽기</th></tr></thead>
        <tbody>{trend.map(day => <tr key={day.date}><th scope="row">{dayFormat.format(day.date)}</th><td>{day.searches}</td><td>{day.reads}</td></tr>)}</tbody>
      </table>
    </details>
  </>;
}
