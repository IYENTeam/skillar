import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { dashboardPaths, dashboardSkillUsageResultSchema, type DashboardProfiles } from "../../../shared/dist/activity-dashboard.js";
import { skillKey, hostedSkillLabel } from "../../../local/dashboard/state";
import { readCatalog, takePrimedCatalog, isUnauthorized as isCatalogUnauthorized } from "../skills/api";
import { EXPIRED_EMPTY_NOTICE, OMITTED_NOTICE } from "../skills/activity-filters";
import { retentionCopy } from "../../../shared/dist/report-retention.js";
import { postDashboard, isMetricsUnauthorized, VersionMetricsError } from "../skills/version-metrics";
import { ApiError } from "../../../local/dashboard/api";
import { createCloudApi, type CloudApi } from "../../../local/dashboard/cloud";
import { KST_TIME_ZONE, kstActivityWindow } from "../../../local/dashboard/time";
import { formatWhen } from "./status";
import { ACTIVITY_DISABLED_MESSAGE, DashboardRequestError, isActivityDisabled, isUnauthorized, readProfiles } from "./api";
import { formatRelative } from "../time";
import { agentOf, knownAgent, type Agent } from "../agents";
import { AgentLink, AgentTile } from "../kit/agent-tile";
import { KitIcon, StateBox } from "../kit/parts";
import { reducedMotion, tokenMs, useWires, Wires } from "../kit/wires";
import { batchedFetch } from "./batch";
import { countingDevices, readCountingActivity } from "./counting-activity";
import "./activity-overview.css";

const metrics = [
  ["sessions", "세션"], ["searches", "스킬 검색"],
  ["reads", "스킬 읽기"], ["searchWithoutRead", "검색 후 읽기 없음"],
] as const;
type Overview = Awaited<ReturnType<CloudApi["overview"]>>;
type Totals = { -readonly [Key in typeof metrics[number][0]]: Overview[Key] };
type TrendDay = { date: number; counts: { searches: number; reads: number } | null };
type RecentSession = { source: string; sessionId: string; lastEventMs: number; runtime: string | null; skills: readonly { skillId: string }[] };
type TopSkill = { key: string; name: string; description: string; reads: number; agents: Map<string, Agent>; privateId?: string };
type Catalog = ReadonlyMap<string, { name: string; description: string }>;
const sessionKey = (session: RecentSession) => JSON.stringify([session.source, session.sessionId]);
type SkillRanking = { kind: "ready"; rows: TopSkill[]; omitted: boolean; pending: boolean; skillsPending: boolean } | { kind: "unavailable" | "pending" | "failed" };
type Result = { kind: "ready"; waiting: boolean; totals: Totals; trend: TrendDay[]; recent: RecentSession[] | null; top: SkillRanking; names: ReadonlyMap<string, string>; expired: boolean; omitted: boolean; hasCoverage: boolean; pending: boolean; historicalRevision: number; hasHistoricalCounts: boolean }
  | { kind: "mixed"; waiting: boolean; searches: number; reads: number; expired: boolean; omitted: boolean; hasCoverage: boolean; pending: boolean; historicalRevision: number }
  | { kind: "disconnected" | "unavailable" | "disabled" | "failed" };
const recentLimit = 3;
const topLimit = 3;
const dayMs = 86_400_000;
const dayFormat = new Intl.DateTimeFormat("ko-KR", { month: "numeric", day: "numeric", timeZone: KST_TIME_ZONE });
type Period = "7" | "30" | "90";
const PENDING_COUNT = "집계 중";
const WAITING_NOTICE = "일부 기록은 아직 반영 전이에요. 반영되면 자동으로 더해져요.";
const PENDING_EMPTY_NOTICE = "이전 활동을 집계하는 중이라 아직 표시할 기록이 없습니다.";

