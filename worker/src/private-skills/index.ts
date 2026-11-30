// SPDX-License-Identifier: AGPL-3.0-only
import { selectPrivateSkills, SearchProviderError } from "../../../shared/search/agent.ts";
import { accountSearchProvider } from "./search-provider.ts";
import { DurableObject } from "cloudflare:workers";
import { z } from "zod";
import {
  PRIVATE_SKILL_SERVICE_PREFIX, PRIVATE_SKILL_MAX_URI_LENGTH, privateSkillIdSchema, privateSkillDigestSchema,
} from "../../../shared/private-skills.ts";
import { requestPrincipal, requireAuthority } from "./authority.ts";
import { PrivateSkillError, privateHeaders } from "./contracts.ts";
import type { CatalogEnv } from "./contracts.ts";
import { privateFailure, privateJson } from "./http.ts";
import { PrivateSkillStore } from "./store.ts";
import { publish, changeHead, pinVersion } from "./mutations.ts";
import { deleteSkill, deleteVersion } from "./deletion.ts";
import { exportVersion, readResource } from "./objects.ts";
import { createPrivateSkillSearch } from "./search-index.ts";
import type { PrivateSkillSearch } from "./search-index.ts";
import { admitPrivateSkill } from "./rate-limit.ts";
import { mcpCatalog } from "./mcp.ts";
import { mcpSearchSchema } from "../private-mcp/catalog-contracts.ts";
import { mcpObservationPath, recordMcpObservation } from "../private-mcp/telemetry-api.ts";
import { dispatchAccountControls } from "../activity/event-controls.ts";
import { deletionTargetSchema } from "../../../shared/activity-deletion.ts";
import { storedDeletion } from "../activity/deletion-store.ts";
export { privateSkillsRequest } from "./api.ts";

const searchSchema = z.strictObject({
  query: z.string().max(4096), mode: z.enum(["discovery", "automatic", "explicit"]),
  limit: z.number().int().min(1).max(50),
}).readonly();
const resourceSchema = z.strictObject({ uri: z.string().min(1).max(PRIVATE_SKILL_MAX_URI_LENGTH) }).readonly();
const prefix = PRIVATE_SKILL_SERVICE_PREFIX;
const handles = (path: string) => path === prefix || path.startsWith(`${prefix}/`);

/** One actor per account, across generations, serializes the complete async operation. */
export class PrivateSkillCatalog extends DurableObject<CatalogEnv> {
  private search: PrivateSkillSearch | null;
  private projection: string | null = null;
  constructor(ctx: DurableObjectState, env: CatalogEnv) {
    super(ctx, env);
    this.search = createPrivateSkillSearch(ctx.storage);
  }
  fetch(request: Request): Promise<Response> {
    return this.ctx.blockConcurrencyWhile(async () => {
      try { return await this.dispatch(request); }
      catch (error) { return privateFailure(error); }
    });
  }
  private async dispatch(request: Request): Promise<Response> {
    const purgeUrl = new URL(request.url);
    if (purgeUrl.origin === "https://activity.internal" && purgeUrl.pathname === `${prefix}/purge` &&
        request.method === "POST") {
      const target = deletionTargetSchema.parse(await privateJson(request));
      if (!this.env.PRIVATE_SKILL_CATALOG.idFromName(target.accountId).equals(this.ctx.id) ||
          await storedDeletion(this.env.ACCOUNTS, target) === null) {
        throw new PrivateSkillError(403, "account_not_revoked");
      }
      this.search?.rebuild([]);
      this.search = null;
      this.projection = null;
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
      const response = await recordMcpObservation(request, this.env, principal);
      await requireAuthority(this.env, principal, "skills:read");
      return response;
    }
    const path = url.pathname.slice(prefix.length), method = request.method;
    const mcpSearch = path === "/mcp/search" && method === "POST";
    const search = (path === "/search" && method === "POST") || mcpSearch;
    const resource = path === "/resources/read" && method === "POST";
    const read = method === "GET" || search || resource;
    const store = new PrivateSkillStore(this.env, principal, read ? "skills:read" : "skills:write");
    await store.live();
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
      if (method === "GET") output = await provider.status();
      else if (method === "POST") output = await provider.write(await privateJson(request));
      else if (method === "DELETE") output = await provider.remove();
      else throw new PrivateSkillError(405, "method_not_allowed");
    } else if (mcpSearch) {
      const input = mcpSearchSchema.parse(await privateJson(request));
      const settings = await accountSearchProvider(this.ctx.storage, store).read();
      try {
        output = await selectPrivateSkills({ settings, input, publicOnly: true, requireQuery: true, signal: request.signal,
          candidates: async () => {
            const entries = await store.projection();
            await store.live();
            return entries;
          },
        });
      } catch (error) {
        if (error instanceof SearchProviderError) throw new PrivateSkillError(502, "search_provider_unavailable");
        throw error;
      }
    } else if (search) {
      const value = searchSchema.parse(await privateJson(request));
      const catalog = await store.catalog();
      const revision = `${principal.generation}:${catalog.revision}`;
      if (this.search === null) this.search = createPrivateSkillSearch(this.ctx.storage);
      if (this.projection !== revision) {
        this.search.rebuild(await store.projection());
        this.projection = revision;
      }
      output = this.search.search(value.query, { mode: value.mode, limit: value.limit });
    } else if (resource) output = await readResource(store, resourceSchema.parse(await privateJson(request)).uri);
    else {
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
    return Response.json(deleted ? { deleted: true } : output, { headers: privateHeaders });
  }
}
