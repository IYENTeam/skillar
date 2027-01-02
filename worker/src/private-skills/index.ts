// SPDX-License-Identifier: AGPL-3.0-only
import { dashboardProviderHint, hasSearchProvider, selectPrivateSkills, SearchProviderError, type ProviderDiagnostic } from "../../../shared/search/agent.ts";
import { composeDiscovery, mapDiscoveryRefs } from "../../../shared/search/discovery.ts";
import { packSearchEntries } from "../../../shared/search/pack-recommendation.ts";
import { loadPrivatePacks, searchPrivatePacks } from "../activity/private-packs-read.ts";
import { PrivatePackStore } from "../activity/private-packs-store.ts";
import { accountSearchProvider } from "./search-provider.ts";
import { DurableObject } from "cloudflare:workers";
import { z } from "zod";
import {
  PRIVATE_SKILL_SERVICE_PREFIX, PRIVATE_SEARCH_PROVIDER_MODEL_HEADER, PRIVATE_SKILL_MAX_URI_LENGTH,
  privateSkillIdSchema, privateSkillDigestSchema, } from "../../../shared/private-skills.ts";
import { requestPrincipal, requireAuthority } from "./authority.ts";
import { PrivateSkillError, privateHeaders } from "./contracts.ts";
import type { CatalogEnv } from "./contracts.ts";
import { privateFailure, privateJson } from "./http.ts";
import { PrivateSkillStore } from "./store.ts";
import { publish, changeHead, pinVersion } from "./mutations.ts";
import { deleteSkill, deleteVersion } from "./deletion.ts";
import { exportVersion, readResource, readSkillFiles } from "./objects.ts";
import { createPrivateSkillSearch } from "./search-index.ts";
import { admitPrivateSkill } from "./rate-limit.ts";
import { mcpCatalog, mcpSearchAssignments } from "./mcp.ts";
import { publicSearchEntries, publicSkillPrefix } from "../private-mcp/public-catalog.ts";
import { NoPublishedReleaseError } from "../release-reader.ts";
import { mcpSearchSchema } from "../private-mcp/catalog-contracts.ts";
import { mcpObservationPath, recordMcpObservation } from "../private-mcp/telemetry-api.ts";
import { dispatchAccountControls } from "../activity/event-controls.ts";
import { deletionTargetSchema } from "../../../shared/activity-deletion.ts";
import { storedDeletion } from "../activity/deletion-store.ts";
import { mcpSearchTiming, mcpSearchTimingHeader } from "./search-timing.ts";
import { countSearchFailure, reportSearchFailure, searchAlertActor } from "./search-alert.ts";
export { privateSkillsRequest } from "./api.ts";

const searchSchema = z.strictObject({
  query: z.string().max(4096), mode: z.enum(["discovery", "automatic", "explicit"]),
  limit: z.number().int().min(1).max(50),
}).readonly();
const resourceSchema = z.strictObject({
  uri: z.string().min(1).max(PRIVATE_SKILL_MAX_URI_LENGTH),
  name: z.string().min(1).max(PRIVATE_SKILL_MAX_URI_LENGTH).optional(),
}).readonly();
const skillFilesSchema = z.strictObject({
  uris: z.array(z.string().min(1).max(PRIVATE_SKILL_MAX_URI_LENGTH)).min(1).max(100),
}).readonly();
const prefix = PRIVATE_SKILL_SERVICE_PREFIX;
const handles = (path: string) => path === prefix || path.startsWith(`${prefix}/`);

/** One actor per account, across generations, serializes the complete async operation. */
const recordingTurnMs = 45_000;
/** A save still running after this is answered as accepted, so no caller's time limit can cut it off. */
const recordAnswerMs = 1_000;
const unsavedPrefix = "mcp-unsaved:", unsavedCheckMs = 30_000;
/** Cloudflare keeps an object in memory for one pending operation this long at most. */
const unsavedLimitMs = 15 * 60_000;
const observationKind = (body: ArrayBuffer | null) => {
  try { return (JSON.parse(new TextDecoder().decode(body ?? undefined)) as { kind?: unknown }).kind === "read" ? "read" : "search"; }
  catch { return "unknown"; }
};

