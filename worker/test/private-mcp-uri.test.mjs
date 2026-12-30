// SPDX-License-Identifier: AGPL-3.0-only
import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { build } from "esbuild";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { fixtureSearchEnv, fixtureSearchResponse } from "../../scripts/test-search-provider.mjs";
import { createPrivateSkillPackage } from "../../shared/dist/private-skill-package.js";
import { browser } from "./helpers/private-mcp-auth.mjs";
import { createPrivateMcpNativeFixture as fixture, legacyUri, skillId, wireUri } from "./helpers/private-mcp-native.mjs";

const bytes = text => new TextEncoder().encode(text);
const sha = value => `sha256:${createHash("sha256").update(value).digest("hex")}`;
const skillMd = (name, body = "Body.") => `---\nname: ${name}\ndescription: Deploy quartz services\n---\n${body}\n`;
const packet = (markdown, files = {}) => createPrivateSkillPackage(Object.entries({ "SKILL.md": markdown, ...files })
  .map(([path, text]) => ({ path, mediaType: "text/markdown", bytes: bytes(text) })));
function completed(response) {
  assert.equal(response.status, 200);
  assert.equal(response.body.error, undefined, JSON.stringify(response.body));
  return response.body.result;
}
/** A connection assigned to one published package, and the three ways to fetch by address. */
async function connected(t, value, options, recordActivity = false) {
  const f = await fixture(t, options), published = await f.publish(value), agent = await f.pat(recordActivity);
  assert.equal(published.status, 200);
  await f.assign(agent.connection.connectionId, value.manifestDigest);
  const rpc = (method, params, token = agent.token) => f.mcp(token, method, params);
  const tool = (name, args, token) => rpc("tools/call", { name, arguments: args }, token);
  return { ...f, agent, rpc, tool, head: published.body.skill.head,
    text: async uri => completed(await rpc("resources/read", { uri })).contents[0].text };
}

test("private addresses carry the skill name above SKILL.md in every listing, and relative paths resolve", async t => {
  const files = { "SKILL.md": skillMd("배포"), "references/설계 one.md": "design" };
  const value = await packet(files["SKILL.md"], { "references/설계 one.md": "design" });
  const f = await connected(t, value, { outboundService: fixtureSearchResponse });
  assert.equal((await f.api("/search-provider", "POST", fixtureSearchEnv)).status, 200);
  const [skill, ...others] = completed(await f.rpc("skills/list")).skills;
  assert.deepEqual(others, []);
  assert.equal(skill.uri, `skill://private/${skillId}/sha256-${value.manifestDigest}/${encodeURIComponent("배포")}/SKILL.md`);
  assert.equal(decodeURIComponent(skill.uri.split("/").at(-2)), skill.frontmatter.name);
  assert.deepEqual(skill.resources.map(file => file.uri).sort(),
    Object.keys(files).map(path => new URL(path, skill.uri).href).sort());
  for (const [path, text] of Object.entries(files)) {
    const uri = new URL(path, skill.uri).href;
    assert.equal(skill.resources.find(file => file.uri === uri).digest, sha(text));
    assert.equal(await f.text(uri), text);
  }
  assert.deepEqual(completed(await f.rpc("skills/get", { uri: skill.uri })).skill, skill);
  assert.deepEqual(completed(await f.rpc("resources/list")).resources.map(file => file.uri).sort(),
    skill.resources.map(file => file.uri).sort());
  assert.equal(completed(await f.tool("search_skills", { query: "quartz" })).structuredContent.candidates[0].uri, skill.uri);
  // Only the one canonical spelling of the name is an address.
  for (const uri of [decodeURIComponent(skill.uri), skill.uri.replace(/%[0-9A-F]{2}/g, hex => hex.toLowerCase())]) {
    assert.notEqual(uri, skill.uri);
    assert.equal((await f.rpc("skills/get", { uri })).body.error.code, -32602);
  }
});

