import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import test from "node:test";
import { privatePackAccess } from "../dist/mcp/private-packs.js";
import { atomicCloudJson } from "../dist/sync/cloud-connection.js";
import { modernClient, withDaemon } from "./helpers/mcp.mjs";
import { fixtureSearchEnv } from "../../scripts/test-search-provider.mjs";

const origin = "https://skillar.example.com";
const digest = "a".repeat(64), uri = "pack://private/native-pack";
const connection = { version: 1, instanceId: randomUUID(), origin, accountId: "account-a", deviceId: "device-a",
  generation: 1, token: "t".repeat(43), expiresAt: 4_000_000_000, scopes: ["skills:read"] };
const members = ["scope", "investigate", "verify"].map(phase => ({
  uri: `skillar://private/${randomUUID()}/${digest}/SKILL.md`, phase, selection: "required", when: `Applicable at ${phase}`,
}));
const definition = { schema_version: 1, kind: "skill-pack", name: "native-pack", display_name: "Native pack",
  description: "Review workflow", scope: "Synthetic review", members };
const registration = { uri, digest, publication_status: "published", created_by: "fixture", created_at: 0, updated_by: "fixture", updated_at: 0 };
const text = "Fixture only\n";
const hash = createHash("sha256").update(text).digest("hex");
let failure;
const requests = [];
const fetcher = async (url, options) => {
  const path = new URL(url).pathname, body = options.body ? JSON.parse(options.body) : undefined;
  const json = Response.json;
  if (path === "/v1/chat/completions") {
    const { candidates } = JSON.parse(body.messages.at(-1).content);
    const id = candidates.find(candidate => candidate.name === definition.display_name)?.id;
    return json({ choices: [{ message: { content: JSON.stringify([{ id, reason: "Covers all review phases." }]) } }] });
  }
  assert.equal(new URL(url).origin, origin);
  assert.equal(options.headers.authorization, `Bearer ${connection.token}`);
  if (path === "/v1/skills/identity") return json({ accountId: connection.accountId, deviceId: connection.deviceId, generation: 1, scopes: connection.scopes });
  requests.push({ path, body });
  if (path === "/v1/packs/search") return json({ packs: [{ ...definition, ...registration }], limit: body.limit, offset: 0, totalMatches: 1 });
  if (path === "/v1/packs/load") {
    if (failure === "load") return json({ error: "not_found" }, { status: 404 });
    return json({ packs: [{ ...registration, definition }], members: members.map(member => ({
      uri: member.uri, phase: member.phase, required: true, invocation: "automatic", digest: hash, manifest_digest: digest,
      requirements: [{ ...member, pack_uri: uri, pack_digest: digest }],
    })), composition: { declared_members: 3, unique_members: 3, single_scope_and_verifier: true, load_selected_bodies_only: true },
    permissions: { grants_execution: false, grants_delegation: false, grants_publication: false }, guidance: "Fixture only" });
  }
  assert.equal(path, "/v1/skills/resources/read");
  if (failure === "read" && body.uri === members[1].uri) return json({ error: "not_found" }, { status: 404 });
  return json({ uri: body.uri, mediaType: "text/markdown", bytes: Buffer.byteLength(text), digest: hash, body: Buffer.from(text).toString("base64") });
};

test("local MCP serves one pinned pack recommendation, loads it once and reads in returned phase order", async () => {
  const previousFetch = globalThis.fetch;
  const env = Object.fromEntries(Object.keys(fixtureSearchEnv).map(key => [key, process.env[key]]));
  Object.assign(process.env, fixtureSearchEnv);
  globalThis.fetch = (url, options) => String(url).startsWith(fixtureSearchEnv.SKILLAR_SEARCH_BASE_URL) ? fetcher(url, options) : previousFetch(url, options);
  try {
    await withDaemon(async daemon => {
      const client = modernClient(daemon.port);
      assert.deepEqual((await client.listTools()).tools.map(tool => tool.name).sort(), ["load_pack", "load_skill", "search_packs", "search_skills"]);
      const search = await client.callTool({ name: "search_skills", arguments: { current_task: "Review the Worker routing change", next_action: "Run the Native pack" } });
      const { recommendation } = search.structuredContent;
      assert.deepEqual(recommendation, { kind: "pack", packs: [{ uri, digest }], reason: "Covers all review phases." });
      // Codex registered over `skillar mcp-stdio` has no guidance file: the failure rules must come from the server.
      const { instructions } = await client.request("server/discover");
      for (const rule of ["apply none of it", "Do not call load_pack, search_skills or search_packs again on your own",
        "Retry only when the user asks", "A pack retry begins with load_pack"]) assert.ok(instructions.includes(rule), rule);
      requests.length = 0;
      const load = () => client.callTool({ name: "load_pack", arguments: { packs: recommendation.packs } });
      const loaded = (await load()).structuredContent;
      assert.deepEqual(loaded.members.map(member => member.phase), ["scope", "investigate", "verify"]);
      for (const [index, member] of loaded.members.entries()) {
        assert.equal(member.requirements[0].when, members[index].when);
        assert.equal((await client.readResource({ uri: member.uri })).contents[0].text, text);
      }
      assert.deepEqual(requests, [
        { path: "/v1/packs/load", body: { packs: [{ uri, digest }] } },
        ...members.map(member => ({ path: "/v1/skills/resources/read", body: { uri: member.uri } })),
      ]);
      const viaTool = await client.callTool({ name: "load_skill", arguments: { uri: loaded.members[1].uri } });
      assert.deepEqual(viaTool.content, [{ type: "text", text }]);
      failure = "load";
      const denied = await load();
      assert.equal(denied.isError, true);
      assert.match(denied.content[0].text, /connection.*pinned/);
      assert.match(denied.content[0].text, /apply none of it.*Do not retry.*call load_pack first/);
      failure = "read";
      await assert.rejects(client.readResource({ uri: loaded.members[1].uri }), /connection.*pinned/);
      const revoked = await client.callTool({ name: "load_skill", arguments: { uri: loaded.members[1].uri } });
      assert.equal(revoked.isError, true);
      assert.match(revoked.content[0].text, /connection.*pinned/);
    }, { packAccess: home => {
      atomicCloudJson(home, "connection.json", connection);
      return privatePackAccess(home, fetcher);
    } });
  } finally {
    globalThis.fetch = previousFetch;
    for (const [key, value] of Object.entries(env)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
});