/** Pending historical activity means a zero is not yet confirmed; nonzero values are shown as partial totals. */
function formatCount(value: number, hasCoverage: boolean, pending: boolean) {
  if (pending && value === 0) return PENDING_COUNT;
  return hasCoverage || pending ? value.toLocaleString("ko-KR") : "—";
}

const namesOf = (catalog: Catalog): ReadonlyMap<string, string> => new Map([...catalog].map(([key, skill]) => [key, skill.name]));

async function readTopSkills(profiles: DashboardProfiles["profiles"], days: number, signal: AbortSignal, catalogRead: Promise<Catalog>, expire: () => void): Promise<SkillRanking> {
  try {
    // When both fail, the card reports the usage read: the order the answers arrive in must not choose the words.
    catalogRead.catch(() => undefined);
    const usage = await Promise.all(profiles.map(async ({ deviceId, sourceDomain }) => dashboardSkillUsageResultSchema.parse(await postDashboard(dashboardPaths.skillUsage, {
      profile: { deviceId, sourceDomain }, days, requestId: crypto.randomUUID(),
    }, signal, batchedFetch))));
    const catalog = await catalogRead;
    const names = namesOf(catalog);
    const byKey = new Map<string, TopSkill>();
    for (const result of usage) for (const { skillUri, agent: recorded, reads } of result.rows) {
      if (reads === 0) continue;
      const key = skillKey(skillUri);
      const row = byKey.get(key);
      const agent = agentOf(recorded);
      if (row) { row.reads += reads; row.agents.set(agent.id, agent); }
      else byKey.set(key, { key, reads, name: hostedSkillLabel(skillUri, names), description: catalog.get(key)?.description ?? "",
        agents: new Map([[agent.id, agent]]), ...(names.has(key) ? { privateId: key } : {}) });
    }
    const pending = usage.some(result => result.coverage === "pending_backfill");
    // Without a counted read, a source still being counted cannot confirm that there were none.
    if (pending && byKey.size === 0) return { kind: "pending" };
    return { kind: "ready", pending, skillsPending: usage.some(result => result.skillsPending === true), omitted: usage.some(result => result.omitted === true), rows: [...byKey.values()].sort((a, b) => b.reads - a.reads || a.name.localeCompare(b.name)).slice(0, topLimit) };
  } catch (error) {
    if (isMetricsUnauthorized(error) || isCatalogUnauthorized(error)) expire();
    return { kind: error instanceof VersionMetricsError && error.status === 403 ? "unavailable" : "failed" };
  }
}

type CountingRead = Awaited<ReturnType<typeof readCountingActivity>>;

