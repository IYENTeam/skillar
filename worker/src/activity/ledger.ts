import { parseActivityBatch, timestampSchema } from "../../../shared/activity-schema.ts";
import type { ContentRow } from "../../../shared/activity-content.ts";
import { activityCountStatements } from "./activity-counts.ts";
import { commitGuard, projectMutation } from "./projections.ts";
import { skillUsageStatements, skillUsageTombstoneStatements } from "./skill-usage.ts";
import { ActivityLedgerError, receiptSchema } from "./types.ts";
import type { IngestPrincipal, IngestReceipt } from "./types.ts";

export type DurableContentCommit = {
  readonly payloadHash: string;
  readonly contentHash: string;
  readonly totalBytes: number;
  readonly manifestJson: string;
  // 복호화·검증을 마친 콘텐츠 행. 스킬 사용 집계(평문 D1, 사용자 승인 1안)의 입력으로만 쓴다.
  readonly contentRows?: readonly ContentRow[];
};

export async function commitActivityBatch(
  db: D1Database,
  input: {
    readonly principal: IngestPrincipal; readonly batch: unknown; readonly receivedAtMs: number;
    // Internal only: the content service supplies this after verifying durable R2
    // bytes and current consent. Never copy this field from an HTTP request.
    readonly durableContent?: DurableContentCommit;
  },
): Promise<IngestReceipt> {
  const batch = parseActivityBatch(input.batch, {
    allowEmptyMetadata: input.durableContent !== undefined,
  });
  const principal = input.principal;
  if (!principal.scopes.includes("activity:ingest") || principal.scopes.includes("device:manage") ||
      principal.deviceId !== batch.deviceId ||
      principal.generation !== batch.generation || principal.shardId !== "activity-00") {
    throw new ActivityLedgerError("forbidden");
  }
  const receivedAt = timestampSchema.parse(input.receivedAtMs);
  const metadataJson = JSON.stringify(batch);
  const digest = new Uint8Array(await crypto.subtle.digest(
    "SHA-256", new TextEncoder().encode(metadataJson),
  ));
  const payloadHash = input.durableContent?.payloadHash ??
    Array.from(digest, byte => byte.toString(16).padStart(2, "0")).join("");
  const commitId = crypto.randomUUID();
  const stream = {
    accountId: principal.accountId, generation: principal.generation,
    deviceId: principal.deviceId, sourceDomain: batch.sourceDomain, commitId,
  };
  const identity = [stream.accountId, stream.generation, stream.deviceId, stream.sourceDomain];
  // 스킬 사용 평문 집계는 콘텐츠 커밋이 있을 때만, 같은 트랜잭션에서 멱등으로 갱신된다.
  const skillUsage = input.durableContent?.contentRows === undefined ? [] :
    skillUsageStatements(db,
      { ...stream, batchId: batch.batchId, journalFrom: batch.journal.from,
        journalThrough: batch.journal.through },
      input.durableContent.contentRows);
  const activityCounts = await activityCountStatements(
    db, { ...stream, batchId: batch.batchId }, input.durableContent?.contentRows ?? [], batch.mutations);
  const statements: D1PreparedStatement[] = [
    db.prepare(`INSERT INTO ingest_receipts
      (account_id,generation,device_id,source_domain,batch_id,payload_hash,metadata_json,sequence,
        journal_from,journal_through,commit_id,durable_at,state)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,'projecting')
      ON CONFLICT(account_id,generation,device_id,source_domain,batch_id) DO NOTHING`)
      .bind(...identity, batch.batchId, payloadHash, metadataJson, batch.sequence,
        batch.journal.from, batch.journal.through, commitId, receivedAt),
    ...batch.mutations.flatMap(mutation => [
      ...projectMutation(db, stream, mutation),
      ...(mutation.entity === "tombstone" && mutation.target !== "span"
        ? skillUsageTombstoneStatements(db, stream) : []),
    ]),
    db.prepare(`INSERT INTO device_streams
      (account_id,generation,device_id,source_domain,sequence,journal_through)
      SELECT ?,?,?,?,?,? WHERE ${commitGuard}
      ON CONFLICT(account_id,generation,device_id,source_domain)
      DO UPDATE SET sequence=excluded.sequence,journal_through=excluded.journal_through`)
      .bind(...identity, batch.sequence, batch.journal.through, commitId),
    db.prepare(`INSERT INTO jobs
      (account_id,generation,device_id,source_domain,batch_id,state,input_revision)
      SELECT ?,?,?,?,?,'pending',? WHERE ${commitGuard}`)
      .bind(...identity, batch.batchId, batch.journal.through, commitId),
    db.prepare(`INSERT INTO dispatch_outbox
      (account_id,generation,device_id,source_domain,batch_id,state)
      SELECT ?,?,?,?,?,'pending' WHERE ${commitGuard}`)
      .bind(...identity, batch.batchId, commitId),
    // 스킬 사용 평문 집계(콘텐츠 커밋이 있을 때만, 멱등).
    ...skillUsage,
    ...activityCounts,
    db.prepare(`INSERT INTO account_heads(account_id,generation,head_seq)
      SELECT ?,?,0 WHERE ${commitGuard}
      ON CONFLICT(account_id,generation) DO NOTHING`)
      .bind(stream.accountId, stream.generation, commitId),
    db.prepare(`UPDATE account_heads SET head_seq=head_seq+1
      WHERE account_id=? AND generation=? AND ${commitGuard}`)
      .bind(stream.accountId, stream.generation, commitId),
    db.prepare(`INSERT INTO account_changes(account_id,generation,seq,invalidation_kind)
      SELECT account_id,generation,head_seq,'activity' FROM account_heads
      WHERE account_id=? AND generation=? AND ${commitGuard}`)
      .bind(stream.accountId, stream.generation, commitId),
    // The final fence runs after projection, receipt, jobs and changes in this SAME transaction.
    db.prepare(`UPDATE ingest_receipts SET state='projected',projected_through=journal_through,
      change_seq=(SELECT head_seq FROM account_heads WHERE account_id=? AND generation=?)
      WHERE commit_id=? AND state='projecting'`)
      .bind(stream.accountId, stream.generation, commitId),
    db.prepare(`SELECT batch_id AS batchId,payload_hash AS payloadHash,sequence,durable_at AS durableAt,
      projected_through AS projectedThrough,change_seq AS changeSeq,state FROM ingest_receipts
      WHERE account_id=? AND generation=? AND device_id=? AND source_domain=? AND batch_id=?`)
      .bind(...identity, batch.batchId),
  ];
  const content = input.durableContent;
  if (content !== undefined) {
    statements.splice(1, 0,
      db.prepare(`INSERT INTO content_manifests
        (account_id,generation,device_id,source_domain,batch_id,content_hash,total_bytes,
          manifest_json,commit_id)
        SELECT ?,?,?,?,?,?,?,?,? WHERE ${commitGuard}`)
        .bind(...identity, batch.batchId, content.contentHash, content.totalBytes,
          content.manifestJson, commitId, commitId),
      db.prepare(`UPDATE content_uploads SET state='committed'
        WHERE account_id=? AND generation=? AND device_id=? AND source_domain=? AND batch_id=?
        AND object_key IN (SELECT json_extract(value,'$.objectKey')
          FROM json_each(?,'$.chunks')) AND ${commitGuard}`)
        .bind(...identity, batch.batchId, content.manifestJson, commitId),
    );
  }
  try {
    const results = await db.batch(statements);
    return receiptSchema.parse(results.at(-1)?.results[0]);
  } catch (error) {
    if (error instanceof Error) {
      for (const code of ["tenant_fenced", "batch_conflict", "sequence_gap"] as const) {
        if (error.message.includes(code)) throw new ActivityLedgerError(code);
      }
    }
    throw error;
  }
}
