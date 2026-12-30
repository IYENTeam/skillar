import { useEffect, useState } from "react";
import { dashboardActivityCountsResultSchema, dashboardPaths, type DashboardProfiles } from "../../../shared/dist/activity-dashboard.js";
import { contentKinds } from "../../../shared/dist/activity-schema.js";
import { OMITTED_NOTICE } from "../skills/activity-filters";
import { postDashboard, isMetricsUnauthorized } from "../skills/version-metrics";
import { kstActivityWindow } from "../../../local/dashboard/time";
import { batchedFetch } from "./batch";
import { formatWhen, shortId } from "./status";

/** Devices whose consent allows counting, and those of them that allow full records. */
export function countingDevices(profiles: DashboardProfiles) {
  const devices = profiles.devices.filter(({ revokedAt, deviceId, consent, consentVersion }) => revokedAt === null &&
    consent.mode === "managed-content" && consent.version === consentVersion && consent.scope.deviceId === deviceId &&
    consent.scope.projectIds.includes(`device:${deviceId}`) && consent.scope.rootIds.length === 0);
  const fullIds = new Set(devices.filter(({ consent }) => consent.mode === "managed-content" &&
    contentKinds.every(kind => consent.contentKinds.includes(kind))).map(({ deviceId }) => deviceId));
  return { devices, fullIds, hasPartial: devices.length > fullIds.size };
}

export async function readCountingActivity(profiles: DashboardProfiles, days: number, signal: AbortSignal, overviewWindow?: ReturnType<typeof kstActivityWindow>) {
  const activityWindow = overviewWindow ?? kstActivityWindow(Date.now(), days);
  const { devices, fullIds } = countingDevices(profiles);
  const selected = devices.filter(({ consent, deviceId }) => fullIds.has(deviceId) ||
    (consent.mode === "managed-content" && consent.countingKinds !== undefined));
  const sources = profiles.profiles.filter(profile => selected.some(device => device.deviceId === profile.deviceId));
  const results = await Promise.all(sources.map(async ({ deviceId, sourceDomain }) => ({
    key: JSON.stringify([deviceId, sourceDomain]),
    full: fullIds.has(deviceId),
    label: devices.find(device => device.deviceId === deviceId)?.label ?? `기기 ${shortId(deviceId)}`,
    result: dashboardActivityCountsResultSchema.parse(await postDashboard(dashboardPaths.activityCounts,
      { profile: { deviceId, sourceDomain }, activityWindow, ...(overviewWindow && fullIds.has(deviceId) ? { includeDailyCoverage: true } : {}) }, signal, batchedFetch)),
  })));
  const visible = results.filter(({ full, result }) => !full ||
    result.sessions.length > 0 || result.searches > 0 || result.reads > 0 || result.omitted);
  return { results: visible, coverageBySource: new Map(results.map(({ key, result }) => [key, result.hasCoverage])),
    hasPartial: devices.length > fullIds.size,
    omitted: selected.length !== devices.length || visible.some(({ result }) => result.omitted) };
}

export function CountingSessions({ profiles, signal, onUnauthorized, showWhileLoading }: {
  profiles: DashboardProfiles; signal: AbortSignal; onUnauthorized: () => void; showWhileLoading: boolean;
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
  if ((!showWhileLoading && read === undefined) || (read !== undefined && read !== "failed" &&
      read.results.length === 0 && !read.omitted)) return null;
  return <section aria-label="집계 전용 활동 세션" className="panel snapshot">
    <h2>집계 전용 활동 세션 · 최근 7일</h2>
    {read === undefined ? <p role="status">세션 집계를 불러오는 중…</p> : read === "failed" ?
      <p role="status">세션 집계를 불러오지 못했습니다. <button type="button" onClick={() => setAttempt(value => value + 1)}>다시 시도</button></p> : <>
      {read.omitted && <p>{OMITTED_NOTICE}</p>}
      {read.results.every(({ result }) => result.sessions.length === 0) ? <p>{read.omitted ? "표시할 수 있는 세션 활동이 없습니다." : "집계 가능한 세션의 활동: 검색 0건 · 읽기 0건"}</p> :
        <ul>{read.results.flatMap(({ key, label, result }) => result.sessions.map(session =>
          <li key={JSON.stringify([key, session.sessionRef])}>{label} · {formatWhen(session.lastEventMs)} · 세션 {shortId(session.sessionRef)} · 검색 {session.searches}건 · 읽기 {session.reads}건</li>))}</ul>}
      {read.results.some(({ result }) => result.moreSessions) && <p>출처별 최근 50개 세션을 표시합니다.</p>}
    </>}
  </section>;
}