async function readTotals(profiles: DashboardProfiles, days: number, window: ReturnType<typeof kstActivityWindow>,
    signal: AbortSignal, expire: () => void): Promise<Result> {
  // Taken by the first read whichever way it goes, so a later one never shows the catalog from when the screen opened.
  const primedCatalog = takePrimedCatalog();
  const active = profiles.profiles.filter(item => item.availability !== "revoked");
  if (active.length === 0 && !profiles.devices.some(device => device.revokedAt === null)) return { kind: "disconnected" };
  const countingRead = readCountingActivity(profiles, days, signal, window);
  countingRead.catch(() => undefined);
  // A source that cannot be read in full is left out; it must not hide what the others have recorded.
  const full = active.filter(profile => profile.availability === "ready");
  const waiting = active.some(source => source.availability === "awaiting-runtime");
  // Only a partial source, or nothing but sources still to arrive, changes which reads follow, so only then are the counts waited for first.
  const early = countingDevices(profiles).hasPartial || (waiting && full.length === 0) ? await countingRead : null;
  const hasFullCoverage = (profiles: DashboardProfiles["profiles"], rows: readonly Overview[], counting: CountingRead) =>
    profiles.some(({ deviceId, sourceDomain }, index) => rows[index]!.sessions > 0 ||
      counting.coverageBySource.get(JSON.stringify([deviceId, sourceDomain])) !== false);
  const covered = (counting: CountingRead) => counting.results.some(({ result }) => result.hasCoverage);
  if (early !== null && (early.hasPartial || (early.results.length > 0 && waiting && full.length === 0))) {
    const counting = early;
    const sources = full.map(({ deviceId, sourceDomain }) => createCloudApi({ deviceId, sourceDomain }, { signal, onUnauthorized: expire, fetch: batchedFetch }));
    try {
      const fullRows = await Promise.all(sources.map(source => source.overview(window, signal)));
      const totals = [...fullRows, ...counting.results.map(({ result }) => result)];
      return { kind: "mixed", searches: totals.reduce((sum, row) => sum + row.searches, 0),
        reads: totals.reduce((sum, row) => sum + row.reads, 0), historicalRevision: Math.max(0, ...fullRows.map(row => row.historicalRevision ?? 0)), pending: fullRows.some(row => row.pendingHistoricalActivity === true), hasCoverage: covered(counting) || hasFullCoverage(full, fullRows, counting), omitted: counting.omitted, waiting, expired: fullRows.some(row => row.expired === true) };
    } finally {
      for (const source of sources) source.dispose();
    }
  }
  if (!profiles.ingestEnabled || full.length === 0) {
    return { kind: "unavailable" };
  }
  const sources = full.map(({ deviceId, sourceDomain }) => createCloudApi({ deviceId, sourceDomain }, { signal, onUnauthorized: expire, fetch: batchedFetch }));
  try {
    const catalogRead: Promise<Catalog> = (primedCatalog ?? readCatalog(signal)).then(catalog => new Map(catalog.skills.map(skill => [skill.skillId as string, skill])));
    const reads = Promise.all([
      Promise.all(sources.map(source => source.overview(window, signal))),
      Promise.all(sources.map(async (source, index) => {
        const { deviceId, sourceDomain } = full[index];
        const key = `${deviceId}:${sourceDomain}`.replaceAll("/", "_");
        const page = await source.sessionIndex.list({ activityWindow: window }, { limit: recentLimit }, signal);
        return page.sessions.map(session => ({ ...session, source: key }));
      })).catch(() => null),
      readTopSkills(full, days, signal, catalogRead, expire),
      catalogRead.then(namesOf).catch(() => new Map<string, string>()),
    ]);
    reads.catch(() => undefined);
    // A failed count is reported first, as when it was read before everything else.
    const counting = await countingRead;
    const [result, recentPages, top, names] = await reads;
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
    return { kind: "ready", totals, trend, recent, top, names, expired: result.some(row => row.expired === true), omitted: counting.omitted, historicalRevision: Math.max(0, ...result.map(row => row.historicalRevision ?? 0)), pending: result.some(row => row.pendingHistoricalActivity === true), hasCoverage: covered(counting) || hasFullCoverage(full, result, counting), waiting,
      hasHistoricalCounts: counting.results.some(({ result }) => result.searches > 0 || result.reads > 0) };
  } finally {
    for (const source of sources) source.dispose();
  }
}

