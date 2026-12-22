import { z } from "zod";
import { assignmentSchema } from "../../shared/dist/agent-shelf.js";
import { mcpConnectionIdSchema } from "../../shared/dist/mcp-auth.js";

const targetSchema = z.union([
  z.object({ kind: z.literal("connection"), connectionId: mcpConnectionIdSchema }),
  assignmentSchema.extend({ kind: z.literal("assignment") }),
]);
const recordSchema = z.object({ target: targetSchema, id: z.string().uuid(), rejected: z.boolean() });
export type RemovalTarget = z.input<typeof targetSchema>;
export type RemovalRecord = z.input<typeof recordSchema>;
export const removalStorageKey = "skillar.recent-removal.v1";

export function storedRemoval(): RemovalRecord | null {
  try {
    const result = recordSchema.safeParse(JSON.parse(localStorage.getItem(removalStorageKey) ?? "null"));
    return result.success ? result.data : null;
  } catch { return null; }
}

export function storeRemoval(record: RemovalRecord | null) {
  try {
    if (record) localStorage.setItem(removalStorageKey, JSON.stringify(record));
    else localStorage.removeItem(removalStorageKey);
  } catch { /* Continue with the in-memory result if browser storage is unavailable. */ }
}

export function removalOutcome(record: RemovalRecord, present: boolean | null) {
  if (present === false) return "complete";
  if (present === true && record.rejected) return "retry";
  return "unknown";
}

export type RemovalView = {
  record: RemovalRecord;
  connection: { name: string; revokedAt: number | null; expiresAt: number };
  present: boolean | null;
  checking: boolean;
  canDismiss: boolean;
  outcome: ReturnType<typeof removalOutcome>;
  refresh: () => Promise<void>;
  dismiss: (id: string) => void;
};
