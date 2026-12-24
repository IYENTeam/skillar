export const KST_TIME_ZONE = "Asia/Seoul";
export const DAY_MS = 86_400_000;
const KST_OFFSET_MS = 9 * 60 * 60 * 1000;

export function kstDay(timestamp: number): number {
  return Math.floor((timestamp + KST_OFFSET_MS) / DAY_MS);
}

export function kstPeriodStart(now: number, days: number): number {
  return (kstDay(now) - days + 1) * DAY_MS - KST_OFFSET_MS;
}

export function kstActivityWindow(now: number, days: number) {
  return { fromMs: kstPeriodStart(now, days), toMs: kstPeriodStart(now, 1) + DAY_MS - 1 };
}

export function kstWeekStart(timestamp: number): number {
  const day = kstDay(timestamp);
  const weekday = new Date(day * DAY_MS).getUTCDay();
  return (day - (weekday + 6) % 7) * DAY_MS - KST_OFFSET_MS;
}

export function kstIsoWeek(timestamp: number): string {
  const thursday = new Date(kstWeekStart(timestamp) + KST_OFFSET_MS + 3 * DAY_MS);
  const year = thursday.getUTCFullYear();
  const firstWeek = kstWeekStart(Date.UTC(year, 0, 4));
  const week = 1 + Math.round((kstWeekStart(timestamp) - firstWeek) / (7 * DAY_MS));
  return `${year}-W${String(week).padStart(2, "0")}`;
}

const kstClock = new Intl.DateTimeFormat("ko-KR", { timeZone: KST_TIME_ZONE, hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const relativeTime = new Intl.RelativeTimeFormat("ko-KR", { numeric: "auto" });
export function formatRelative(ms: number, now: number) {
  const minutes = Math.max(0, Math.floor((now - ms) / 60_000));
  if (minutes === 0) return "방금";
  if (minutes < 60) return relativeTime.format(-minutes, "minute");
  if (minutes < 1440) return relativeTime.format(-Math.floor(minutes / 60), "hour");
  return relativeTime.format(-Math.floor(minutes / 1440), "day");
}

/** Activity of an earlier Korean day also shows its clock time ("어제 22:14"). The last hour stays relative across midnight. */
export function formatActivity(ms: number, now: number) {
  const days = kstDay(now) - kstDay(ms);
  if (days <= 0 || now - ms < 3_600_000) return formatRelative(ms, now);
  return `${relativeTime.format(-days, "day")} ${kstClock.format(ms)}`;
}