export function ActivityOverview({ signal, onUnauthorized }: { signal: AbortSignal; onUnauthorized: () => void }) {
  const [period, setPeriod] = useState<Period>("7");
  const [attempt, setAttempt] = useState(0);
  const [loaded, setLoaded] = useState<{ period: Period; attempt: number; result: Result; excluded: boolean; checkedAt: number; historicalUpdated: boolean; arrived: ReadonlySet<string> }>();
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
      // Only sessions that were not in the previous read of the same period count as just arrived.
      const known = lastResult?.kind === "ready" && lastResult.recent !== null ? new Set(lastResult.recent.map(sessionKey)) : null;
      const arrived = new Set(known !== null && next.kind === "ready" ? (next.recent ?? []).map(sessionKey).filter(key => !known.has(key)) : []);
      lastResult = next;
      setLoaded({ period, attempt, result: next, excluded, checkedAt, historicalUpdated, arrived });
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
  const retry = () => setAttempt(value => value + 1);
  const notices = result !== undefined && current !== undefined && <>
    {(result.kind === "mixed" && result.omitted || result.kind === "ready" && (result.omitted || result.top.kind === "ready" && result.top.omitted)) && <p>{OMITTED_NOTICE}</p>}
    {(result.kind === "mixed" || result.kind === "ready") && result.expired && <p>{retentionCopy.partial}</p>}
    {(result.kind === "mixed" || result.kind === "ready") && (result.pending
      ? <p>이전 활동을 집계하는 중이라 표시된 건수가 달라질 수 있어요.</p> : <>
        {current.historicalUpdated && <p>이전 활동 집계가 반영됐어요.</p>}
        <p>{formatWhen(current.checkedAt)} 조회 기준이에요. 이후 수신한 기록은 다음 조회에 반영돼요.</p>
      </>)}
    {(result.kind === "mixed" || result.kind === "ready") && result.waiting && <p>{WAITING_NOTICE}</p>}
    {current.excluded && <p>집계 제외: 연결을 해제한 기기의 미집계 과거 기록은 반영되지 않아요.</p>}
  </>;
  return <section className="activity-overview kit" aria-labelledby="activity-overview-title">
    <div className="k-heading">
      <h1 id="activity-overview-title">활동 개요</h1>
      {result?.kind !== "disconnected" && <label className="k-select"><select aria-label="기간 (한국 표준시)" value={period} onChange={event => {
        const next = event.currentTarget.value;
        if (next === "7" || next === "30" || next === "90") {
          setPeriod(next); setAttempt(value => value + 1);
        }
      }}>
        <option value="7">최근 7일</option><option value="30">최근 30일</option><option value="90">최근 90일</option>
      </select></label>}
    </div>
    {result === undefined ? <StateBox busy>활동 지표를 불러오는 중…</StateBox>
      : result.kind === "disconnected" ? <FirstConnection />
      : result.kind === "disabled" ? <StateBox>{ACTIVITY_DISABLED_MESSAGE}</StateBox>
      : result.kind === "unavailable" ? <StateBox>조회할 수 있는 활동 기록이 없습니다. 연결 및 활동 기록 권한을 확인하세요.</StateBox>
      : result.kind === "failed" ? <StateBox action={<button type="button" className="k-ctl" onClick={retry}>다시 시도</button>}>활동 지표를 불러오지 못했습니다.</StateBox>
      : result.kind === "ready" && result.hasCoverage && <ReadStage key={period} result={result} arrived={current?.arrived ?? new Set()} period={period} periodQuery={periodQuery} now={now} onRetry={retry} />}
    {result !== undefined && result.kind !== "disconnected" && result.kind !== "disabled" && <div className="activity-overview__strip" data-alone={!(result.kind === "ready" && result.hasCoverage) || undefined}>
      {result.kind === "mixed" ? <dl className="activity-overview__metrics k-box">
        <div><dt>스킬 검색</dt><dd>{formatCount(result.searches, result.hasCoverage, result.pending)}</dd></div>
        <div><dt>스킬 읽기</dt><dd>{formatCount(result.reads, result.hasCoverage, result.pending)}</dd></div>
      </dl> : <dl className="activity-overview__metrics k-box">
        {metrics.map(([key, label]) => <div key={key}>
          <dt>{label}</dt><dd>{result.kind === "ready" && result.pending
            ? formatCount(result.totals[key], result.hasCoverage, true)
            : result.kind !== "ready" || !result.hasCoverage ? "—" : key !== "searchWithoutRead"
            ? result.totals[key].toLocaleString("ko-KR")
            : <a href={`/sessions/#/sessions?${periodQuery}noRead=1`} aria-label={`검색 후 읽기 없음 ${result.totals[key]}개: 세션 보기`}>{result.totals[key].toLocaleString("ko-KR")}<KitIcon name="right" /></a>}</dd>
        </div>)}
      </dl>}
      {result.kind === "ready" && result.hasCoverage && <ActivityTrend trend={result.trend}
        empty={result.trend.every(({ counts }) => counts !== null && counts.searches + counts.reads === 0)
          ? result.pending ? "이전 활동을 집계하는 중이라 그래프에 아직 표시할 기록이 없습니다." : "선택 기간에 그래프로 표시할 검색·읽기 기록이 없습니다." : null}
        historical={result.hasHistoricalCounts} />}
    </div>}
    <div className="activity-overview__status" role="status">{notices}</div>
  </section>;
}

