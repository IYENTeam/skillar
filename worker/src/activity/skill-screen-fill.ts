// SPDX-License-Identifier: AGPL-3.0-only
// 스킬 화면용 자료를 예약 실행이 만들고 이어 붙인다. 한 번에 정해진 양만 읽고 저장하므로 기록이 많은 연결은 여러 회에
// 걸쳐 완성된다. 보고서는 ready인 자료만 쓰고, 그 전에는 원본을 모두 읽는다.
import { z } from "zod";
import { contentKinds } from "../../../shared/activity-schema.ts";
import type { ReportScope } from "../../../shared/activity-query.ts";
import { ContentConsentError, currentContentConsent } from "./content-consent.ts";
import type { GrantedContentConsent } from "./content-consent.ts";
import { deviceGrants } from "./content-retention.ts";
import { readBatches } from "./report-batches.ts";
import { keptBatches, READ_WINDOW_MS, readSnapshotPart, snapshotAnchor, snapshotPart, sourceSnapshot } from "./report-source.ts";
import type { KeptBatch, SnapshotPart, SourceKey } from "./report-source.ts";
import { ReportError, reportPrincipal } from "./report-types.ts";
import type { ReportEnv } from "./report-types.ts";
import { addBlocks, emptyState, findScreenState, readScreenState, retainScreenState, saveScreenState, SOURCE, sourceKey } from "./skill-screen-state.ts";
import type { ScreenState } from "./skill-screen-state.ts";
import { SCREEN_ROWS_VERSION } from "./skill-screen-rows.ts";
import { snapshotMembers } from "./snapshot-group.ts";
import { ActivityLedgerError } from "./types.ts";

/** Objects of the source read in one scheduled run, and how long it may go on starting new work. */
const READS_PER_RUN = 1_500, RUN_MS = 60_000;
/** A report reads at most about this many batches itself, plus those of the last minutes. */
const TAIL_BATCHES = 32;
/** A waiting report keeps the revision it was asked for. The copy stays behind it, or the report could not use it. */
const SETTLE_MS = 60_000;
/** Ages pass all the time. Values are right at every read; the copy itself is rewritten at most this often for them. */
const RETIRE_MS = 60 * 60_000;
/** Longer than any report step, so that a report finishes with the copy it started with. */
const RETIRED_MS = 30 * 60_000, ABANDONED_MS = 60 * 60_000;
const LEASE_MS = 15 * 60_000;

const sourceSchema = z.object({ account_id: z.string(), generation: z.number().int(), device_id: z.string(), source_domain: z.string() });
type Source = z.infer<typeof sourceSchema>;