test("earlier and named addresses read the same files, even beside a folder named like the skill", async t => {
  const files = { "SKILL.md": skillMd("deploy"), "guide.md": "outer guide",
    "deploy/SKILL.md": skillMd("deploy", "Nested."), "deploy/guide.md": "inner guide" };
  const { "SKILL.md": markdown, ...rest } = files, value = await packet(markdown, rest);
  const f = await connected(t, value);
  for (const [path, text] of Object.entries(files)) {
    for (const uri of [legacyUri(value, path), wireUri(value, path)]) {
      const read = completed(await f.rpc("resources/read", { uri })).contents[0];
      assert.deepEqual([read.uri, read.text], [uri, text]);
      assert.deepEqual(completed(await f.tool("load_skill", { uri })).content, [{ type: "text", text }]);
    }
  }
  const skill = completed(await f.rpc("skills/get", { uri: wireUri(value) })).skill;
  assert.deepEqual(completed(await f.rpc("skills/get", { uri: legacyUri(value) })).skill, skill);
  assert.deepEqual(Object.fromEntries(skill.resources.map(({ uri, digest }) => [uri, digest])),
    Object.fromEntries(Object.entries(files).map(([path, text]) => [wireUri(value, path), sha(text)])));
});

test("a wrong name is refused like an unassigned version, and the name belongs to the version", async t => {
  const first = await packet(skillMd("deploy"), { "guide.md": "first guide" });
  const second = await packet(skillMd("release"), { "guide.md": "second guide" });
  const f = await connected(t, first), other = await f.pat();
  assert.equal((await f.publish(second, f.head)).status, 200);
  // The skill was renamed later; the assigned version keeps its own name.
  assert.equal(completed(await f.rpc("skills/list")).skills[0].uri, wireUri(first));
  const refusal = async (uri, token) => {
    const read = (await f.rpc("resources/read", { uri }, token)).body.error;
    const loaded = completed(await f.tool("load_skill", { uri }, token));
    assert.equal(loaded.isError, true);
    assert.equal((await f.rpc("skills/get", { uri }, token)).body.error.code, -32602);
    return [read.code, read.message, loaded.content];
  };
  const unassigned = await refusal(legacyUri(first), other.token);
  assert.equal(unassigned[0], -32602);
  const wrong = name => wireUri(first).replace("/deploy/", `/${name}/`);
  for (const uri of [wrong("release"), wrong("Deploy"), wrong("deploy%2Fx"), wireUri(second), legacyUri(second)]) {
    assert.deepEqual(await refusal(uri), unassigned, uri);
  }
  const guide = await f.rpc("resources/read", { uri: wrong("release").replace("SKILL.md", "guide.md") });
  assert.equal(guide.body.error.code, -32602);
  // Without the prefix the name is a folder that does not exist; without the name there is no address.
  for (const uri of [wireUri(first).replace("sha256-", ""), wireUri(first).replace("/deploy/", "/")]) {
    assert.equal((await f.rpc("resources/read", { uri })).body.error.code, -32602);
  }
  assert.deepEqual(await refusal(wireUri(first), other.token), unassigned);
  assert.equal((await f.manage("DELETE", { skillId, connectionId: f.agent.connection.connectionId },
    browser(), "/api/mcp/skill-shelf/assignments")).status, 200);
  for (const uri of [legacyUri(first), wireUri(first)]) assert.deepEqual(await refusal(uri), unassigned);
});

test("skills/get answers the public address search returned with its frontmatter and file digests", async t => {
  const f = await connected(t, await packet(skillMd("private-one").replace("quartz", "other")),
    { publicCatalog: true, outboundService: fixtureSearchResponse });
  assert.equal((await f.api("/search-provider", "POST", fixtureSearchEnv)).status, 200);
  const bucket = await f.runtime.getR2Bucket("PUBLIC_SKILLS_BUCKET", "private-mcp-native-activity");
  const commit = "c".repeat(40), release = "public-fixture", root = "skill://skillar/public/";
  const contents = { "deploy/SKILL.md": skillMd("deploy"), "deploy/references/guide.md": "public guide" };
  const files = Object.entries(contents).map(([path, text]) => ({ path, uri: root + path, digest: sha(text), size: Buffer.byteLength(text) }));
  const frontmatter = { name: "deploy", description: "Deploy quartz services", license: "MIT" };
  const inventory = JSON.stringify({ schema_version: 1, commit, release, aliases: {}, files,
    skills: [{ uri: `${root}deploy/SKILL.md`, frontmatter, resources: files }] });
  for (const [path, text] of Object.entries(contents)) await bucket.put(`releases/${commit}/${path}`, text);
  await bucket.put(`releases/${commit}/inventory.json`, inventory);
  await bucket.put("current.json", JSON.stringify({ commit, release, inventory_digest: sha(inventory),
    sequence: 1, revision: 1, high_water: { commit, sequence: 1 } }));
  const found = completed(await f.tool("search_skills", { query: "quartz" })).structuredContent.candidates;
  const uri = found.map(candidate => candidate.uri).find(value => value.startsWith("skill://public/"));
  assert.equal(uri, `skill://public/${commit}/skillar/public/deploy/SKILL.md`);
  const { skill } = completed(await f.rpc("skills/get", { uri }));
  assert.deepEqual(skill, { uri, frontmatter, resources: Object.entries(contents).map(([path, text]) => ({
    uri: `skill://public/${commit}/skillar/public/${path}`, digest: sha(text), size: Buffer.byteLength(text) })) });
  for (const file of skill.resources) assert.equal(sha(await f.text(file.uri)), file.digest);
  for (const missing of [uri.replace("deploy", "absent"), uri.replace(commit, "d".repeat(40)), "skill://public/nope",
    uri.replace("SKILL.md", "references/guide.md")]) {
    assert.equal((await f.rpc("skills/get", { uri: missing })).body.error.code, -32602, missing);
  }
});

