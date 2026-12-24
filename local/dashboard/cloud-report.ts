import { z } from "zod";
import { dashboardResultPartSchema, type DashboardReportStatus } from "../../shared/activity-dashboard";
import { leftOutRecords } from "../../shared/report-retention";
import { ApiError, markPartial } from "./api";

export const cloudError = (code: string, message: string) => new ApiError(0, code, message);
const envelopeSchema = z.object({
  generatedAt: z.number(), inputRevision: z.object({
    sequence: z.number(), journalThrough: z.number(), runtimeSequence: z.number(),
  }), analysisVersion: z.number(), coverage: z.json(),
  sourceCapturedAt: z.number(), sourceReceivedAt: z.number().nullable(),
  pending: z.literal(false), payload: z.json(),
});
async function hash(bytes: Uint8Array<ArrayBuffer>) {
  return Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)),
    (byte) => byte.toString(16).padStart(2, "0")).join("");
}
/** The server checks consent, expiry and account for every part, so one part takes seconds; several at once do not take longer. */
const PARALLEL_PARTS = 16;
const partInvalid = () => cloudError("cloud_integrity", "클라우드 보고서의 일부 데이터 검증에 실패했습니다.");
async function verifiedPart(answer: unknown, index: number) {
  const value = dashboardResultPartSchema.parse(answer);
  if (value.index !== index || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value.body)) {
    throw cloudError("cloud_integrity", "클라우드 보고서의 일부 데이터가 올바르지 않습니다.");
  }
  const binary = atob(value.body);
  const chunk = Uint8Array.from(binary, (char) => char.charCodeAt(0));
  if (chunk.length !== value.bytes || await hash(chunk) !== value.hash) throw partInvalid();
  return chunk;
}
/** Verify the entire byte stream before decoding: UTF-8 may cross part boundaries. */
export async function readCloudReport<T>(
  status: DashboardReportStatus, part: (index: number) => Promise<unknown>, signal: AbortSignal,
): Promise<T> {
  const result = status.result;
  if (!result || result.bytes > 512 * 1024 * 1024) throw cloudError("cloud_integrity", "클라우드 보고서 구성 정보가 올바르지 않습니다.");
  const chunks = new Array<Uint8Array<ArrayBuffer>>(result.parts);
  let next = 0, failed = false;
  const download = async () => {
    while (next < result.parts && !failed) {
      const index = next++;
      try {
        signal.throwIfAborted();
        chunks[index] = await verifiedPart(await part(index), index);
      } catch (error) {
        failed = true;
        throw error;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(PARALLEL_PARTS, result.parts) }, download));
  const bytes = new Uint8Array(result.bytes);
  let offset = 0;
  for (const chunk of chunks) {
    if (offset + chunk.length > bytes.length) throw partInvalid();
    bytes.set(chunk, offset);
    offset += chunk.length;
  }
  if (offset !== result.bytes || await hash(bytes) !== result.hash) {
    throw cloudError("cloud_integrity", "클라우드 보고서 검증에 실패했습니다.");
  }
  signal.throwIfAborted();
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  const envelope = envelopeSchema.parse(JSON.parse(text));
  if (envelope.generatedAt !== status.generatedAt || envelope.analysisVersion !== status.analysisVersion ||
      envelope.inputRevision.sequence !== status.inputRevision.sequence ||
      envelope.inputRevision.journalThrough !== status.inputRevision.journalThrough ||
      envelope.inputRevision.runtimeSequence !== status.inputRevision.runtimeSequence ||
      envelope.sourceCapturedAt !== status.sourceCapturedAt || envelope.sourceReceivedAt !== status.sourceReceivedAt) {
    throw cloudError("cloud_integrity", "클라우드 보고서 버전 검증에 실패했습니다.");
  }
  // DTOs are produced by the same shared analysis implementation as the local API.
  const decoded: { payload: T } = JSON.parse(text);
  return leftOutRecords(envelope.coverage) ? markPartial(decoded.payload) : decoded.payload;
}