/** One scheduled run. Sources that have work take turns, and a failing one waits longer each time. */
export async function fillSkillScreens(env: ReportEnv, limits: { readonly reads?: number; readonly tail?: number } = {}): Promise<void> {
  await dropWithdrawn(env);
  await sweepScreenObjects(env);
  const now = Date.now(), budget = { left: limits.reads ?? READS_PER_RUN }, tail = limits.tail ?? TAIL_BATCHES;
  const sources = z.array(sourceSchema).parse((await env.ACTIVITY.prepare(`SELECT d.account_id,d.generation,d.device_id,d.source_domain
    FROM device_streams d JOIN tenant_fences f ON f.account_id=d.account_id AND f.generation=d.generation AND f.state='active'
    LEFT JOIN skill_screen_states s ON s.account_id=d.account_id AND s.generation=d.generation
      AND s.device_id=d.device_id AND s.source_domain=d.source_domain
    WHERE s.account_id IS NULL OR (s.retry_at<=?1 AND (s.due=1 OR s.version IS NOT ?2 OR s.expires_at<=?1 OR d.sequence-s.sequence>=?3
      OR s.snapshots<>(SELECT count(*) FROM migration_runs r WHERE r.account_id=d.account_id AND r.generation=d.generation
        AND r.device_id=d.device_id AND r.source_domain=d.source_domain AND r.state='complete')))
    ORDER BY COALESCE(s.checked_at,0) LIMIT 20`).bind(now, SCREEN_ROWS_VERSION, tail).all()).results);
  for (const source of sources) {
    if (budget.left <= 0 || Date.now() - now > RUN_MS) return;
    const key: SourceKey = [source.account_id, source.generation, source.device_id, source.source_domain];
    try {
      // The lease also holds back a source whose run dies without a word.
      const claimed = await env.ACTIVITY.prepare(`INSERT INTO skill_screen_states(account_id,generation,device_id,source_domain,checked_at,retry_at)
        VALUES(?1,?2,?3,?4,?5,?6) ON CONFLICT(account_id,generation,device_id,source_domain)
        DO UPDATE SET checked_at=excluded.checked_at,retry_at=excluded.retry_at WHERE retry_at<=?5`)
        .bind(...key, Date.now(), Date.now() + LEASE_MS).run();
      if (claimed.meta.changes === 0) continue;
      const wait = await fillSource(env, source, budget, tail);
      await env.ACTIVITY.prepare(`UPDATE skill_screen_states SET retry_at=?5,failures=0 WHERE ${SOURCE}`).bind(...key, Date.now() + wait).run();
    } catch (error) {
      // Only names and codes: a message may contain source text.
      console.error("skill screen fill failed", JSON.stringify({ device: source.device_id.slice(0, 6), sourceDomain: source.source_domain,
        error: error instanceof Error ? error.name : "unknown", code: (error as { code?: unknown } | null)?.code }));
      const refused = error instanceof ContentConsentError || error instanceof ActivityLedgerError;
      await env.ACTIVITY.prepare(`UPDATE skill_screen_states SET failures=failures+1,
        retry_at=?5+min(21600000,?6*(1<<min(failures,8))) WHERE ${SOURCE}`).bind(...key, Date.now(), refused ? 3_600_000 : 120_000).run();
    }
  }
}

/** The scope a report of the dashboard has under this consent. */
function dashboardScope(source: Source, consent: GrantedContentConsent): ReportScope {
  const { backfill } = consent;
  return {
    deviceId: source.device_id, sourceDomain: source.source_domain, generation: source.generation, consentVersion: consent.version,
    projectId: `device:${source.device_id}`, rootId: null,
    range: backfill?.range ?? { fromMs: consent.grantedAtMs, toMs: 8_640_000_000_000_000 },
    backfill: backfill === undefined ? null :
      { version: backfill.version, snapshotId: backfill.snapshotId, journalCut: backfill.journalCut },
  } as ReportScope;
}

