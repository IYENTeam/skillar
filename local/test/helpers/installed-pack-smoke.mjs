import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { ensureToken, loadConfig } from "./dist/config.js";
import { startServer } from "./dist/server.js";
import { atomicCloudJson } from "./dist/sync/cloud-connection.js";

const home = process.env.SKILLAR_HOME;
const config = loadConfig(process.env);
const token = ensureToken(home);
const digest = "a".repeat(64);
const ref = { uri: "pack://private/package-fixture", digest };
const origin = "https://skillar.example.test";
const identity = { accountId: "account-a", deviceId: "device-a", generation: 1, scopes: ["skills:read"] };
const deviceToken = "t".repeat(43);
atomicCloudJson(home, "connection.json", { ...identity, version: 1, instanceId: randomUUID(), origin,
  token: deviceToken, expiresAt: 4_000_000_000 });
atomicCloudJson(home, "control.json", { paused: true });
const phases = ["scope", "investigate", "verify"];
const members = phases.map(phase => ({ uri: `skillar://private/${randomUUID()}/${digest}/SKILL.md`,
  phase, selection: "required", when: `Applicable during ${phase}` }));
const definition = { schema_version: 1, kind: "skill-pack", name: "package-fixture", display_name: "Package fixture",
  description: "Synthetic review pack", scope: "Review workflow", members };
const record = { ...ref, publication_status: "published", created_by: "fixture", created_at: 0, updated_by: "fixture", updated_at: 0 };
const upstream = [];
const realFetch = globalThis.fetch;
globalThis.fetch = async (url, options) => {
  const parsed = new URL(url);
  if (parsed.origin !== origin) return realFetch(url, options);
  assert.equal(options.headers.authorization, `Bearer ${deviceToken}`);
  const path = parsed.pathname;
  if (path === "/v1/skills/identity") return Response.json(identity);
  const body = JSON.parse(options.body);
  upstream.push([path, body]);
  if (path === "/v1/packs/search") return Response.json({ packs: [{ ...definition, ...record }], limit: 5, offset: 0, totalMatches: 1 });
  assert.equal(path, "/v1/packs/load");
  return Response.json({ packs: [{ ...record, definition }], members: members.map(member => ({
    uri: member.uri, phase: member.phase, required: true, invocation: "automatic", digest, manifest_digest: digest,
    requirements: [{ ...member, pack_uri: ref.uri, pack_digest: digest }],
  })), composition: { declared_members: 3, unique_members: 3, single_scope_and_verifier: true, load_selected_bodies_only: true },
  permissions: { grants_execution: false, grants_delegation: false, grants_publication: false }, guidance: "Fixture only" });
};

const daemon = await startServer({ ...config, port: 0, roots: [] }, { handleSignals: false });
try {
  let id = 0;
  const call = async (name, args) => {
    const response = await realFetch(`http://127.0.0.1:${daemon.port}/mcp`, {
      method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method: "tools/call", params: { name, arguments: args } }),
      signal: AbortSignal.timeout(5000),
    });
    assert.equal(response.status, 200);
    const { result, error } = await response.json();
    assert.equal(error, undefined);
    assert.equal(result.isError === true, false);
    return result.structuredContent;
  };
  const found = await call("search_packs", { query: "review workflow" });
  assert.equal(found.packs.length, 1);
  const pinned = { uri: found.packs[0].uri, digest: found.packs[0].digest };
  assert.deepEqual(pinned, ref);
  const loaded = await call("load_pack", { packs: [pinned] });
  assert.equal(loaded.packs[0].digest, digest);
  assert.deepEqual(loaded.members.map(member => member.phase), phases);
  assert.deepEqual(loaded.members.map(member => member.requirements[0].when), members.map(member => member.when));
  assert.deepEqual(upstream, [
    ["/v1/packs/search", { query: "review workflow", mode: "discovery", offset: 0, limit: 5 }],
    ["/v1/packs/load", { packs: [ref] }],
  ]);
  process.stdout.write("installed MCP pack search and pinned load passed");
} finally {
  await daemon.close();
}