/** An account without any connected device: every line is dashed because nothing is connected yet. */
function FirstConnection() {
  return <div className="k-first">
    <div className="k-first__agents">{(["claude", "codex", "cursor"] as const).map(kind => {
      const agent = knownAgent(kind);
      return <a key={kind} className="k-first__agent" href={agent.href ?? "/connections/"} aria-label={`${agent.name} 연결하기`}>
        <AgentTile agent={agent} /><span>{agent.name}</span></a>;
    })}</div>
    <svg className="k-first__wires" viewBox="0 0 100 300" preserveAspectRatio="none" aria-hidden="true"><path d="M0 50C60 50 40 150 100 150M0 150H100M0 250C60 250 40 150 100 150" vectorEffect="non-scaling-stroke" /></svg>
    <section className="k-box k-first__start" role="status">
      <img src="/dashboard-art/brand.png" width="92" height="27" alt="skillar." />
      <h2>쓰는 에이전트를 연결해 보세요</h2>
      <p>아직 연결된 기기가 없어요. 에이전트 연결과 활동 기록 동의는 따로예요.</p>
      <a className="k-primary" href="/connections/">연결하기</a>
    </section>
  </div>;
}

/** Agents on the left, the skills they read in the middle, recent sessions on the right. */
function ReadStage({ result, arrived, period, periodQuery, now, onRetry }: {
  result: Extract<Result, { kind: "ready" }>; arrived: ReadonlySet<string>; period: Period; periodQuery: string; now: number; onRetry: () => void;
}) {
  const stage = useRef<HTMLDivElement>(null);
  const skills = result.top.kind === "ready" ? result.top.rows : [];
  // Whoever read, and whoever only held a session in the period: connected, but with no line.
  const agents = [...new Map([...skills.flatMap(skill => [...skill.agents]),
    ...(result.recent ?? []).map(session => agentOf(session.runtime)).filter(agent => agent.id !== "unknown").map(agent => [agent.id, agent] as const)]).values()];
  const newest = result.recent?.find(session => arrived.has(sessionKey(session)));
  const newestSkill = newest?.skills.map(({ skillId }) => skillKey(skillId)).find(key => skills.some(skill => skill.key === key));
  const newestAgent = newest === undefined ? undefined : agentOf(newest.runtime).id;
  const landing = newestSkill !== undefined && newestAgent !== undefined && skills.some(skill => skill.key === newestSkill && skill.agents.has(newestAgent))
    ? { skill: newestSkill, agent: newestAgent, wire: `${newestAgent} ${newestSkill}`, session: sessionKey(newest!) } : null;
  const [landed, setLanded] = useState<string | null>(null);
  const linkKey = JSON.stringify(skills.map(skill => [skill.key, [...skill.agents.keys()]]));
  const wires = useWires(stage, (box, root) => {
    const tiles = new Map(Array.from(root.querySelectorAll<HTMLElement>(".activity-overview__agents [data-agent]"), node => [node.dataset["agent"], node.querySelector(".k-tile")]));
    const cards = new Map(Array.from(root.querySelectorAll<HTMLElement>("[data-skill]"), node => [node.dataset["skill"], node]));
    const shelf = root.querySelector(".activity-overview__shelf");
    if (!shelf) return [];
    const edge = box(shelf).left;
    return skills.flatMap(skill => [...skill.agents.keys()].flatMap((agent, i) => {
      const tile = tiles.get(agent), card = cards.get(skill.key);
      if (!tile || !card) return [];
      const mine = skills.filter(other => other.agents.has(agent));
      return [{ key: `${agent} ${skill.key}`,
        from: { x: box(tile).right + 3, y: box(tile).middle + (mine.indexOf(skill) - (mine.length - 1) / 2) * 14 },
        to: { x: edge, y: box(card).middle + (i - (skill.agents.size - 1) / 2) * 14 } }];
    }));
  }, [linkKey]);
  const drawn = wires.length > 0;
  useLayoutEffect(() => {
    if (landing === null || !drawn) return;
    if (reducedMotion()) { setLanded(landing.session); return; }
    let live = true;
    const root = stage.current;
    const path = Array.from(root?.querySelectorAll<SVGGElement>(".k-wires g") ?? []).find(node => node.dataset["wire"] === landing.wire)?.querySelector("path");
    if (!root || !path) { setLanded(landing.session); return; }
    const chip = document.createElement("span");
    chip.className = "k-fly"; chip.setAttribute("aria-hidden", "true");
    chip.textContent = skills.find(skill => skill.key === landing.skill)?.name ?? "";
    root.append(chip);
    const length = path.getTotalLength(), half = chip.offsetWidth / 2;
    const at = (progress: number, lift: number) => {
      const point = path.getPointAtLength(length * (1 - progress));
      return `translate(${point.x - half}px,${point.y - 19 + lift}px)`;
    };
    void (async () => {
      await chip.animate([{ transform: at(0, 0), opacity: 0 }, { transform: at(0, -8), opacity: 1 }], { duration: tokenMs("--t-lift"), fill: "forwards" }).finished;
      await chip.animate(Array.from({ length: 13 }, (_, i) => ({ transform: at(i / 12, -8 * (1 - i / 12)) })), { duration: tokenMs("--t-carry"), easing: "cubic-bezier(.4,0,.2,1)", fill: "forwards" }).finished;
      if (!live) return;
      chip.remove();
      setLanded(landing.session);
      Array.from(root.querySelectorAll<HTMLElement>(".activity-overview__agents [data-agent]")).find(node => node.dataset["agent"] === landing.agent)?.querySelector(".k-tile")
        ?.animate([{ transform: "scale(1)" }, { transform: "scale(1.1)" }, { transform: "scale(.97)" }, { transform: "scale(1)" }], { duration: tokenMs("--t-search"), easing: "ease-out" });
    })().catch((error: unknown) => { if (!(error instanceof DOMException && error.name === "AbortError")) throw error; });
    return () => { live = false; chip.remove(); };
  }, [landing?.session, drawn]);
  const hot = landing !== null && landed === landing.session ? landing : null;
  return <div className="activity-overview__stage" data-no-agents={agents.length === 0 || undefined} ref={stage}>
    <Wires wires={wires.map(wire => wire.key === hot?.wire ? { ...wire, hot: true } : wire)} />
    {agents.length > 0 && <section className="activity-overview__agents" aria-label="스킬을 읽은 에이전트">
      {agents.map(agent => <AgentLink key={agent.id} agent={agent}>{hot?.agent === agent.id &&
        <span key="got" className="k-got">{skills.find(skill => skill.key === hot.skill)?.name}</span>}</AgentLink>)}
    </section>}
    <section className="activity-overview__under" aria-labelledby="activity-popular-title">
      <div className="activity-overview__shelf">
        <div className="k-colhead"><h2 id="activity-popular-title"><a href="/skills/">많이 읽힌 스킬 <span aria-hidden="true">↗</span></a></h2><small>읽기</small></div>
        {result.top.kind === "failed" ? <StateBox action={<button type="button" className="k-ctl" onClick={onRetry}>다시 시도</button>}>스킬 읽기 집계를 불러오지 못했습니다.</StateBox>
          : result.top.kind === "pending" ? <StateBox>스킬 읽기 집계 준비 중입니다.</StateBox>
          : result.top.kind === "unavailable" ? <StateBox>스킬 읽기 집계를 조회할 수 없습니다.</StateBox>
          : result.top.kind === "ready" && <>
              {result.top.skillsPending && <p className="k-note" role="status">스킬 기록을 다시 정리하는 중이라 스킬 수가 다른 화면과 다를 수 있습니다.</p>}
              {skills.length === 0 ? <StateBox>{result.pending ? PENDING_EMPTY_NOTICE : result.top.omitted ? EXPIRED_EMPTY_NOTICE : "선택 기간에 스킬 읽기 기록이 없습니다."}</StateBox> : <>
              {result.top.pending && <p className="k-note" role="status">새 기록을 집계하는 중이라 순위가 바뀔 수 있습니다.</p>}
              <ul>{skills.map(skill => {
                const body = <><i className="k-doc"><KitIcon name="doc" size={20} /></i>
                  <span className="k-card__text"><strong>{skill.name}</strong>{skill.description !== "" && <small>{skill.description}</small>}</span>
                  <span className="k-card__count">{skill.reads.toLocaleString("ko-KR")}</span></>;
                const card = { className: `k-card${hot?.skill === skill.key ? " is-hot" : ""}`, "data-skill": skill.key };
                return <li key={skill.key}>{skill.privateId ? <a {...card} href={`/skills/?skill=${encodeURIComponent(skill.privateId)}`}>{body}</a> : <div {...card}>{body}</div>}</li>;
              })}</ul>
              </>}
            </>}
      </div>
    </section>
    <section className="activity-overview__recent" aria-labelledby="activity-recent-title">
      <div className="k-colhead"><h2 id="activity-recent-title">최근 세션</h2>
        <a href={`/sessions/#/sessions${period === "7" ? "" : `?period=${period}`}`}>전체 보기 ↗</a></div>
      {result.recent === null ? <StateBox action={<button type="button" className="k-ctl" onClick={onRetry}>다시 시도</button>}>최근 세션을 불러오지 못했습니다.</StateBox>
        : result.recent.length === 0 ? <StateBox>{result.pending ? PENDING_EMPTY_NOTICE : "선택 기간에 세션이 없습니다."}</StateBox>
        : <ul>{result.recent.map(session => {
          const skillId = session.skills[0]?.skillId;
          const agent = agentOf(session.runtime);
          return <li key={sessionKey(session)} data-arrived={arrived.has(sessionKey(session)) || undefined}>
            <a href={`/sessions/#/sessions?${periodQuery}peek=${encodeURIComponent(`${session.source}/${session.sessionId}`)}`}>
              <AgentTile agent={agent} /><strong>{agent.name}</strong>
              <time dateTime={new Date(session.lastEventMs).toISOString()} title={formatWhen(session.lastEventMs)}>{formatRelative(session.lastEventMs, now)}</time>
              <span className="activity-overview__session-meta">{skillId === undefined
                ? <span className="activity-overview__session-skill" title="읽은 스킬 없음" aria-label="읽은 스킬 없음">—</span>
                : <><i className="k-doc"><KitIcon name="doc" size={20} /></i><span className="activity-overview__session-skill">{hostedSkillLabel(skillId, result.names)}</span></>}</span>
            </a></li>; })}</ul>}
    </section>
  </div>;
}

