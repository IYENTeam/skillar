import { useEffect, useState } from "react";
import { dashboardActivityCountsResultSchema, dashboardPaths, type DashboardProfiles } from "../../../shared/dist/activity-dashboard.js";
import { contentKinds } from "../../../shared/dist/activity-schema.js";
import { postDashboard, isMetricsUnauthorized } from "../skills/version-metrics";
import { kstActivityWindow } from "../../../local/dashboard/time";
import { formatWhen, shortId } from "./status";

export async function readCountingActivity(profiles: DashboardProfiles, days: number, signal: AbortSignal) {
  const devices = profiles.devices.filter(({ revokedAt, deviceId, consent, consentVersion }) => revokedAt === null &&
    consent.mode === "managed-content" && consent.version === consentVersion && consent.scope.deviceId === deviceId &&
    consent.scope.projectIds.includes(`device:${deviceId}`) && consent.scope.rootIds.length === 0 &&
    !contentKinds.every(kind => consent.contentKinds.includes(kind)));
  const selected = devices.filter(({ consent }) => consent.mode === "managed-content" && consent.countingKinds !== undefined);
  const activityWindow = kstActivityWindow(Date.now(), days);
  const sources = profiles.profiles.filter(profile => selected.some(device => device.deviceId === profile.deviceId));
  const results = await Promise.all(sources.map(async ({ deviceId, sourceDomain }) => ({
    key: JSON.stringify([deviceId, sourceDomain]),
    label: devices.find(device => device.deviceId === deviceId)?.label ?? `기기 ${shortId(deviceId)}`,
    result: dashboardActivityCountsResultSchema.parse(await postDashboard(dashboardPaths.activityCounts,
      { profile: { deviceId, sourceDomain }, activityWindow }, signal)),
  })));
  return { results, omitted: selected.length !== devices.length || results.some(({ result }) => result.omitted) };
}

export function CountingSessions({ profiles, signal, onUnauthorized }: {
  profiles: DashboardProfiles; signal: AbortSignal; onUnauthorized: () => void;
}) {
  const [read, setRead] = useState<Awaited<ReturnType<typeof readCountingActivity>> | "failed">();
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    const request = AbortSignal.any([signal, controller.signal]);
    setRead(undefined);
    void readCountingActivity(profiles, 7, request).then(value => {
      if (!request.aborted) setRead(value);
    }, error => {
      if (request.aborted) return;
      if (isMetricsUnauthorized(error)) onUnauthorized();
      else setRead("failed");
    });
    return () => controller.abort();
  }, [profiles, signal, onUnauthorized, attempt]);
  return <section aria-label="일부 항목을 허용한 기기의 세션" className="panel snapshot">
    <h2>일부 항목을 허용한 기기의 세션 · 최근 7일</h2>
    {read === undefined ? <p role="status">세션 집계를 불러오는 중…</p> : read === "failed" ?
      <p role="status">세션 집계를 불러오지 못했습니다. <button type="button" onClick={() => setAttempt(value => value + 1)}>다시 시도</button></p> : <>
      {read.omitted && <p>확인할 수 없는 이전 기록은 집계에서 빠졌어요.</p>}
      {read.results.every(({ result }) => result.sessions.length === 0) ? <p>{read.results.length > 0 ? "집계 가능한 세션의 활동: 검색 0건 · 읽기 0건" : "표시할 수 있는 세션 활동이 없습니다."}</p> :
        <ul>{read.results.flatMap(({ key, label, result }) => result.sessions.map(session =>
          <li key={JSON.stringify([key, session.sessionRef])}>{label} · {formatWhen(session.lastEventMs)} · 세션 {shortId(session.sessionRef)} · 검색 {session.searches}건 · 읽기 {session.reads}건</li>))}</ul>}
      {read.results.some(({ result }) => result.moreSessions) && <p>출처별 최근 50개 세션을 표시합니다.</p>}
    </>}
  </section>;
}
