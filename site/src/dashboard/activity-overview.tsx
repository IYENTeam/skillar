import { useEffect, useState } from "react";
import type { DashboardProfiles } from "../../../shared/dist/activity-dashboard.js";
import { ApiError } from "../../../local/dashboard/api";
import { createCloudApi, type CloudApi } from "../../../local/dashboard/cloud";
import { kstActivityWindow } from "../../../local/dashboard/time";
import { isUnauthorized, readProfiles } from "./api";
import "./activity-overview.css";

const metrics = [
  ["sessions", "세션"], ["searches", "스킬 검색"],
  ["reads", "스킬 읽기"], ["searchWithoutRead", "검색 후 읽기 없음"],
] as const;
type Overview = Awaited<ReturnType<CloudApi["overview"]>>;
type Totals = { -readonly [Key in typeof metrics[number][0]]: Overview[Key] };
type Result = { kind: "ready"; totals: Totals } | { kind: "disconnected" | "unavailable" | "failed" };
type Period = "7" | "30" | "90";

async function readTotals(profiles: DashboardProfiles, days: number, signal: AbortSignal, expire: () => void): Promise<Result> {
  const active = profiles.profiles.filter(item => item.availability !== "revoked");
  if (active.length === 0 && !profiles.devices.some(device => device.revokedAt === null)) return { kind: "disconnected" };
  if (!profiles.ingestEnabled || active.length === 0 || active.some(item => item.availability !== "ready")) {
    return { kind: "unavailable" };
  }
  const window = kstActivityWindow(Date.now(), days);
  const sources = active.map(({ deviceId, sourceDomain }) => createCloudApi({ deviceId, sourceDomain }, { signal, onUnauthorized: expire }));
  try {
    const result = await Promise.all(sources.map(source => source.overview(window, signal)));
    const totals: Totals = { sessions: 0, searches: 0, reads: 0, searchWithoutRead: 0 };
    for (const row of result) for (const [key] of metrics) totals[key] += row[key];
    return { kind: "ready", totals };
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
  </section>;
}
