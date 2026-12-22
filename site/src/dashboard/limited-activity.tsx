import type { DashboardProfiles } from "../../../shared/dist/activity-dashboard.js";
import { contentKinds } from "../../../shared/dist/activity-schema.js";

export function hasLimitedActivity(profiles: DashboardProfiles): boolean {
  return profiles.ingestEnabled && profiles.devices.some(({ deviceId, revokedAt, consent, consentVersion }) =>
    revokedAt === null && consent.mode === "managed-content" && consent.version === consentVersion &&
    consent.scope.deviceId === deviceId && consent.scope.projectIds.includes(`device:${deviceId}`) &&
    consent.scope.rootIds.length === 0 && contentKinds.some(kind => !consent.contentKinds.includes(kind)));
}

export function LimitedActivityNotice() {
  return <>현재 선택한 항목으로는 활동 집계를 보여 드릴 수 없어요. 이 안내는 업로드 오류를 뜻하지 않아요 <a href="/dashboard/?view=settings#dashboard-management">현재 설정 보기</a></>;
}
