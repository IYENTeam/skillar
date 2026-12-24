// SPDX-License-Identifier: AGPL-3.0-only
import { z } from "zod";
import { authorizeUpload } from "../../../shared/activity-consent.ts";
import { ContentContractError, parseContentDocument } from "../../../shared/activity-content.ts";
import type { ContentRow } from "../../../shared/activity-content.ts";
import { sessionEventDetailsItemSchema, sessionEventsSelectionSchema } from "../../../shared/activity-dashboard.ts";
import type { SessionEventDetailsItem } from "../../../shared/activity-dashboard.ts";
import { reportScopeSchema } from "../../../shared/activity-query.ts";
import { ActivityContractError, contentKinds } from "../../../shared/activity-schema.ts";
import { ContentConsentError, contentScope, readContentScope, requireContentConsent } from "./content-consent.ts";
import { activeFence } from "./content-db.ts";
import type { ContentEnv } from "./content-env.ts";
import { ContentStorageError, readContentKey } from "./content-keys.ts";
import { deviceGrants } from "./content-retention.ts";
import { openBatchContent } from "./content-service.ts";
import { ManagedCryptoError } from "./crypto.ts";
import type { ManagedKey } from "./crypto.ts";
import { savedBatch } from "./export-service.ts";
import { MigrationError } from "./migrations.ts";
import { PARALLEL } from "./report-batches.ts";
import { eventValue, initialSnapshotRows, selectedEvent } from "./session-event-detail.ts";
import { ActivityLedgerError, type IngestPrincipal } from "./types.ts";

/**
 * What one request may read from upload batches: stored text plus receipt, and objects. The first batch
 * is always read, so asking again for deferred events always ends. One batch alone is at most 16 MiB
 * in 128 objects, the same as the single event-detail route.
 */
const MAX_READ_BYTES = 8 * 1024 * 1024;
const MAX_READ_OBJECTS = 128;

const requestSchema = reportScopeSchema.extend(sessionEventsSelectionSchema.shape);
const factSchema = z.object({ at: z.number().int(), revision: z.number().int() });
const placeSchema = z.object({
  sequence: z.number().int(), batch_id: z.string(), journal_from: z.number().int(), journal_through: z.number().int(),
  consent_version: z.number().int(), created_at: z.number().nullable(), purged: z.number(),
  bytes: z.number().int().nullable(), objects: z.number().int().nullable(),
});
type Place = z.infer<typeof placeSchema>;
type Lost = Exclude<SessionEventDetailsItem["state"], "ok">;
type Target = {
  readonly selection: Parameters<typeof selectedEvent>[1]; readonly revision: number;
  place?: Place; item?: SessionEventDetailsItem;
};

/** Failures that belong to one batch. Anything else, such as a closed account, fails the request. */
function lostState(error: unknown): Lost {
  if (error instanceof ContentConsentError || error instanceof ActivityContractError) return "not_allowed";
  if (error instanceof ContentStorageError) return error.code === "content_expired" ? "expired" : "missing";
  if (error instanceof ManagedCryptoError || error instanceof ContentContractError || error instanceof MigrationError ||
      error instanceof z.ZodError || error instanceof SyntaxError || error instanceof TypeError) return "missing";
  throw error;
}

function itemOf(rows: readonly ContentRow[], { selection, revision }: Target): SessionEventDetailsItem {
  const { entityKey, kind } = selection, event = selectedEvent(rows, selection, revision);
  const value = event === null || kind === "load" ? null : eventValue(kind, event.data_json);
  const item = sessionEventDetailsItemSchema.safeParse({ entityKey, state: "ok", detail: { kind, value },
    ...(kind === "search" || event?.skill_uri == null ? {} : { skillUri: event.skill_uri }) });
  // Nothing to show is not an answer: a read without a file address must at least name its skill.
  return event === null || !item.success || (value === null && !("skillUri" in item.data)) ?
    { entityKey, state: "missing" } : item.data;
}

/**
 * The event-detail route for up to fifty events of one session, with every upload batch read once.
 * The fence, the current consent, retention and the event versions are checked before the first read
 * and again after the last one; nothing is returned from in between.
 */
