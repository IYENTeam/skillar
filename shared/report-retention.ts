/** Failure code of a report whose every record is past the retention period. A retry cannot bring it back. */
export const REPORT_EXPIRED = "report_expired";

/** The only place for retention wording. */
export const retentionCopy = {
  partial: "보존 기간이 지난 기록은 빠져 있습니다",
  all: "보존 기간이 지나 기록을 볼 수 없습니다",
} as const;

/** Failure code of a report with more records than one run can read. A retry reads the same records again. */
export const REPORT_PRESSURE = "report_pressure";
export const reportPressureCopy = "기록이 너무 많아 보고서를 만들지 못했습니다";

/** Whether the report says some of its records were left out. */
export function leftOutRecords(coverage: unknown): boolean {
  return typeof coverage === "object" && coverage !== null && "expired" in coverage && coverage.expired === true;
}
