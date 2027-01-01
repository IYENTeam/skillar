// SPDX-License-Identifier: AGPL-3.0-only
// 세션 화면과 개요가 보고서(report-source.ts)와 같은 보존 기준을 쓰게 하는 경계. 읽을 때 거르며 아무것도 지우지 않는다.
import { z } from "zod";
import type { reportScopeSchema } from "../../../shared/activity-query.ts";
import { contentTables } from "../../../shared/activity-content.ts";
import { migrationBeginSchema } from "../../../shared/activity-sync.ts";
import { deviceGrants } from "./content-retention.ts";
import type { ContentEnv } from "./content-env.ts";
import { READ_WINDOW_MS } from "./report-source.ts";
import type { IngestPrincipal } from "./types.ts";
import { groupComplete, snapshotMembers } from "./snapshot-group.ts";

const consentVersions = z.array(z.object({ version: z.number().int() }));

/** 이 revision 이하의 기록은 보존 기간이 지났다. 0이면 지난 것이 없다.
 *  보고서와 같이, 업로드 시각으로 만료된 마지막 배치의 journal_through까지를 빼고,
 *  그런 배치가 없는데 첫 스냅샷이 만료됐으면 스냅샷의 cut까지를 뺀다. */
export async function expiredRevision(
  env: ContentEnv, principal: IngestPrincipal, scope: z.infer<typeof reportScopeSchema>,
): Promise<number> {
  const device = { ...principal, deviceId: scope.deviceId, generation: scope.generation };
  const identity = [principal.accountId, scope.generation, scope.deviceId, scope.sourceDomain];
  const versions = consentVersions.parse((await env.ACCOUNTS.prepare(`SELECT version FROM device_consents
    WHERE account_id=? AND generation=? AND device_id=?`)
    .bind(principal.accountId, scope.generation, scope.deviceId).all()).results);
  const grants = await deviceGrants(env, device), horizon = Date.now() + READ_WINDOW_MS;
  // 동의 버전마다, 이 시각까지 올라온 업로드는 만료다. 보존 일수를 모르는 동의의 기록은 건드리지 않는다.
  const uploadedBy: Record<string, number> = {};
  for (const { version } of versions) {
    const kept = grants.expiry(version, 0);
    if (kept > 0) uploadedBy[version] = horizon - kept;
  }
  const cutoffs = JSON.stringify(uploadedBy);
  const expired = (consentVersion: string) => `HAVING MAX(u.state IN ('purging','purged'))=1
    OR MIN(u.created_at)<=(SELECT value FROM json_each(?) WHERE key=CAST(${consentVersion} AS TEXT))`;
  const snapshot = await env.ACTIVITY.prepare(`SELECT snapshot_id,begin_json FROM migration_runs r
    WHERE ${groupComplete("r")} AND account_id=? AND generation=? AND device_id=? AND source_domain=? AND state='complete'
      AND json_extract(begin_json,'$.projectId')=? AND json_extract(begin_json,'$.rootId') IS ?
    ORDER BY cut DESC,json_extract(begin_json,'$.counts.recording_clock') DESC,snapshot_id LIMIT 1`)
    .bind(...identity, scope.projectId, scope.rootId).first<{ snapshot_id: string; begin_json: string }>();
  const begin = snapshot === null ? null : migrationBeginSchema.parse(JSON.parse(snapshot.begin_json));
  const anchor = begin === null ? 0 : (await env.ACTIVITY.prepare(`SELECT COALESCE(max(sequence),0) AS sequence
    FROM ingest_receipts WHERE account_id=? AND generation=? AND device_id=? AND source_domain=?
      AND state='projected' AND projected_through<=?`)
    .bind(...identity, begin.cut).first<{ sequence: number }>())?.sequence ?? 0;
  const batch = await env.ACTIVITY.prepare(`SELECT r.journal_through AS through FROM ingest_receipts r
    JOIN content_uploads u USING (account_id,generation,device_id,source_domain,batch_id)
    WHERE r.account_id=? AND r.generation=? AND r.device_id=? AND r.source_domain=? AND r.sequence>?
    GROUP BY r.sequence ${expired("json_extract(r.metadata_json,'$.consentVersion')")}
    ORDER BY r.sequence DESC LIMIT 1`).bind(...identity, anchor, cutoffs).first<{ through: number }>();
  if (batch !== null) return batch.through;
  if (begin === null) return 0;
  const members = await snapshotMembers(env.ACTIVITY, identity, begin);
  if (!members.some(member => contentTables.some(table => (member.counts[table] ?? 0) > 0))) return 0;
  for (const member of members) {
    const page = await env.ACTIVITY.prepare(`SELECT 1 AS x FROM migration_pages p
      JOIN content_uploads u USING (account_id,generation,device_id,source_domain,batch_id)
      WHERE p.account_id=? AND p.generation=? AND p.device_id=? AND p.source_domain=? AND p.snapshot_id=?
      GROUP BY p.page_index ${expired("?")} LIMIT 1`)
      .bind(...identity, member.snapshotId, cutoffs, member.consentVersion).first();
    if (page !== null) return begin.cut;
  }
  return 0;
}