/** Returns how long the source can wait before it is looked at again. */
async function fillSource(env: ReportEnv, source: Source, budget: { left: number }, tail: number): Promise<number> {
  const principal = reportPrincipal({ accountId: source.account_id, generation: source.generation, deviceId: source.device_id } as Parameters<typeof reportPrincipal>[0]);
  const key = sourceKey(principal, source.source_domain), scope = dashboardScope(source, await currentContentConsent(env.ACCOUNTS, principal, principal));
  const row = await findScreenState(env.ACTIVITY, key);
  if (row === null) return 0;
  const target = z.object({ sequence: z.number().int(), cut: z.number().int() }).nullable().parse(await env.ACTIVITY.prepare(
    `SELECT source_sequence AS sequence,source_cut AS cut FROM runtime_contexts WHERE ${SOURCE} AND received_at_ms<=?5
      ORDER BY sequence DESC LIMIT 1`).bind(...key, Date.now() - SETTLE_MS).first());
  const begin = target === null ? null : await sourceSnapshot(env, key, scope, target.cut);
  // No report can be asked for yet.
  if (target === null || begin === null) return SETTLE_MS;
  const snapshots = z.number().int().parse(await env.ACTIVITY.prepare(`SELECT count(*) AS n FROM migration_runs WHERE ${SOURCE} AND state='complete'`)
    .bind(...key).first("n"));
  const history = begin.backfill !== null, horizon = Date.now() + READ_WINDOW_MS;
  const [members, grants] = await Promise.all([snapshotMembers(env.ACTIVITY, key, begin), deviceGrants(env, principal)]);
  let state: ScreenState | null = null, changed = false, expiresAt = Infinity;
  if (row.state_id !== null && row.version === SCREEN_ROWS_VERSION && row.snapshot_id === begin.snapshotId) {
    // An older runtime than the copy's: a report of it reads the source itself.
    if (row.sequence > target.sequence) return SETTLE_MS;
    budget.left -= row.parts;
    state = await readScreenState(env, principal, key, row, history);
    const retained = state === null ? null : await retainScreenState(env, principal, key, state, members, row, grants, horizon);
    if (retained === null) state = null;
    else ({ changed, expiresAt } = retained);
  }
  const from = state?.header.sequence ?? await snapshotAnchor(env, key, begin, target.sequence);
  const { kept, lost } = await keptBatches(env, key, { after: from, through: target.sequence }, grants, horizon);
  let parts: SnapshotPart[] = [];
  const noSnapshot = { total: members.length, parts: [], expired: false, purged: false };
  if (lost !== null) {
    state = emptyState(begin, history, { sequence: lost.sequence, cut: lost.journalThrough }, lost, noSnapshot);
    changed = true;
    expiresAt = Infinity;
  } else if (state === null || (state.header.lost === null && !state.header.snapshot.expired && state.header.snapshot.parts.length < members.length)) {
    for (const member of members) parts.push(await snapshotPart(env, principal, member, grants, horizon));
    const expired = parts.some(part => part.expired);
    state = expired || state === null ? emptyState(begin, history, { sequence: from, cut: begin.cut }, null, { ...noSnapshot, expired,
      purged: parts.some(part => part.purged), ...(expired ? { parts: parts.map(agesOf) } : {}) }) : state;
    if (expired) parts = [];
    changed = true;
  }
  const { header, rows } = state;
  const progress = async () => undefined;
  for (const part of parts.slice(header.snapshot.parts.length)) {
    if (budget.left <= 0) break;
    budget.left -= part.calls;
    for (const item of await readSnapshotPart(env, principal, part, progress)) rows.apply(item, 0);
    header.snapshot.parts.push(agesOf(part));
  }
  const ready = header.lost !== null || header.snapshot.expired || header.snapshot.parts.length === members.length;
  const batches = ready && (changed || kept.length >= tail) ? affordable([...kept].reverse(), budget) : [];
  if (batches.length > 0) {
    const through = batches.at(-1)!.sequence;
    let { cut } = header;
    await readBatches(env, principal, scope, { sequence: header.sequence, through, journalThrough: null }, batch => {
      if (batch.sequence !== header.sequence + 1 || batch.journal.from > cut) throw new ReportError("source_gap");
      header.sequence = batch.sequence;
      if (batch.journal.through <= cut) return;
      for (const item of batch.rows) if (item.revision > cut) rows.apply(item, batch.sequence);
      cut = batch.journal.through;
    }, progress);
    header.cut = cut;
    addBlocks(header, batches);
    changed = true;
  }
  const more = !ready || header.sequence < target.sequence && kept.length - batches.length >= tail;
  for (const part of header.snapshot.expired || header.lost !== null ? [] : header.snapshot.parts) {
    expiresAt = Math.min(expiresAt, grants.expiry(part.consentVersion, part.oldest));
  }
  for (const batch of batches) expiresAt = Math.min(expiresAt, grants.expiry(batch.consentVersion, batch.createdAt));
  const next = Math.min(8_640_000_000_000_000, Math.max(expiresAt - READ_WINDOW_MS, Date.now() + RETIRE_MS));
  if (!changed) {
    await env.ACTIVITY.prepare(`UPDATE skill_screen_states SET due=0,snapshots=?5,expires_at=?6,snapshot_purges_seen=?7
      WHERE ${SOURCE} AND purged_through=?8 AND snapshot_purges=?7`).bind(...key, snapshots, next, row.snapshot_purges, row.purged_through).run();
  } else {
    await saveScreenState(env, principal, key, row, state, { ready, due: more, snapshots, expiresAt: next });
  }
  return 0;
}
const agesOf = (part: SnapshotPart) => ({ consentVersion: part.member.consentVersion, oldest: part.oldest });

