import { useEffect, useState } from "react";
import {
  dashboardPaths, dashboardSkillUsageResultSchema,
} from "../../../shared/dist/activity-dashboard.js";
import type { DashboardProfile, DashboardSource } from "../../../shared/dist/activity-dashboard.js";
import type { PrivateSkillSummary } from "../../../shared/dist/private-skills.js";
import { readProfiles } from "../dashboard/api";
import { isMetricsUnauthorized, postDashboard } from "./version-metrics.ts";
import { aggregateSkillUsage } from "./activity-filters-core.ts";
import type { SkillActivity } from "./activity-filters-core.ts";

/**
 * 스킬 탭 활동 필터 데이터. 준비된 활동 출처 전부에서 서버의 평문 일별 집계(스킬 URI·KST 일자별
 * 읽힘/검색 노출 횟수·읽은 에이전트만)를 한 번의 SQL 조회로 읽는다. 조회 창(최근 30개 KST 일자)은
 * 서버가 계산한다. 폴링/보고서 파이프라인을 타지 않는다. 출처가 없거나 기록이 없는지 확정할 수 없으면 필터는
 * 비활성 + 한 줄 안내로 표시한다(데이터를 0으로 지어내지 않는다). 모든 출처를 확인했는데 기록이 없으면 확실한 0이다.
 */

/** 비활성 사유: empty=확인할 수 있는 기록 없음(준비된 출처가 없거나 빠진 기록이 있을 수 있음), unavailable=조회 불가 또는 백필 대기.
    incompatible은 구 Worker의 sessions 리포트 형식과의 구분용으로 남겨 두지만 현재 경로에서는 나오지 않는다. */
export type ActivityUnavailableReason = "empty" | "incompatible" | "pending" | "unavailable";

export const OMITTED_NOTICE = "확인할 수 없는 기록은 집계에서 빠져 있습니다.";
export const SKILLS_PENDING_NOTICE = "스킬 기록을 다시 정리하는 중이라 스킬 수가 다른 화면과 다를 수 있습니다.";
export const EXPIRED_EMPTY_NOTICE = "선택 기간에 확인할 수 있는 기록이 없습니다.";

/** incomplete: 조회 기간의 기록이 빠졌을 수 있거나(omitted: 서버가 알렸거나 준비되지 않은 출처가 있음) 모든 출처가 만료되어, 0건을 확정할 수 없다. */
export type LibraryActivity =
  | { readonly kind: "loading" }
  | { readonly kind: "unavailable"; readonly reason: ActivityUnavailableReason; readonly omitted?: boolean; readonly incomplete?: boolean; readonly skillsPending?: boolean }
  | { readonly kind: "ready"; readonly bySkill: ReadonlyMap<string, SkillActivity>; readonly omitted?: boolean; readonly incomplete?: boolean; readonly skillsPending?: boolean };

/** 기록이 없는 스킬을 "읽힘 기록 없음"으로 단정할 수 없는 상태: 조회 전·조회 불가이거나 빠진 기록이 있을 수 있다. */
export function absenceUnknown(activity: LibraryActivity | undefined): boolean {
  return activity?.kind !== "ready" || activity.incomplete === true;
}

export async function readLibraryActivity(
  profiles: readonly DashboardProfile[], skills: readonly PrivateSkillSummary[], signal: AbortSignal, days: 7 | 30 | 90 = 30,
): Promise<LibraryActivity> {
  const ready = profiles.filter(profile => profile.availability === "ready");
  // 준비되지 않은 출처도 업로드된 기록이 있을 수 있다. 연결 해제한 기기는 활동 개요처럼 집계 대상이 아니다.
  const unready = profiles.some(profile => profile.availability !== "ready" && profile.availability !== "revoked");
  if (ready.length === 0) return { kind: "unavailable", reason: "empty", omitted: unready, incomplete: unready };
  // 조회 창(최근 30개 KST 일자)은 서버가 KST 일자 경계로 계산한다.
  const skillIds = new Set(skills.map(skill => skill.skillId));
  const results = await Promise.all(ready.map(async profile => {
    const source: DashboardSource = { deviceId: profile.deviceId, sourceDomain: profile.sourceDomain };
    return dashboardSkillUsageResultSchema.parse(await postDashboard(dashboardPaths.skillUsage, {
      profile: source, requestId: crypto.randomUUID(), ...(days === 30 ? {} : { days }),
    }, signal));
  }));
  // 백필이 아직 끝나지 않은 출처가 섞여 있으면 집계가 과소계산되므로 필터를 열지 않는다(추정 금지).
  if (results.some(result => result.coverage === "pending_backfill")) {
    return { kind: "unavailable", reason: "pending" };
  }
  // 만료된 출처(expired)는 남은 값을 보여 주고, 조회 창에서 빠진 기록이 있을 수 있으면 알린다.
  const omitted = unready || results.some(result => result.omitted === true);
  const incomplete = omitted || results.every(result => result.coverage === "expired");
  const skillsPending = results.some(result => result.skillsPending === true);
  if (incomplete && results.every(result => result.rows.length === 0)) return { kind: "unavailable", reason: "empty", omitted, incomplete, skillsPending };
  return { kind: "ready", bySkill: aggregateSkillUsage(results.flatMap(result => result.rows), skillIds), omitted, incomplete, skillsPending };
}

/** 스킬 보관함 화면의 활동 필터 상태. 실패는 필터만 비활성으로 두고 목록은 그대로 둔다. */
export function useLibraryActivity(
  skills: readonly PrivateSkillSummary[], enabled: boolean, signal: AbortSignal, onUnauthorized: () => void,
  days: 7 | 30 | 90 = 30,
): LibraryActivity {
  const [state, setState] = useState<LibraryActivity>({ kind: "loading" });
  const ids = skills.map(skill => skill.skillId).join(",");
  useEffect(() => {
    if (!enabled) { setState({ kind: "unavailable", reason: "unavailable" }); return; }
    let live = true;
    setState({ kind: "loading" });
    readProfiles(signal)
      .then(data => readLibraryActivity(data.profiles, skills, signal, days))
      .then(next => { if (live) setState(next); })
      .catch((error: unknown) => {
        if (!live || (error instanceof DOMException && error.name === "AbortError")) return;
        if (isMetricsUnauthorized(error)) { onUnauthorized(); return; }
        setState({ kind: "unavailable", reason: "unavailable" });
      });
    return () => { live = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- 스킬 ID 집합이 바뀔 때만 다시 읽는다.
  }, [ids, enabled, days]);
  return state;
}