export async function readSessionEventDetails(env: ContentEnv, principal: IngestPrincipal, input: unknown) {
  const { sessionId, events, ...scope } = requestSchema.parse(input);
  if (principal.deviceId !== scope.deviceId || principal.generation !== scope.generation ||
      !principal.scopes.includes("activity:read") || principal.scopes.includes("device:manage")) {
    throw new ActivityLedgerError("forbidden");
  }
  const authorize = async () => {
    await activeFence(env.ACTIVITY, principal);
    return requireContentConsent(env.ACCOUNTS, principal, contentScope(scope, contentKinds));
  };
  const consent = await authorize();
  const identity = [principal.accountId, principal.generation, principal.deviceId, scope.sourceDomain];
  const revisions = async () => new Map(z.array(factSchema).parse((await env.ACTIVITY.prepare(`SELECT e.key AS at,f.revision
    FROM json_each(?) e CROSS JOIN event_facts f WHERE f.account_id=? AND f.generation=? AND f.device_id=? AND f.source_domain=?
      AND f.entity_key=json_extract(e.value,'$.entityKey') AND f.session_id=?
      AND f.timestamp_ms=json_extract(e.value,'$.timestampMs') AND f.kind=json_extract(e.value,'$.kind')`)
    .bind(JSON.stringify(events), ...identity, sessionId).all()).results).map(row => [row.at, row.revision]));
  const before = await revisions();
  const targets = events.flatMap((event, at): Target[] => {
    const revision = before.get(at);
    return revision === undefined ? [] : [{ selection: { ...event, sessionId }, revision }];
  });
  if (targets.length > 0) {
    await readTargets();
    const after = await revisions();
    const changed = new Set(events.filter((_, at) => before.get(at) !== after.get(at)).map(event => event.entityKey));
    for (const target of targets) if (changed.has(target.selection.entityKey)) lose([target], "missing");
  }
  // A grant that changed while batches were read must not release what the old one allowed.
  if (JSON.stringify(await authorize()) !== JSON.stringify(consent)) throw new ContentConsentError();
  const items = new Map(targets.map(target => [target.selection.entityKey, target.item]));
  return { schemaVersion: 1 as const, events: events.map(({ entityKey }): SessionEventDetailsItem =>
    items.get(entityKey) ?? { entityKey, state: "missing" }) };

  function lose(lost: readonly Target[], state: Lost) {
    for (const target of lost) target.item = { entityKey: target.selection.entityKey, state };
  }

  async function readTargets() {
    const wanted = targets.map(target => target.revision);
    const places = z.array(placeSchema).parse((await env.ACTIVITY.prepare(`SELECT r.sequence,r.batch_id,r.journal_from,r.journal_through,
        json_extract(r.metadata_json,'$.consentVersion') AS consent_version,
        (SELECT min(u.created_at) FROM content_uploads u WHERE u.account_id=r.account_id AND u.generation=r.generation
          AND u.device_id=r.device_id AND u.source_domain=r.source_domain AND u.batch_id=r.batch_id) AS created_at,
        EXISTS(SELECT 1 FROM content_uploads u WHERE u.account_id=r.account_id AND u.generation=r.generation
          AND u.device_id=r.device_id AND u.source_domain=r.source_domain AND u.batch_id=r.batch_id
          AND u.state IN ('purging','purged')) AS purged,
        m.total_bytes+length(CAST(r.metadata_json AS BLOB))+length(CAST(m.manifest_json AS BLOB)) AS bytes,
        json_array_length(m.manifest_json,'$.chunks') AS objects
      FROM ingest_receipts r LEFT JOIN content_manifests m
        ON m.account_id=r.account_id AND m.generation=r.generation AND m.device_id=r.device_id
        AND m.source_domain=r.source_domain AND m.batch_id=r.batch_id AND m.commit_id=r.commit_id
      WHERE r.account_id=? AND r.generation=? AND r.device_id=? AND r.source_domain=? AND r.state='projected'
        AND r.journal_from<=? AND r.journal_through>=?
        AND EXISTS(SELECT 1 FROM json_each(?) w WHERE w.value BETWEEN r.journal_from AND r.journal_through)
        AND json_extract(r.metadata_json,'$.projectId')=? AND json_extract(r.metadata_json,'$.rootId') IS ?`)
      .bind(...identity, Math.max(...wanted), Math.min(...wanted), JSON.stringify(wanted), scope.projectId, scope.rootId)
      .all()).results);
    for (const target of targets) {
      target.place = places.find(place => place.journal_from <= target.revision && target.revision <= place.journal_through);
    }
    const grants = await deviceGrants(env, principal);
    const expired = (place: Place, current: typeof grants) => current.expiry(place.consent_version, place.created_at) <= Date.now();
    const chosen = new Map<number, Target[]>();
    let bytes = 0, objects = 0;
    for (const target of targets) {
      const { place } = target;
      if (place === undefined) continue;
      const sharing = chosen.get(place.sequence);
      if (sharing !== undefined) { sharing.push(target); continue; }
      if (place.purged === 1 || expired(place, grants)) lose([target], "expired");
      else if (place.bytes === null || place.objects === null) lose([target], "missing");
      else if (chosen.size > 0 && (bytes + place.bytes > MAX_READ_BYTES || objects + place.objects > MAX_READ_OBJECTS)) {
        lose([target], "deferred");
      } else {
        chosen.set(place.sequence, [target]);
        bytes += place.bytes;
        objects += place.objects;
      }
    }
    if (chosen.size > 0) await readChosen(chosen);
    const snapshot = targets.filter(target => target.place === undefined);
    if (snapshot.length > 0) {
      const keys = new Set(snapshot.map(({ selection, revision }) => JSON.stringify([JSON.stringify([selection.entityKey]), revision])));
      const rows = await initialSnapshotRows(env, principal, scope, Math.min(...snapshot.map(target => target.revision)),
        row => row.table === "events" && keys.has(JSON.stringify([row.key, row.revision]))).catch(lostState);
      if (typeof rows === "string") lose(snapshot, rows);
      else for (const target of snapshot) target.item = itemOf(rows, target);
    }
    if (chosen.size === 0) return;
    // Retention may have reached a batch while it was read.
    const purged = new Set(z.array(z.object({ batch_id: z.string() })).parse((await env.ACTIVITY.prepare(`SELECT DISTINCT u.batch_id
      FROM json_each(?) b CROSS JOIN content_uploads u WHERE u.account_id=? AND u.generation=? AND u.device_id=? AND u.source_domain=?
        AND u.batch_id=b.value AND u.state IN ('purging','purged')`)
      .bind(JSON.stringify([...chosen.values()].map(([first]) => first?.place?.batch_id)), ...identity).all()).results)
      .map(row => row.batch_id));
    const current = await deviceGrants(env, principal);
    for (const read of chosen.values()) {
      const place = read[0]?.place;
      if (place === undefined || purged.has(place.batch_id) || expired(place, current)) lose(read, "expired");
    }
  }

  async function readChosen(chosen: ReadonlyMap<number, readonly Target[]>) {
    const keys = new Map<number, Promise<ManagedKey>>();
    const readKey = (version: number) => {
      let key = keys.get(version);
      if (key === undefined) keys.set(version, key = readContentKey(env.ACTIVITY, principal, env.CONTENT_KEYRING, version));
      return key;
    };
    const saved = (await env.ACTIVITY.prepare(`SELECT r.metadata_json,m.manifest_json,
        r.batch_id AS batchId,r.payload_hash AS payloadHash,r.sequence,r.durable_at AS durableAt,
        r.projected_through AS projectedThrough,r.change_seq AS changeSeq,r.state
      FROM json_each(?) s CROSS JOIN ingest_receipts r JOIN content_manifests m
        ON m.account_id=r.account_id AND m.generation=r.generation AND m.device_id=r.device_id
        AND m.source_domain=r.source_domain AND m.batch_id=r.batch_id AND m.commit_id=r.commit_id
      WHERE r.account_id=? AND r.generation=? AND r.device_id=? AND r.source_domain=? AND r.sequence=s.value
        AND r.state='projected'`).bind(JSON.stringify([...chosen.keys()]), ...identity).all()).results;
    const read = async (raw: Record<string, unknown>) => {
      const sharing = chosen.get(Number(raw["sequence"])) ?? [];
      try {
        const { batch, manifestJson } = await savedBatch(raw, principal, scope.sourceDomain);
        const allowed = readContentScope(consent, contentScope(batch, consent.contentKinds));
        // Refuse before the object is fetched, not after it is decrypted.
        authorizeUpload(consent, allowed);
        const { rows } = parseContentDocument(await openBatchContent(env, principal, manifestJson, readKey), consent, allowed);
        for (const target of sharing) target.item = itemOf(rows, target);
      } catch (error) {
        lose(sharing, lostState(error));
      }
    };
    for (let start = 0; start < saved.length; start += PARALLEL) {
      await Promise.all(saved.slice(start, start + PARALLEL).map(read));
    }
  }
}