test("reads by either address count as one skill and version in the dashboard and its session filter", async t => {
  const value = await packet(skillMd("deploy"), { "guide.md": "guide" });
  const f = await connected(t, value, { outboundService: fixtureSearchResponse }, true);
  assert.equal((await f.api("/search-provider", "POST", fixtureSearchEnv)).status, 200);
  completed(await f.tool("search_skills", { query: "quartz" }));
  for (const uri of [legacyUri(value), wireUri(value), wireUri(value, "guide.md"), legacyUri(value, "guide.md")]) {
    assert.ok(await f.text(uri));
  }
  const events = (await (await f.rawForward("observations", "https://skillar.sh")).json())
    .map(({ values }) => ({ kind: values.kind, skill: values.skill_uri, ...JSON.parse(values.data_json) }));
  // Records keep the earlier shape whichever address was read.
  assert.equal(events.find(event => event.kind === "search").candidates[0].uri, legacyUri(value));
  assert.deepEqual(events.filter(event => event.kind !== "search").map(({ kind, skill, uri }) => [kind, skill, uri]), [
    ["load", legacyUri(value), legacyUri(value)], ["load", legacyUri(value), legacyUri(value)],
    ["read_file", legacyUri(value), legacyUri(value, "guide.md")], ["read_file", legacyUri(value), legacyUri(value, "guide.md")],
  ]);
  const stream = await f.db.prepare("SELECT device_id,generation FROM device_streams").first();
  const { granted_at_ms, version } = await f.primaryD1.prepare(
    "SELECT granted_at_ms,version FROM device_consents WHERE device_id=?").bind(stream.device_id).first();
  const dashboard = async (path, extra) => {
    const response = await f.forward("activity", `https://activity.internal/v1/activity/${path}`, {
      headers: { "content-type": "application/json", "x-skillar-principal": JSON.stringify({ kind: "device",
        accountId: "account-a", deviceId: stream.device_id, generation: stream.generation, shardId: "activity-00",
        issuer: "https://skillar.sh", sessionId: null, scopes: ["activity:read"] }) },
      body: { deviceId: stream.device_id, sourceDomain: "mcp", generation: stream.generation, consentVersion: version,
        projectId: `device:${stream.device_id}`, rootId: null, backfill: null,
        range: { fromMs: granted_at_ms, toMs: 8_640_000_000_000_000 }, ...extra } });
    assert.equal(response.status, 200, JSON.stringify(response.body));
    return response.body;
  };
  const reads = await dashboard("skills/reads", { skillId });
  assert.deepEqual(reads.rows.map(row => [row.digest, row.sessions, row.reads]), [[value.manifestDigest, 1, 2]]);
  const usage = await dashboard("skill-usage", {});
  // Rows also split by agent; every one must be the same skill version.
  assert.deepEqual([...new Set(usage.rows.map(row => row.skillUri))], [legacyUri(value)]);
  assert.deepEqual(["reads", "exposures"].map(key => usage.rows.reduce((sum, row) => sum + row[key], 0)), [2, 1]);
  const sessions = await dashboard("sessions", { skillId });
  assert.deepEqual(sessions.sessions.map(session => session.sessionId), [f.agent.connection.connectionId]);
});

const handler = build({ entryPoints: [new URL("../src/private-mcp/handler.ts", import.meta.url).pathname], bundle: true,
  write: false, platform: "node", format: "esm", target: "es2022",
  banner: { js: 'import { createRequire } from "node:module"; const require = createRequire("/");' } });
