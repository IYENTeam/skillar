import { api, isPartial } from "../api";
import { useHostedConfigured } from "./hosted-sessions";
import { useSkillLabel } from "../components/skill-names";
import { buildHash, serializeFilter, skillKey, type ViewProps } from "../state";
import type { Filter } from "../../src/types.js";
import { summarizeSkillScreen } from "../../../shared/skill-screen";
import { AnalysisEmpty, AnalysisError, AnalysisToolbar, AnalysisWidget, Metric, PartialNotice, conditions, useAnalysisReport } from "../components/analysis";
import { observedRequests } from "./analysis-data";
import { StatusMessage } from "../foundation/widgets/messages";
import { Glyph, type ControlIcon } from "../foundation/controls/icons";
import { DAY_MS, kstWeekStart } from "../time";

const WEEK_LABELS = ["3주 전", "2주 전", "지난주", "이번 주"] as const;

/** cloud는 서버가 한 번에 계산한다. 로컬 daemon은 세션별 trace를 읽어 같은 계산을 한다. */
async function skillScreen(filter: Filter) {
  if (api.skillScreen) {
    const summary = await api.skillScreen(filter);
    return { ...summary, partial: summary.partial || isPartial(summary) };
  }
  const [rows, skills] = await Promise.all([api.sessions(filter), api.skills()]);
  const traces = await observedRequests(rows);
  return summarizeSkillScreen({ sessions: rows.length, observed: traces.results,
    partial: isPartial(rows) || traces.partial || traces.failed.length > 0 }, filter, new Map(skills.map(skill => [skill.uri, skill.name])));
}

/**
 * 스킬 화면(구 대시보드): 가치 1번의 "버전 승격 판단"은 세션 하나가 아니라 스킬 단위로 모아 봐야 한다.
 * KPI는 세션·검색 요청·읽기 요청 세 개만 남기고, "많이 읽힌 스킬" 표가 화면의 주인공이다.
 * 표는 버전 다이제스트·검색 후보 수·읽기 수·최근 4주 읽기·읽은 세션 링크를 함께 보여 준다
 * (흐름의 경로 수와 활동의 주별 읽기를 흡수한 열이다).
 */
export function DashboardView({ route, live, embedded, navigate }: ViewProps) {
  const report = useAnalysisReport(serializeFilter(route.filter), async () => {
    const filter = route.filter;
    return { ...await skillScreen(filter), filter };
  }, embedded || api.mode === "cloud" ? live.seq : 0);
  const hosted = useHostedConfigured();
  const skillLabel = useSkillLabel();
  const data = report.snapshot?.value;
  const requestsMeasured = data?.measured ?? false;
  // 최근 4주 읽기는 지금 시각 기준으로 나눈다.
  const weekly = new Map<string, number[]>();
  const thisWeek = kstWeekStart(Date.now());
  for (const skill of data?.skills ?? []) for (const [week, count] of skill.weeks) {
    const age = Math.round((thisWeek - week) / (7 * DAY_MS));
    if (age < 0 || age >= 4) continue;
    const counts = weekly.get(skill.uri) ?? [0, 0, 0, 0];
    counts[3 - age] = (counts[3 - age] ?? 0) + count;
    weekly.set(skill.uri, counts);
  }
  const weekMax = Math.max(1, ...[...weekly.values()].flat());
  const sort = route.analysisSort ?? "-reads";
  const top = (data?.skills ?? []).map(skill => ({ ...skill, name: skill.name ?? skillLabel(skill.uri), count: skill.reads }))
    .sort((a, b) => (sort.replace(/^-/, "") === "name" ? a.name.localeCompare(b.name, "ko") : a.count - b.count) * (sort.startsWith("-") ? -1 : 1));
  const order = (key: string, label: string, icon?: ControlIcon) => <th scope="col" aria-sort={sort.replace(/^-/, "") === key ? sort.startsWith("-") ? "descending" : "ascending" : "none"}>
    <button onClick={() => navigate({ ...route, analysisSort: sort === key ? `-${key}` : key })}>{icon && <Glyph name={icon} />}{label} {sort.replace(/^-/, "") === key ? sort.startsWith("-") ? "↓" : "↑" : "↕"}</button></th>;
  return <section className="analysis pe-console" data-analysis-dashboard aria-busy={report.busy}>
    <header className="page-title">{embedded ? <h2>스킬</h2> : <h1>스킬</h1>}</header>
    <AnalysisToolbar route={route} navigate={navigate} />
    {report.busy && <StatusMessage level="DEFAULT" announce message={data ? `갱신 중: ${conditions(route.filter)}` : "세션 활동 집계 중…"} />}
    <AnalysisError error={report.error} title="세션 활동을 불러올 수 없습니다" retry={report.refresh} />
    {data?.partial && <PartialNotice />}
    {data && <>{data.sessions === 0 ? <AnalysisEmpty route={route} navigate={navigate} /> : <>
        <div className="analysis-tiles">
          <Metric label="세션" value={data.sessions} icon="clock" />
          <Metric label="검색 요청" value={requestsMeasured ? data.searches : null} icon="search">{!requestsMeasured && "추적 조회 실패로 요청 수를 확인할 수 없습니다."}</Metric>
          <Metric label="읽기 요청" value={requestsMeasured ? data.loads : null} icon="book-open">{!requestsMeasured && "추적 조회 실패로 읽기 수를 확인할 수 없습니다."}</Metric>
        </div>
        <AnalysisWidget title="많이 읽힌 스킬" id="top-skills" wide>
          <div className="analysis-scroll"><table className="analysis-table"><thead><tr>
            {order("name", "스킬")}<th scope="col">버전</th><th scope="col"><Glyph name="search" />검색 후보</th>{order("reads", "읽기", "book-open")}
            <th scope="col">최근 4주 읽기</th><th scope="col"><Glyph name="clock" />읽은 세션</th>
          </tr></thead>
            <tbody>{top.map(row => {
              const { digest, sessions } = row;
              const weeks = weekly.get(row.uri) ?? [0, 0, 0, 0];
              // The hosted session index finds private skills only; the list below finds every skill of the report.
              const href = buildHash({ view: hosted && skillKey(row.uri) === row.uri ? "dashboard" : "sessions", src: route.src, filter: { ...data.filter, skill: [row.uri], loadStatus: ["succeeded"] } });
              return <tr key={row.uri}>
                <td><a href={href} title={row.uri}>{row.name}</a></td>
                <td>{digest ? <code title={`버전 다이제스트 ${digest}`}>@{digest.replace(/^sha256:/, "").slice(0, 8)}</code> : <span className="pe-muted">—</span>}</td>
                <td className="num">{row.candidates}</td>
                <td className="num">{row.count}</td>
                <td><span className="skill-weeks" role="img"
                  aria-label={`최근 4주 읽기: ${weeks.map((count, index) => `${WEEK_LABELS[index]} ${count}`).join(", ")}`}>
                  {weeks.map((count, index) => <span key={index} className="skill-weeks__bar" data-count={count}
                    style={{ height: `${count ? Math.max(3, Math.round(count / weekMax * 14)) : 2}px` }}
                    title={`${WEEK_LABELS[index]} ${count}회`} />)}
                </span></td>
                <td className="num"><a href={href} title={`${row.name}을(를) 읽은 세션`}>{sessions}</a></td>
              </tr>;
            })}</tbody></table></div>
          {!top.length && <p>{requestsMeasured ? "읽은 스킬이 없습니다." : "읽은 스킬 미측정 · 추적 조회 실패"}</p>}
        </AnalysisWidget>
      </>}
    </>}
  </section>;
}
