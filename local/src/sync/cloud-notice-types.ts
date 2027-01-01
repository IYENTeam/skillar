export type CloudNotice =
  | { kind: "stopped"; reason: "expired" | "rejected"; lastUploadAtMs: number | null;
      /** True for an install that uploaded before it started remembering when. */
      lastUploadUnknown: boolean }
  | { kind: "held-back"; url: string;
      /** Null when records may be missing but cannot be counted. */
      count: number | null };