/** The real MCP server over a scripted account service, for answers the full fixture cannot hold still. */
async function scripted(t, { origin = "https://skillar.sh", catalog, search, packs }) {
  const { createPrivateMcpServer } = await import(`data:text/javascript;base64,${
    Buffer.from((await handler).outputFiles[0].contents).toString("base64")}`);
  const calls = [], connectionId = "2c4b4a0e-6a5e-4b53-9a51-0f1f4c5a7d11";
  const server = createPrivateMcpServer({ PUBLIC_ORIGIN: origin, MCP_DISCOVERY_ACCOUNT_IDS: "account-a",
    MCP_INLINE_REQUIRED_DEV_CONNECTION: connectionId,
    ACTIVITY_SERVICE: { async fetch(request) {
      const path = new URL(request.url).pathname, body = request.method === "POST" ? await request.json() : undefined;
      calls.push([path, body]);
      const value = path.endsWith("/mcp/catalog") ? catalog() : path.endsWith("/mcp/search") ? search :
        path.startsWith("/v1/private-packs/") ? packs : { uri: body.uri, digest: sha(skillMd("deploy")).slice(7),
          bytes: Buffer.byteLength(skillMd("deploy")), mediaType: "text/markdown", body: Buffer.from(skillMd("deploy")).toString("base64") };
      return value === undefined ? Response.json({ error: "unavailable" }, { status: 503 }) : Response.json(value);
    } } }, { recordActivity: false, clientName: "scripted",
    principal: { accountId: "account-a", generation: 1, connectionId, issuer: origin } }, null, "1");
  const [near, far] = InMemoryTransport.createLinkedPair(), client = new Client({ name: "scripted", version: "1" });
  await Promise.all([server.connect(far), client.connect(near)]);
  t.after(() => client.close());
  return { calls, tool: async (name, args) => (await client.callTool({ name, arguments: args })).structuredContent };
}
const digest = "a".repeat(64), entryDigest = sha(skillMd("deploy")).slice(7);
const stored = `skillar://private/${skillId}/${digest}/SKILL.md`;
const older = `skill://private/${skillId}/${digest}/SKILL.md`, named = `skill://private/${skillId}/sha256-${digest}/deploy/SKILL.md`;
const listed = { revision: 1, skills: [{ skillId, name: "deploy", description: "Deploy", head: { digest, revision: 1 }, updatedAt: 1,
  versions: [{ digest, createdAt: 1, pinned: false, current: true,
    entry: { uri: stored, name: "deploy", description: "Deploy", examples: [], aliasesKo: [], invocation: "automatic", bodyHead: "", digest: entryDigest },
    manifest: { schemaVersion: 1, entrypoint: "SKILL.md", resources: [{ path: "SKILL.md", mediaType: "text/markdown", bytes: 1, digest: entryDigest }] },
    resources: [{ path: "SKILL.md", mediaType: "text/markdown", bytes: 1, digest: entryDigest, uri: stored }] }] }] };
const ref = { uri: stored, digest: entryDigest };
/** A plan whose only skill is not among the returned candidates. */
const planned = { traceId: "6f3c1c34-6a37-4b0c-8a52-0a8a1fbb7a01", query: "", mode: "discovery", candidates: [], elapsedMs: 1, total: 1,
  discovery: { version: 1, axes: [{ id: "deploy", required: [ref] }], read_plan: [{ step_id: "step-1", before_action: "Deploy", required: [ref] }] },
  discoveryRecommendation: { kind: "skill", ...ref, invocation: "automatic", reason: "Fits" } };
const task = { current_task: "Deploy the service", next_action: "Deploy" };

test("a read plan beyond the listed candidates and its inline bodies use the named address", async t => {
  const f = await scripted(t, { origin: "https://dev.skillar.sh", catalog: () => listed, search: planned });
  const found = await f.tool("search_skills", task), wire = { uri: named, digest: entryDigest };
  assert.deepEqual(found.discovery.read_plan[0].required, [wire]);
  assert.deepEqual(found.discovery.axes[0].required, [wire]);
  assert.equal(found.recommendation.uri, named);
  assert.deepEqual(found.required_bodies, [{ ...wire, text: skillMd("deploy") }]);
  assert.deepEqual(f.calls.find(([path]) => path.endsWith("/resources/read"))[1], { uri: stored, name: "deploy" });
});

