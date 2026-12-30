// SPDX-License-Identifier: AGPL-3.0-only
import { ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/server";
import { z } from "zod";
import type { McpContext, McpObservationContext } from "../../../shared/mcp-auth.ts";
import {
  parsePrivateSkillUri, privateSkillReadSchema,
} from "../../../shared/private-skills.ts";
import type { McpResourceEnv } from "./contracts.ts";
import { mcpCatalogSchema, mcpSearchResultSchema, type mcpSearchSchema } from "./catalog-contracts.ts";
import type { McpSearchObservation, McpReadObservation } from "./telemetry.ts";
import { privatePackSearchResultSchema, privatePackLoadResultSchema } from "../../../shared/private-packs.ts";

/** MCP uses the existing clients' skill:// scheme; storage keeps its private URI. */
export function mcpUri(uri: string): string {
  parsePrivateSkillUri(uri);
  return uri.replace(/^skillar:/, "skill:");
}
export function storageUri(uri: string): string {
  if (!uri.startsWith("skill://private/")) {
    throw new ProtocolError(ProtocolErrorCode.InvalidParams, "Invalid private skill URI");
  }
  const value = uri.replace(/^skill:/, "skillar:");
  try { parsePrivateSkillUri(value); }
  catch (error) {
    if (!(error instanceof Error)) throw error;
    throw new ProtocolError(ProtocolErrorCode.InvalidParams, "Invalid private skill URI");
  }
  return value;
}

const searchPath = "/v1/private-skills/mcp/search";
/** How long a finished search or read waits for its record, and how long the record itself may take. */
const recordWaitMs = 1_500, recordTimeoutMs = 28_000;
export class SearchToolError extends Error {}

type ErrorMode = "default" | "contextualSearch" | "resourceRead";

export function mcpBackend(env: McpResourceEnv, context: McpContext, packPreview: boolean,
  defer: (work: Promise<unknown>) => void = () => undefined) {
  async function call(path: string, signal: AbortSignal, input?: unknown, errorMode: ErrorMode = "default", discovery = false) {
    signal.throwIfAborted();
    const response = await env.ACTIVITY_SERVICE.fetch(new Request(`https://activity.internal${path}`, {
      method: input === undefined ? "GET" : "POST",
      headers: {
        "content-type": "application/json",
        ...(path === searchPath && packPreview ? { "x-skillar-pack-preview": "1" } : {}),
        ...(path === searchPath && discovery ? { "x-skillar-discovery-version": "1" } : {}),
        "x-skillar-principal": JSON.stringify(context.principal),
      },
      ...(input === undefined ? {} : { body: JSON.stringify(input) }), signal,
    }));
    signal.throwIfAborted();
    if (!response.ok) {
      if (errorMode === "contextualSearch" && [424, 502, 504].includes(response.status)) {
        const failed = z.object({ error: z.enum([
          "search_provider_not_configured", "search_provider_unavailable", "search_provider_timeout",
        ]) }).safeParse(await response.json().catch(() => null));
        if (failed.success) throw new SearchToolError(failed.data.error);
      } else await response.body?.cancel();
      if (errorMode === "resourceRead" && response.status === 404) {
        throw new ProtocolError(ProtocolErrorCode.InvalidParams,
          "Resource cannot be read. Repeating the same request will not help.");
      }
      throw new ProtocolError(
        response.status === 400 || response.status === 404 ? ProtocolErrorCode.InvalidParams :
          ProtocolErrorCode.InternalError,
        response.status === 429 ? "Private catalog rate limit reached" :
          response.status === 401 || response.status === 403 ? "Private authorization expired" :
            "Private catalog unavailable; refresh before retrying",
      );
    }
    const value: unknown = await response.json();
    signal.throwIfAborted();
    return value;
  }
  return {
    async searchPacks(input: unknown, signal: AbortSignal) {
      return privatePackSearchResultSchema.parse(await call("/v1/private-packs/search", signal, input));
    },
    async loadPacks(input: unknown, signal: AbortSignal) {
      return privatePackLoadResultSchema.parse(await call("/v1/private-packs/load", signal, input));
    },
    async catalog(signal: AbortSignal) {
      return mcpCatalogSchema.parse(await call("/v1/private-skills/mcp/catalog", signal));
    },
    async search(input: z.infer<typeof mcpSearchSchema>, signal: AbortSignal, discovery = false) {
      return mcpSearchResultSchema.parse(await call(searchPath, signal, input,
        input.current_task === undefined ? "default" : "contextualSearch", discovery));
    },
    async read(uri: string, signal: AbortSignal, mode: "default" | "resourceRead" = "default") {
      return privateSkillReadSchema.parse(await call("/v1/private-skills/resources/read", signal, {
        uri: storageUri(uri),
      }, mode));
    },
    async observe(input: {
      readonly identity: McpObservationContext["observationIdentity"];
    } & ({ readonly kind: "search"; readonly observation: McpSearchObservation } |
      { readonly kind: "read"; readonly observation: McpReadObservation }), signal: AbortSignal) {
      if (!context.recordActivity) return;
      signal.throwIfAborted();
      const { identity, ...observation } = input;
      // One line per lost record, with nothing of the request or the account in it.
      const missed = (reason: string) => console.warn("mcp_record_missed", observation.kind, reason);
      // Resolves to an error only when the connection is refused; a save that fails or lags never costs the result.
      const saving = (async () => {
        try {
          const response = await env.ACTIVITY_SERVICE.fetch(new Request("https://activity.internal/v1/private-mcp/observations", {
            method: "POST", signal: AbortSignal.timeout(recordTimeoutMs),
            headers: { "content-type": "application/json", "x-skillar-principal": JSON.stringify(context.principal) },
            body: JSON.stringify({ ...observation, context: { ...context, observationIdentity: identity } }),
          }));
          // Accepted: the save goes on in the account object, which counts it if it is lost.
          if (response.status === 202) return undefined;
          if (response.ok) {
            z.strictObject({ recorded: z.boolean() }).parse(await response.json());
            return undefined;
          }
          await response.body?.cancel();
          missed(`status_${response.status}`);
          if (response.status === 401 || response.status === 403) {
            return new ProtocolError(ProtocolErrorCode.InternalError, "Private authorization expired");
          }
        } catch (error) {
          missed(error instanceof Error ? error.name : "unknown");
        }
        return undefined;
      })();
      // Keeps the Worker alive for a save that outlasts the reply.
      defer(saving);
      let timer: ReturnType<typeof setTimeout> | undefined;
      const refused = await Promise.race([saving,
        new Promise<undefined>(resolve => { timer = setTimeout(resolve, recordWaitMs); })]);
      clearTimeout(timer);
      if (refused !== undefined) throw refused;
    },
  };
}
