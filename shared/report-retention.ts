/** Failure code of a report whose every record is past the retention period. A retry cannot bring it back. */
export const REPORT_EXPIRED = "report_expired";

/** The only place for retention wording; planning confirms the final text. */
export const retentionCopy = {
  partial: "보존 기간이 지난 기록은 빠졌어요",
  all: "보존 기간이 지나 기록을 볼 수 없어요",
} as const;

/** Whether the report says some of its records were left out. */
export function leftOutRecords(coverage: unknown): boolean {
  return typeof coverage === "object" && coverage !== null && "expired" in coverage && coverage.expired === true;
}