test("a reference whose name cannot be learned keeps its earlier address instead of failing the answer", async t => {
  const member = { uri: stored, phase: "scope", selection: "required", when: "Always" };
  const other = (n, phase) => ({ ...member, phase, uri: stored.replace(skillId, `00000000-0000-4000-8000-00000000000${n}`) });
  const packs = { packs: [{ schema_version: 1, kind: "skill-pack", name: "pack", display_name: "Pack", description: "Pack", scope: "Pack",
    members: [member, other(1, "investigate"), other(2, "verify")], created_by: "a", created_at: 1, updated_by: "a", updated_at: 1,
    uri: "pack://private/pack", digest, publication_status: "published" }], totalMatches: 1, offset: 0, limit: 5 };
  const partly = await scripted(t, { catalog: () => listed, packs });
  const members = (await partly.tool("search_packs", { query: "pack" })).packs[0].members.map(({ uri }) => uri);
  assert.deepEqual(members, [named, ...packs.packs[0].members.slice(1).map(({ uri }) => uri.replace("skillar:", "skill:"))]);
  const down = await scripted(t, { catalog: () => undefined, search: planned });
  assert.equal((await down.tool("search_skills", task)).recommendation.uri, older);
});

test("skills/list reads a page of SKILL.md files together and answers as skills/get does", async t => {
  const f = await fixture(t), agent = await f.pat();
  // More skills than are read at the same time.
  const ids = Array.from({ length: 8 }, (_, n) => `1381f285-e3d8-49c2-9c51-228f1d85300${n}`);
  for (const [n, id] of ids.entries()) {
    const value = await packet(skillMd(`deploy-${n}`));
    assert.equal((await f.publish(value, null, undefined, id)).status, 200);
    await f.assign(agent.connection.connectionId, value.manifestDigest, id);
  }
  const { skills } = completed(await f.mcp(agent.token, "skills/list"));
  assert.deepEqual(skills.map(skill => skill.frontmatter.name), ids.map((_, n) => `deploy-${n}`));
  for (const skill of skills) {
    assert.deepEqual(completed(await f.mcp(agent.token, "skills/get", { uri: skill.uri })).skill, skill);
  }
});

test("one unassigned or deleted skill among many refuses the whole batch and leaves the listing", async t => {
  const f = await fixture(t), agent = await f.pat();
  const ids = Array.from({ length: 8 }, (_, n) => `1381f285-e3d8-49c2-9c51-228f1d85301${n}`);
  const values = [], heads = [];
  for (const [n, id] of ids.entries()) {
    values.push(await packet(skillMd(`release-${n}`)));
    const published = await f.publish(values[n], null, undefined, id);
    assert.equal(published.status, 200);
    heads.push(published.body.skill.head);
    if (n !== 3) await f.assign(agent.connection.connectionId, values[n].manifestDigest, id);
  }
  const { principal } = (await f.authValidate(agent.token)).props;
  const read = indexes => f.api("/resources/skill-files", "POST",
    { uris: indexes.map(n => `skillar://private/${ids[n]}/${values[n].manifestDigest}/SKILL.md`) }, principal);
  const names = async () => completed(await f.mcp(agent.token, "skills/list")).skills.map(skill => skill.frontmatter.name);
  const assigned = [0, 1, 2, 4, 5, 6, 7];
  assert.equal((await read(assigned)).body.files.length, 7);
  assert.equal((await read([0, 1, 2, 3, 4, 5, 6, 7])).status, 404);
  assert.deepEqual(await names(), assigned.map(n => `release-${n}`));
  assert.equal((await f.api(`/${ids[5]}`, "DELETE", { base: heads[5] })).status, 200);
  assert.equal((await read(assigned)).status, 404);
  assert.deepEqual(await names(), [0, 1, 2, 4, 6, 7].map(n => `release-${n}`));
});

test("one batch carries the SKILL.md of a whole listing page of a hundred", async t => {
  const f = await fixture(t), agent = await f.pat(), value = await packet(skillMd("release"));
  assert.equal((await f.publish(value)).status, 200);
  await f.assign(agent.connection.connectionId, value.manifestDigest);
  const { principal } = (await f.authValidate(agent.token)).props;
  const read = count => f.api("/resources/skill-files", "POST",
    { uris: Array(count).fill(`skillar://private/${skillId}/${value.manifestDigest}/SKILL.md`) }, principal);
  assert.equal((await read(100)).body.files.length, 100);
  assert.equal((await read(101)).status, 400);
});
