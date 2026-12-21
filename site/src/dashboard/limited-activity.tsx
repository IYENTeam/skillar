import type { DashboardProfiles } from "../../../shared/dist/activity-dashboard.js";
import { contentKinds } from "../../../shared/dist/activity-schema.js";

export function hasLimitedActivity(profiles: DashboardProfiles): boolean {
  return profiles.ingestEnabled && profiles.devices.some(({ deviceId, revokedAt, consent, consentVersion }) =>
    revokedAt === null && consent.mode === "managed-content" && consent.version === consentVersion &&
    consent.scope.deviceId === deviceId && consent.scope.projectIds.includes(`device:${deviceId}`) &&
    consent.scope.rootIds.length === 0 && contentKinds.some(kind => !consent.contentKinds.includes(kind)));
}

export function LimitedActivityNotice() {
  return <>선택한 항목만으로는 집계를 보여 드릴 수 없어요. 활동은 저장되고 있어요. <a href="/dashboard/?view=settings#dashboard-management">세부 설정</a></>;
}