export class PrivateSkillCatalog extends DurableObject<CatalogEnv> {
  /** Recording takes its own turns: a slow save must not hold this account's searches and reads. */
  private recording: Promise<unknown> = Promise.resolve();
  /** Saves this instance answered as accepted and has not finished, with when it did. */
  private readonly unsaved = new Map<string, number>();
  /** Outside blockConcurrencyWhile: a save cannot finish while the object is blocked waiting for it. */
  private async recordingDone(): Promise<void> {
    let turn: Promise<unknown>;
    do { turn = this.recording; await turn; } while (turn !== this.recording);
  }
  /** An accepted save whose instance was reset, or which never settles, has nobody else to count it. */
  async alarm(): Promise<void> {
    let waiting = false;
    for (const [key, kind] of await this.ctx.storage.list<string>({ prefix: unsavedPrefix })) {
      const since = this.unsaved.get(key);
      if (since !== undefined && Date.now() - since < unsavedLimitMs) { waiting = true; continue; }
      console.warn("mcp_record_missed", kind, since === undefined ? "interrupted" : "unfinished");
      this.unsaved.delete(key);
      await this.ctx.storage.delete(key);
    }
    if (waiting) await this.ctx.storage.setAlarm(Date.now() + unsavedCheckMs);
  }
  private async record(request: Request): Promise<Response> {
    // The record carries when the search or read asked for it, not when its turn to be saved came.
    const requestedAt = Date.now();
    // Read before queueing: a body left unread is lost once the caller has stopped waiting.
    const body = request.method === "POST" ? await request.arrayBuffer() : null;
    const held = new Request(request.url, { method: request.method, headers: request.headers, body });
    const key = `${unsavedPrefix}${crypto.randomUUID()}`;
    let accepted = false;
    const previous = this.recording;
    const turn = previous.then(async () => {
      let response: Response, reason: string | undefined;
      try { response = await this.dispatch(held, undefined, requestedAt); }
      catch (error) {
        const failure = error as { name?: string; code?: unknown };
        console.error("mcp_observation_failed", failure.name, String(failure.code ?? ""));
        reason = failure.name;
        response = privateFailure(error);
      }
      // A caller told "accepted" cannot count this loss, so it is counted here.
      // The alarm may have counted it already.
      if (accepted && this.unsaved.delete(key)) {
        if (!response.ok) console.warn("mcp_record_missed", observationKind(body), reason ?? `status_${response.status}`);
        await this.ctx.storage.delete(key);
      }
      return response;
    });
    // A save that never settles gives up its turn, so later ones can still be recorded.
    // Its time starts when its save does: time spent queueing must not let the next save overlap it.
    this.recording = previous.then(() => new Promise(resolve => {
      const release = setTimeout(resolve, recordingTurnMs);
      void turn.finally(() => { clearTimeout(release); resolve(undefined); });
    }));
    let timer: ReturnType<typeof setTimeout> | undefined;
    const early = await Promise.race([turn, new Promise<undefined>(resolve => {
      timer = setTimeout(() => {
        accepted = true;
        this.unsaved.set(key, Date.now());
        void this.ctx.storage.put(key, observationKind(body));
        void this.ctx.storage.getAlarm().then(async at => {
          if (at === null) await this.ctx.storage.setAlarm(Date.now() + unsavedCheckMs);
        });
        resolve(undefined);
      }, recordAnswerMs);
    })]);
    clearTimeout(timer);
    // The save goes on in this object, however long it takes.
    return early ?? new Response(null, { status: 202, headers: privateHeaders });
  }
  fetch(request: Request): Promise<Response> {
    if (new URL(request.url).pathname === mcpObservationPath) return this.record(request);
    const timing = this.env.MCP_SEARCH_PROVIDER_DIAGNOSTICS === "1" &&
      request.method === "POST" && new URL(request.url).pathname === `${prefix}/mcp/search`
      ? mcpSearchTiming(request.headers.get(mcpSearchTimingHeader), Date.now()) : undefined;
    const run = () => this.ctx.blockConcurrencyWhile(async () => {
      timing?.mark("doEnteredAtMs");
      try { return await this.dispatch(request, timing); }
      catch (error) { return privateFailure(error); }
      finally { timing?.report(); }
    });
    return new URL(request.url).pathname === `${prefix}/purge` ? this.recordingDone().then(run) : run();
  }
  /** Runs only on the one reserved instance that counts search failures for the whole Worker. */
  async searchFailed(stage: string): Promise<void> {
    if (!this.env.PRIVATE_SKILL_CATALOG.idFromName(searchAlertActor).equals(this.ctx.id)) {
      throw new PrivateSkillError(403, "wrong_account");
    }
    await countSearchFailure(this.ctx.storage, this.env, stage);
  }
  private async dispatch(request: Request, pendingTiming: ReturnType<typeof mcpSearchTiming>,
    requestedAt = Date.now()): Promise<Response> {
    const purgeUrl = new URL(request.url);
    if (purgeUrl.origin === "https://activity.internal" && purgeUrl.pathname === `${prefix}/purge` &&
        request.method === "POST") {
      const target = deletionTargetSchema.parse(await privateJson(request));
      if (!this.env.PRIVATE_SKILL_CATALOG.idFromName(target.accountId).equals(this.ctx.id) ||
          await storedDeletion(this.env.ACCOUNTS, target) === null) {
        throw new PrivateSkillError(403, "account_not_revoked");
      }
      createPrivateSkillSearch(this.ctx.storage).rebuild([]);
      await this.ctx.storage.deleteAll();
      return Response.json({ purged: true }, { headers: privateHeaders });
    }
    if (this.env.PRIVATE_SKILLS_ENABLED !== "true") throw new PrivateSkillError(404, "not_found");
    const principal = requestPrincipal(request, this.env), url = new URL(request.url);
    const observation = url.pathname === mcpObservationPath;
    if (!handles(url.pathname) && !observation) throw new PrivateSkillError(404, "not_found");
    if (!this.env.PRIVATE_SKILL_CATALOG.idFromName(principal.accountId).equals(this.ctx.id)) {
      throw new PrivateSkillError(403, "wrong_account");
    }
    if (url.search) throw new PrivateSkillError(400, "invalid_request");
    if (observation) {
      await requireAuthority(this.env, principal, "skills:read");
      admitPrivateSkill(this.ctx.storage, principal, "read");
      // A connection revoked while the save ran is refused even when the save failed for that reason.
      const response = await recordMcpObservation(request, this.env, principal, requestedAt).catch(async (error: unknown) => {
        await requireAuthority(this.env, principal, "skills:read");
        throw error;
      });
      await requireAuthority(this.env, principal, "skills:read");
      return response;
    }
    const path = url.pathname.slice(prefix.length), method = request.method;
    const mcpSearch = path === "/mcp/search" && method === "POST";
    const search = (path === "/search" && method === "POST") || mcpSearch;
    const resource = path === "/resources/read" && method === "POST";
    const skillFiles = path === "/resources/skill-files" && method === "POST";
    const read = method === "GET" || search || resource || skillFiles;
    const store = new PrivateSkillStore(this.env, principal, read ? "skills:read" : "skills:write");
    await store.live();
    pendingTiming?.mark("authorityCheckedAtMs");
    admitPrivateSkill(this.ctx.storage, principal, search ? "search" : read ? "read" : "write");
    let output: unknown;
    let deleted = false;
    if (path === "/identity" && method === "GET") output = {
      accountId: principal.accountId, generation: principal.generation,
      deviceId: principal.deviceId, scopes: principal.scopes,
    };
    else if ((path === "" || path === "/") && method === "GET") output = await store.catalog();
    else if (path === "/mcp/catalog" && method === "GET") output = await mcpCatalog(store);
    else if (path === "/search-provider" && principal.kind === "browser") {
      const provider = accountSearchProvider(this.ctx.storage, store);
      const includeModel = request.headers.get(PRIVATE_SEARCH_PROVIDER_MODEL_HEADER) === "1";
      if (method === "GET") output = await provider.status(includeModel);
      else if (method === "POST") output = await provider.write(await privateJson(request), includeModel);
      else if (method === "DELETE") output = await provider.remove();
      else throw new PrivateSkillError(405, "method_not_allowed");
    } else if (search) {
      const body = await privateJson(request);
      const mcpInput = mcpSearch ? mcpSearchSchema.parse(body) : undefined;
      const contextual = mcpInput?.current_task !== undefined;
      const timing = contextual && principal.kind === "mcp" ? pendingTiming : undefined;
      const discoveryEnabled = principal.kind === "mcp" && contextual && request.headers.get("x-skillar-discovery-version") === "1";
      timing?.activate(discoveryEnabled);
      const input = mcpInput === undefined ? { ...searchSchema.parse(body), offset: 0 } : {
        ...mcpInput, ...(contextual ? { query: `Current task: ${mcpInput.current_task}\nNext action: ${mcpInput.next_action}` } : {}),
      };
      const settings = await accountSearchProvider(this.ctx.storage, store).read();
      timing?.mark("providerSettingsReadAtMs");
      if (contextual && !hasSearchProvider(settings)) {
        throw new PrivateSkillError(424, "search_provider_not_configured");
      }
      const packPreview = principal.kind === "mcp" && contextual && input.mode !== "automatic" &&
        request.headers.get("x-skillar-pack-preview") === "1";
      const packStore = packPreview ? new PrivatePackStore({ ...this.env,
        CONTENT_KEYRING: this.env.CONTENT_KEYRING ?? "",
      }, principal, "skills:read") : undefined;
      const packEntries = async () => packStore === undefined ? [] : packSearchEntries(await searchPrivatePacks(packStore, {
        query: mcpInput!.next_action!, mode: "discovery", offset: 0, limit: 8,
      }, "recommendation"));
      let offeredPacks: Awaited<ReturnType<typeof packEntries>> = [];
      const assignments = mcpSearch ? await mcpSearchAssignments(store) : null;
      timing?.mark("assignmentsReadAtMs");
      const checkAssignments = async () => {
          if (assignments !== null && JSON.stringify(assignments) !== JSON.stringify(await mcpSearchAssignments(store))) {
            throw new PrivateSkillError(409, "assignments_changed");
          }
        };
      const observed = mcpSearch && principal.kind === "mcp";
      const correlation = timing ? { requestId: timing.requestId, discoveryV1: discoveryEnabled } : {};
      let failure: Omit<Extract<ProviderDiagnostic, { outcome: "failure" }>, "outcome"> | undefined;
      try {
        const { total, discovery, planDetail, ...result } = await selectPrivateSkills({ settings,
          input: packPreview ? { ...input, offset: 0, limit: 1 } : input, publicOnly: true, requireQuery: true,
          signal: request.signal, setupHint: dashboardProviderHint, explain: mcpSearch, discovery: discoveryEnabled,
          ...(observed ? {
            onProviderDiagnostic: diagnostic => {
              const { outcome, ...fields } = diagnostic;
              if (diagnostic.outcome === "failure") failure = { ...fields, stage: diagnostic.stage };
              else {
                // Always counted; carries no query or model answer.
                if (diagnostic.discoveryFallback) console.info({ event: "mcp_search_discovery_fallback", ...correlation });
                if (contextual && this.env.MCP_SEARCH_PROVIDER_DIAGNOSTICS === "1") {
                  console.info({ event: "mcp_search_provider_success", ...correlation, ...fields });
                }
              }
            },
          } : {}),
          candidates: async () => {
            // The model is offered only what an MCP connection may read: nothing unassigned can be named, ranked or counted.
            const entries = assignments !== null ? assignments.map(([, entry]) => entry) : await store.projection();
            timing?.mark("privateCandidatesReadAtMs");
            const bucket = mcpSearch ? this.env.PUBLIC_SKILLS_BUCKET : undefined;
            const publicEntries = bucket === undefined ? [] : await publicSearchEntries(bucket).catch(error => {
              if (request.signal.aborted) throw error;
              if (this.env.ALLOW_UNPUBLISHED_PUBLIC_CATALOG === "true" && error instanceof NoPublishedReleaseError) return [];
              throw new PrivateSkillError(503, "public_catalog_unavailable");
            });
            timing?.mark("publicCandidatesReadAtMs");
            offeredPacks = await packEntries();
            timing?.mark("packCandidatesReadAtMs");
            await store.live();
            timing?.mark("candidatesReadyAtMs");
            // One skill per name: the version this connection was assigned stands for the public one (IYEN-369).
            const assignedNames = new Set(entries.map(entry => entry.name));
            return [...entries, ...publicEntries.filter(entry => !assignedNames.has(entry.name)), ...offeredPacks];
          },
        });
        timing?.mark("selectionReadyAtMs");
        if (!discoveryEnabled) await checkAssignments();
        const best = result.candidates[0];
        const chosenPack = best?.uri.startsWith("pack://private/") ? best : undefined;
        if (offeredPacks.length && JSON.stringify(offeredPacks) !== JSON.stringify(await packEntries())) {
          throw new PrivateSkillError(409, "pack_candidates_changed");
        }
        const packRecommendation = chosenPack?.reason ? {
          kind: "pack", packs: [{ uri: chosenPack.uri, digest: chosenPack.digest }], reason: chosenPack.reason,
        } : undefined;
        const publicBucket = this.env.PUBLIC_SKILLS_BUCKET;
        const hasPublicRefs = discovery?.axes.some(axis => axis.candidates.some(ref => ref.uri.startsWith(publicSkillPrefix)));
        const currentPublic = new Map(hasPublicRefs && publicBucket ?
          (await publicSearchEntries(publicBucket)).map(ref => [ref.uri, ref.digest]) : []);
        const packRef = packRecommendation?.packs[0];
        const loadedPack = discovery && packRef && packStore ?
          await loadPrivatePacks(packStore, { packs: [packRef] }) : undefined;
        if (discoveryEnabled) {
          await store.live();
          await checkAssignments();
        }
        timing?.mark("referencesCheckedAtMs");
        const checkedDiscovery = discovery && mapDiscoveryRefs(discovery, ref =>
          !ref.uri.startsWith(publicSkillPrefix) || currentPublic.get(ref.uri) === ref.digest ? ref : null);
        const composed = checkedDiscovery && composeDiscovery(checkedDiscovery, ref => planDetail?.(ref),
          loadedPack && packRef && chosenPack?.reason ? { ref: packRef, reason: chosenPack.reason, members: loadedPack.members } : undefined);
        // Do not put task context into the consented search observation.
        output = mcpSearch ? { ...result, ...(contextual ? { query: "" } : {}), total,
          candidates: result.candidates.filter(candidate => !candidate.uri.startsWith("pack://private/")),
          ...(composed === undefined ? {} : { discovery: composed.discovery,
            ...(composed.recommendation ? { discoveryRecommendation: composed.recommendation } : {}) }),
          ...(packRecommendation === undefined ? {} : { packRecommendation }),
          ...(result.abstained?.reason === "no_overlap" && hasSearchProvider(settings)
            ? { abstained: { reason: "no_overlap", hint: "검색 결과가 없습니다. 다른 검색어로 다시 시도해 주세요." } } : {}),
        } : result;
        timing?.mark("responseAssembledAtMs");
        timing?.correlate(result.traceId);
      } catch (error) {
        if (error instanceof SearchProviderError) {
          if (observed) {
            // No diagnostic means the request was refused before it reached the provider.
            const fields = failure ?? { stage: "request_setup" };
            console.warn({ event: "mcp_search_provider_failure", ...correlation, ...fields });
            this.ctx.waitUntil(reportSearchFailure(this.env, fields.stage));
          }
          if (contextual && error.timedOut) throw new PrivateSkillError(504, "search_provider_timeout");
          throw new PrivateSkillError(502, "search_provider_unavailable");
        }
        throw error;
      }
    } else if (resource) {
      const { uri, name } = resourceSchema.parse(await privateJson(request));
      output = await readResource(store, uri, name);
    } else if (skillFiles) {
      output = await readSkillFiles(store, skillFilesSchema.parse(await privateJson(request)).uris);
    } else {
      const segments = path.split("/");
      const skillId = privateSkillIdSchema.parse(segments[1]);
      if (segments.length === 2 && method === "GET") output = await store.detail(skillId);
      else if (segments.length === 2 && method === "DELETE") {
        await deleteSkill(store, skillId, await privateJson(request)); deleted = true;
      } else if (segments.length === 3 && method === "POST") {
        const body = await privateJson(request);
        switch (segments[2]) {
          case "versions": output = await publish(store, skillId, body); break;
          case "head": output = await changeHead(store, skillId, body); break;
          case "pins": output = await pinVersion(store, skillId, body); break;
          default: throw new PrivateSkillError(404, "not_found");
        }
      } else if (segments.length === 4 && segments[2] === "versions") {
        const digest = privateSkillDigestSchema.parse(segments[3]);
        if (method === "GET") output = await exportVersion(store, skillId, digest);
        else if (method === "DELETE") output = await deleteVersion(store, { skillId, digest }, await privateJson(request));
        else throw new PrivateSkillError(405, "method_not_allowed");
      } else throw new PrivateSkillError(404, "not_found");
    }
    // The primary outbox survives a failed relay; a successful mutation never loses its event.
    if (!read) await dispatchAccountControls(this.env);
    // Revocation during R2 IO, projection work, or relay must never leak an output.
    await store.live();
    pendingTiming?.mark("finalAuthorityCheckedAtMs");
    return Response.json(deleted ? { deleted: true } : output, { headers: privateHeaders });
  }
}