/** The oldest batches this run can still read, at least one. */
function affordable(batches: readonly KeptBatch[], budget: { left: number }): readonly KeptBatch[] {
  let count = 0;
  while (count < batches.length && (count === 0 || budget.left >= batches[count]!.objects)) budget.left -= batches[count++]!.objects;
  return batches.slice(0, count);
}

/** Copies of a disconnected device, a closed account or a withdrawn grant. No report may read them, so none is kept. */
async function dropWithdrawn(env: ReportEnv): Promise<void> {
  const held = z.array(sourceSchema).parse((await env.ACTIVITY.prepare(`SELECT account_id,generation,device_id,source_domain
    FROM skill_screen_states WHERE state_id IS NOT NULL ORDER BY random() LIMIT 2000`).all()).results);
  if (held.length === 0) return;
  const gone = z.array(z.object({ at: z.number().int() })).parse((await env.ACCOUNTS.prepare(`SELECT j.key AS at FROM json_each(?) j
    WHERE NOT EXISTS (SELECT 1 FROM accounts a JOIN devices d ON d.account_id=a.account_id
      JOIN device_consents c ON c.account_id=d.account_id AND c.device_id=d.device_id AND c.generation=a.auth_generation
      WHERE a.account_id=json_extract(j.value,'$.account_id') AND a.auth_generation=json_extract(j.value,'$.generation')
        AND a.state='active' AND d.device_id=json_extract(j.value,'$.device_id') AND d.revoked_at IS NULL
        AND c.version=(SELECT max(v.version) FROM device_consents v WHERE v.account_id=c.account_id AND v.device_id=c.device_id
          AND v.generation=c.generation) AND json_extract(c.consent_json,'$.mode')='managed-content')`)
    .bind(JSON.stringify(held)).all()).results);
  for (const { at } of gone) {
    const { account_id, generation, device_id, source_domain } = held[at]!;
    await env.ACTIVITY.batch([
      // Not the objects of a run that is still writing: their PUT may land after a DELETE. It cannot switch to them any more.
      env.ACTIVITY.prepare(`UPDATE skill_screen_objects SET retired_at=0 WHERE ${SOURCE} AND (retired_at IS NOT NULL OR state_id=(
        SELECT s.state_id FROM skill_screen_states s WHERE s.account_id=?1 AND s.generation=?2 AND s.device_id=?3 AND s.source_domain=?4))`)
        .bind(account_id, generation, device_id, source_domain),
      env.ACTIVITY.prepare(`UPDATE skill_screen_states SET state_id=NULL,version=NULL,ready=0,parts=0,sequence=0,dropped_through=-1,
        due=1,retry_at=?5 WHERE ${SOURCE}`).bind(account_id, generation, device_id, source_domain, Date.now() + 3_600_000),
    ]);
  }
}

/** Objects of replaced copies, and of copies whose run died before it could switch to them. */
export async function sweepScreenObjects(env: ReportEnv, now = Date.now(), limit = 200): Promise<number> {
  const objects = z.array(z.object({ object_key: z.string() })).parse((await env.ACTIVITY.prepare(`SELECT o.object_key FROM skill_screen_objects o
    WHERE o.retired_at<=?1 OR (o.retired_at IS NULL AND o.created_at<=?2 AND NOT EXISTS (SELECT 1 FROM skill_screen_states s
      WHERE s.account_id=o.account_id AND s.generation=o.generation AND s.device_id=o.device_id AND s.source_domain=o.source_domain
        AND s.state_id=o.state_id)) LIMIT ?3`).bind(now - RETIRED_MS, now - ABANDONED_MS, limit).all()).results);
  if (objects.length === 0) return 0;
  const keys = objects.map(object => object.object_key);
  await env.ACTIVITY_RAW.delete(keys);
  await env.ACTIVITY.prepare("DELETE FROM skill_screen_objects WHERE object_key IN (SELECT value FROM json_each(?))").bind(JSON.stringify(keys)).run();
  return keys.length;
}