function ActivityTrend({ trend, empty, historical }: { trend: TrendDay[]; empty: string | null; historical: boolean }) {
  const [table, setTable] = useState(false);
  const peak = Math.max(1, ...trend.flatMap(({ counts }) => counts ? [counts.searches, counts.reads] : []));
  const step = Math.ceil(peak / 4);
  const tickCount = Math.ceil(peak / step);
  const ticks = Array.from({ length: tickCount + 1 }, (_, level) => level * step);
  const unit = tickCount * step;
  const x = (index: number) => 100 * (index + .5) / trend.length;
  const y = (value: number) => 100 - 96 * value / unit;
  const series = (["searches", "reads"] as const).map(key => {
    const runs: { x: number; y: number }[][] = [];
    trend.forEach(({ counts }, index) => {
      if (!counts) return;
      if (!trend[index - 1]?.counts) runs.push([]);
      runs.at(-1)!.push({ x: x(index), y: y(counts[key]) });
    });
    // Horizontal control handles keep the curve between adjacent measured values.
    const lines = runs.filter(points => points.length > 1).map(points => points.map((p, i) => {
      const prev = points[i - 1];
      if (!prev) return `M ${p.x} ${p.y}`;
      const middle = (prev.x + p.x) / 2;
      return `C ${middle} ${prev.y}, ${middle} ${p.y}, ${p.x} ${p.y}`;
    }).join(" "));
    return { key, lines, points: runs.filter(run => trend.length <= 7 || run.length === 1).flat() };
  });
  const labels = trend.map((day, index) => ({ ...day, index }))
    .filter(({ index }) => index % Math.ceil(trend.length / 7) === 0);
  return <section className="activity-overview__chart k-box" aria-labelledby="activity-trend-title">
    <div className="activity-overview__chart-head"><h2 id="activity-trend-title">활동 추이</h2>
      {empty === null && <><p className="activity-overview__legend"><span>검색</span><span>읽기</span></p>
        <button type="button" className="k-text" aria-expanded={table} aria-controls="activity-trend-table" aria-label="일별 활동 수 보기" onClick={() => setTable(open => !open)}>표 보기<KitIcon name="right" /></button></>}</div>
    {historical && <p className="k-note">이전 집계 전용 활동은 위 건수에 포함되며 이 그래프에는 표시되지 않습니다.</p>}
    {empty !== null ? <p className="k-note">{empty}</p> : <>
      {trend.some(day => day.counts === null) && <p className="k-note">그래프의 빈 구간과 표의 —는 집계할 수 없는 날짜입니다.</p>}
      <div className="activity-overview__plot" aria-hidden="true">
        <div className="trend-values">{ticks.map(tick => <span key={tick} style={{ top: `${y(tick)}%` }}>{tick}</span>)}</div>
        <div className="trend-area">
          <svg viewBox="0 0 100 100" preserveAspectRatio="none">
            {ticks.map(tick => <line key={tick} x1={0} x2={100} y1={y(tick)} y2={y(tick)} />)}
            {series.flatMap(({ key, lines }) => lines.map((line, i) => <path key={`${key}-${i}`} className={`trend-line trend-${key}`} d={line} vectorEffect="non-scaling-stroke" />))}
          </svg>
          {series.flatMap(({ key, points }) => points.map((point, index) =>
            <i key={`${key}-${index}`} className={`trend-point trend-${key}`} style={{ left: `${point.x}%`, top: `${point.y}%` }} />))}
        </div>
        <div className="trend-dates">{labels.map(({ index, date }) => <span key={date} style={{ left: `${x(index)}%` }}>{dayFormat.format(date).replace(/\s/g, "").replace(/\.$/, "").replace(".", "/")}</span>)}</div>
      </div>
      <div id="activity-trend-table" className="activity-overview__table" hidden={!table}>
        <table><caption className="sr-only">일별 활동 수</caption><thead><tr><th scope="col">날짜</th><th scope="col">스킬 검색</th><th scope="col">스킬 읽기</th></tr></thead>
          <tbody>{trend.map(day => <tr key={day.date}><th scope="row">{dayFormat.format(day.date)}</th><td>{day.counts?.searches ?? "—"}</td><td>{day.counts?.reads ?? "—"}</td></tr>)}</tbody>
        </table>
      </div></>}
  </section>;
}
