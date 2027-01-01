import { createHash } from "node:crypto";
import { z } from "zod";
import {
  privatePackSearchSchema, privatePackSearchResultSchema, privatePackLoadSchema, privatePackLoadResultSchema,
  parsePrivateSkillUri, privateSkillReadSchema, decodePrivateSkillBytes,
} from "./pack-wire.js";
import { privateSkillCloud } from "../skills/cloud.js";
import { readConnection } from "../sync/cloud-connection.js";
import { CloudSyncError } from "../sync/cloud-blobs.js";
import { RpcError } from "./protocol.js";

const readHints = { readOnlyHint: true, destructiveHint: false, openWorldHint: false };
const schema = (input: z.ZodType) => z.toJSONSchema(input, { target: "draft-2020-12", io: "input" });
export const PACK_TOOLS = [
  { name: "search_packs", description: "Find account-private pinned packs using the daemon's connected device.", inputSchema: schema(privatePackSearchSchema), annotations: readHints },
  { name: "load_pack", description: "Load pinned packs in their returned phase order. Read applicable members before applying any; a load grants no execution permission.", inputSchema: schema(privatePackLoadSchema), annotations: readHints },
];

function sameConnection(home: string, before: ReturnType<typeof readConnection>) {
  // A background renewal moves only the expiry; it is still the same login.
  const identity = (value: ReturnType<typeof readConnection>) => JSON.stringify(value && { ...value, expiresAt: 0 });
  if (identity(readConnection(home)) !== identity(before)) throw new CloudSyncError("device_identity_mismatch");
}

export function privatePackAccess(home: string, fetcher: typeof fetch = fetch) {
  async function withDevice<T>(operation: (client: Awaited<ReturnType<typeof privateSkillCloud>>) => Promise<T>, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const before = readConnection(home);
    const client = await privateSkillCloud(home, false, fetcher, signal);
    sameConnection(home, before);
    const result = await operation(client);
    sameConnection(home, before);
    signal?.throwIfAborted();
    return result;
  }
  return {
    connection: () => readConnection(home),
    search: (input: z.infer<typeof privatePackSearchSchema>, signal?: AbortSignal) =>
      withDevice(async client => privatePackSearchResultSchema.parse(await client.packRequest("search", input)), signal),
    load: (input: z.infer<typeof privatePackLoadSchema>, signal?: AbortSignal) =>
      withDevice(async client => privatePackLoadResultSchema.parse(await client.packRequest("load", input)), signal),
    read: (uri: string, signal?: AbortSignal) => withDevice(async client => {
      const canonical = uri.replace(/^skill:/, "skillar:");
      parsePrivateSkillUri(canonical);
      const file = privateSkillReadSchema.parse(await client.request("/resources/read", { uri: canonical }));
      const bytes = Buffer.from(decodePrivateSkillBytes(file.body));
      if (file.uri !== canonical || bytes.length !== file.bytes || createHash("sha256").update(bytes).digest("hex") !== file.digest) {
        throw new CloudSyncError("private_resource_integrity");
      }
      const text = bytes.toString("utf8");
      return { contents: [{ uri, mimeType: file.mediaType, ...(Buffer.from(text).equals(bytes) ? { text } : { blob: bytes.toString("base64") }) }], ttlMs: 0, cacheScope: "private" };
    }, signal),
  };
}

export type PrivatePackAccess = ReturnType<typeof privatePackAccess>;
export const toPackMemberUri = (uri: string) => uri.replace(/^skillar:/, "skill:");
export const PACK_RECOVERY = "Check the daemon's cloud connection, skills:read permission and the pinned pack/member versions. If this was for a pack or read plan, apply none of it, including members already read, and tell the user it failed. Do not retry, search again or substitute on your own. When the user asks to retry, start with the same pinned references; for a pack, call load_pack first.";

export async function callPackTool(access: PrivatePackAccess, name: string, args: unknown, signal?: AbortSignal) {
  const input = name === "search_packs" ? privatePackSearchSchema.safeParse(args ?? {}) : privatePackLoadSchema.safeParse(args ?? {});
  if (!input.success) throw new RpcError(-32602, "Invalid pack arguments");
  try {
    const memberUri = <T extends { uri: string }>(member: T) => ({ ...member, uri: toPackMemberUri(member.uri) });
    let body;
    if ("packs" in input.data) {
      const result = await access.load(input.data, signal);
      body = { ...result,
        packs: result.packs.map(pack => ({ ...pack, definition: { ...pack.definition, members: pack.definition.members.map(memberUri) } })),
        members: result.members.map(member => ({ ...memberUri(member), requirements: member.requirements.map(memberUri) })),
      };
    } else {
      const result = await access.search(input.data, signal);
      body = { ...result, packs: result.packs.map(pack => ({ ...pack, members: pack.members.map(memberUri) })) };
    }
    return { content: [{ type: "text", text: JSON.stringify(body) }], structuredContent: body };
  } catch (error) {
    if (signal?.aborted || !(error instanceof CloudSyncError)) throw error;
    return { isError: true, content: [{ type: "text", text: PACK_RECOVERY }] };
  }
}
