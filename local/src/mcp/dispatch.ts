import { z } from "zod";
import { CACHE, CLIENT_INFO_KEY, PROTOCOL_VERSION, RpcError, type Message, type RequestParams } from "./protocol.js";
import { FULL_URI_HINT, normalizeSkillUri } from "../catalog/uri.js";
import { paginate } from "./pagination.js";
import { getSkill, listResources, listSkills, readResource, SKILLS_EXTENSION_ID } from "./skills-extension.js";
import { createSearchTool, LOAD_TOOL, loadArgsSchema, packageVersion, SEARCH_TOOL, SERVER_INSTRUCTIONS, type ToolDeps } from "./tools.js";
import type { McpCallContext } from "../ingest/mcp-recorder.js";

import { callPackTool, PACK_RECOVERY, PACK_TOOLS } from "./private-packs.js";

const listParams = z.object({ cursor: z.string().optional() }).passthrough();
const uriParams = z.object({ uri: z.string().min(1) }).passthrough();
const toolParams = z.object({ name: z.string(), arguments: z.record(z.string(), z.unknown()).optional() }).passthrough();

export function createDispatcher(deps: ToolDeps) {
  const search = createSearchTool(deps);
  const serverInfo = { name: "skillar", version: packageVersion() };
  // resources/read and load_skill share this reader: same access checks and observations.
  const read = async (requested: string, ctx: McpCallContext) => {
    const uri = normalizeSkillUri(requested);
    if (!deps.packs || !uri.startsWith("skill://private/")) return readResource(deps, uri, ctx);
    try { return await deps.packs.read(uri, ctx.signal); }
    catch (error) {
      if (ctx.signal?.aborted) throw error;
      throw new RpcError(-32602, `${PACK_RECOVERY} ${FULL_URI_HINT}`);
    }
  };
  return async (request: Message, params: RequestParams, signal?: AbortSignal) => {
    const clientInfo = params._meta[CLIENT_INFO_KEY];
    const ctx = { signal, ...(clientInfo ? { clientName: clientInfo.name } : {}), meta: params._meta };
    let result: Record<string, unknown>;
    switch (request.method) {
      case "server/discover":
        result = {
          supportedVersions: [PROTOCOL_VERSION],
          capabilities: { tools: {}, resources: {}, extensions: { [SKILLS_EXTENSION_ID]: {} } },
          instructions: SERVER_INSTRUCTIONS, ...CACHE,
        };
        break;
      case "tools/list": {
        const { cursor } = listParams.parse(params);
        const { page, ...next } = paginate("tools/list", [LOAD_TOOL, SEARCH_TOOL, ...(deps.packs ? PACK_TOOLS : [])], { cursor, key: (tool) => tool.name });
        result = { tools: page, ...next, ...CACHE };
        break;
      }
      case "tools/call": {
        const { name, arguments: args } = toolParams.parse(params);
        if (name === SEARCH_TOOL.name) result = await search(args, ctx);
        else if (name === LOAD_TOOL.name) {
          const input = loadArgsSchema.safeParse(args ?? {});
          if (!input.success) throw new RpcError(-32602, "Invalid load_skill arguments");
          try {
            const file = (await read(input.data.uri, ctx)).contents[0]!;
            result = { content: ["text" in file ? { type: "text", text: file.text } : { type: "resource", resource: file }] };
          } catch (error) {
            if (signal?.aborted || !(error instanceof RpcError)) throw error;
            result = { content: [{ type: "text", text: error.message }], isError: true };
          }
        }
        else if (deps.packs && PACK_TOOLS.some(tool => tool.name === name)) result = await callPackTool(deps.packs, name, args, signal);
        else throw new RpcError(-32602, `Unknown tool: ${name}`);
        break;
      }
      case "skills/list":
        result = listSkills(deps.catalog, listParams.parse(params).cursor);
        break;
      case "skills/get":
        result = getSkill(deps.catalog, uriParams.parse(params).uri);
        break;
      case "resources/list":
        result = listResources(deps.catalog, listParams.parse(params).cursor);
        break;
      case "resources/read":
        result = await read(uriParams.parse(params).uri, ctx);
        break;
      default:
        throw new RpcError(-32601, `Unknown method: ${request.method}`);
    }
    return { resultType: "complete", ...result, _meta: { "io.modelcontextprotocol/serverInfo": serverInfo } };
  };
}
