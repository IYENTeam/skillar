// SPDX-License-Identifier: AGPL-3.0-only
import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { fixtureSearchEnv, fixtureSearchResponse } from "../../scripts/test-search-provider.mjs";
import { createPrivateSkillPackage } from "../../shared/dist/private-skill-package.js";
import { browser, origin } from "./helpers/private-mcp-auth.mjs";
import { createPrivateMcpNativeFixture as fixture, skillId, wireUri as wire } from "./helpers/private-mcp-native.mjs";
const markdown = "\uFEFF---\r\nname: 배포\r\ndescription: Deploy quartz services\r\nlicense: MIT\r\n" +
  "metadata:\r\n  소유자: synthetic\r\nallowed-tools: Read\r\ncustom: [원문, 3]\r\n---\r\nExact 원문 bytes.\r\n";
const packet = (body = markdown, files = []) => createPrivateSkillPackage([
  { path: "SKILL.md", mediaType: "text/markdown", bytes: new TextEncoder().encode(body) }, ...files,
]);
function completed(response) {
  assert.equal(response.status, 200);
  assert.equal(response.body.error, undefined);
  return response.body.result;
}

const recovery = "If this was for a skill set, pack or read plan: apply none of it, including skills already read, tell the user it failed and ask them to check access, connection and pinned versions. " +
  "Do not retry, search again or substitute on your own; you may continue the task without it. " +
  "Retry only when the user asks, with the same pinned references and without searching; for a pack, call load_pack first.";

test("real resource Worker challenges bearers and rejects foreign origins and query selectors", async t => {
  const f = await fixture(t);
  const unauthenticated = await f.forward("resource", `${origin}/mcp`, { method: "GET" });
  assert.equal(unauthenticated.status, 401);
  assert.match(unauthenticated.headers.get("www-authenticate"), /oauth-protected-resource\/mcp/);
  const metadata = await f.forward("resource", `${origin}/.well-known/oauth-protected-resource/mcp`, { method: "GET" });
  assert.equal(metadata.body.resource, `${origin}/mcp`);
  assert.deepEqual(metadata.body.authorization_servers, [origin]);
  const issued = await f.pat();
  assert.equal((await f.mcp(issued.token, "server/discover", {}, { headers: { origin: "https://evil.test" } })).status, 403);
  assert.equal((await f.forward("resource", `${origin}/mcp?access_token=not-accepted`, {
    headers: { authorization: `Bearer ${issued.token}` }, body: "{}",
  })).status, 400);
  assert.equal((await f.mcp("not-a-credential", "server/discover")).status, 401);
});

test("native MCP preserves complete Unicode frontmatter and exact BOM text and binary bytes", async t => {
  const f = await fixture(t), value = await packet(markdown, [
    { path: "data.bin", mediaType: "application/octet-stream", bytes: Uint8Array.of(0, 255, 128, 1) },
    { path: "json", mediaType: "application/json", bytes: new TextEncoder().encode('{"fixture":true}') },
  ]);
  assert.equal((await f.publish(value)).status, 200);
  const issued = await f.pat();
  await f.assign(issued.connection.connectionId, value.manifestDigest);
  const load = async uri => completed(await f.mcp(issued.token, "tools/call", { name: "load_skill", arguments: { uri } }));
  const listedTool = completed(await f.mcp(issued.token, "tools/list")).tools.find(tool => tool.name === "load_skill");
  assert.match(listedTool.description, /cannot read MCP resources/);
  assert.deepEqual(listedTool.inputSchema.required, ["uri"]);
  assert.deepEqual((await load(wire(value))).content, [{ type: "text", text: markdown }]);
  assert.deepEqual(completed(await f.mcp(issued.token, "tools/call", { name: "load_skill",
    arguments: { uri: wire(value), commit: "" } })).content, [{ type: "text", text: markdown }]);
  const supporting = name => wire(value).replace(/SKILL\.md$/, name);
  // Same text/binary split as resources/read: a file without an extension stays binary.
  assert.equal((await load(supporting("json"))).content[0].resource.blob, Buffer.from('{"fixture":true}').toString("base64"));
  assert.deepEqual((await load(supporting("data.bin"))).content, [{ type: "resource", resource: {
    uri: supporting("data.bin"), mimeType: "application/octet-stream",
    blob: Buffer.from([0, 255, 128, 1]).toString("base64") } }]);
  for (const uri of [supporting("missing.md"), "file:///etc/hosts", "skill://private/nope"]) {
    assert.equal((await load(uri)).isError, true);
  }
  const discovery = completed(await f.mcp(issued.token, "server/discover"));
  // Models copy `_meta` into tool arguments when the instructions mention it.
  assert.doesNotMatch(discovery.instructions, /_meta|trace_id/);
  assert.deepEqual(discovery.capabilities.extensions["io.modelcontextprotocol/skills"], {});
  assert.equal(discovery.capabilities.tools.listChanged, false);
  assert.equal(discovery.capabilities.resources.listChanged, false);
  const listed = completed(await f.mcp(issued.token, "skills/list"));
  assert.equal(listed.skills.length, 1);
  assert.equal(listed.skills[0].uri, wire(value));
  assert.deepEqual(listed.skills[0].frontmatter, {
    name: "배포", description: "Deploy quartz services", license: "MIT",
    metadata: { 소유자: "synthetic" }, "allowed-tools": "Read", custom: ["원문", 3],
  });
  assert.equal(listed.ttlMs, 0);
  assert.deepEqual(completed(await f.mcp(issued.token, "skills/get", { uri: wire(value) })).skill, listed.skills[0]);
  const read = completed(await f.mcp(issued.token, "resources/read", { uri: wire(value) }));
  assert.equal(read.contents[0].text, markdown);
  assert.deepEqual(Buffer.from(read.contents[0].text), Buffer.from(markdown));
  const binaryUri = wire(value).replace("SKILL.md", "data.bin");
  assert.equal(completed(await f.mcp(issued.token, "resources/read", { uri: binaryUri })).contents[0].blob,
    Buffer.from([0, 255, 128, 1]).toString("base64"));
  const extensionlessUri = wire(value).replace("SKILL.md", "json");
  assert.equal(completed(await f.mcp(issued.token, "resources/read", { uri: extensionlessUri })).contents[0].blob,
    Buffer.from('{"fixture":true}').toString("base64"));
  const resources = completed(await f.mcp(issued.token, "resources/list")).resources;
  assert.deepEqual(new Set(resources.map(file => file.uri)), new Set([wire(value), binaryUri, extensionlessUri]));
  assert.equal((await f.db.prepare("SELECT count(*) AS n FROM device_streams").first()).n, 0);
});

test("load_skill reads supporting files whose names need percent-encoding, like resources/read", async t => {
  const names = ["references/guide one.md", "references/설계.md"];
  const f = await fixture(t), value = await packet(markdown, names.map(path => (
    { path, mediaType: "text/markdown", bytes: new TextEncoder().encode(path) })));
  assert.equal((await f.publish(value)).status, 200);
  const issued = await f.pat();
  await f.assign(issued.connection.connectionId, value.manifestDigest);
  for (const name of names) {
    const raw = wire(value).replace(/SKILL\.md$/, name);
    for (const uri of [raw, new URL(raw).href]) {
      const loaded = completed(await f.mcp(issued.token, "tools/call", { name: "load_skill", arguments: { uri } }));
      assert.deepEqual(loaded.content, [{ type: "text", text: name }]);
      assert.equal(completed(await f.mcp(issued.token, "resources/read", { uri })).contents[0].text, name);
    }
  }
  const invalid = completed(await f.mcp(issued.token, "tools/call", { name: "load_skill", arguments: { uri: "SKILL.md" } }));
  assert.deepEqual(invalid, { ...invalid, isError: true, content: [{ type: "text", text: "Invalid skill URI" }] });
});

test("MCP search and reads refresh publication versions and deletion without a daemon or redeploy", async t => {
  const f = await fixture(t, { outboundService: fixtureSearchResponse });
  const first = await packet(), second = await packet(markdown + "New version.\r\n");
  const configured = await f.api("/search-provider", "POST", fixtureSearchEnv);
  assert.equal(configured.status, 200, JSON.stringify(configured.body));
  const issued = await f.pat();
  let head = (await f.publish(first)).body.skill.head;
  await f.assign(issued.connection.connectionId, first.manifestDigest);
  const found = completed(await f.mcp(issued.token, "tools/call", {
    name: "search_skills", arguments: { query: "quartz" },
  }));
  assert.equal(found.structuredContent.total, 1);
  assert.equal(found.structuredContent.candidates[0].uri, wire(first));
  assert.match(found.structuredContent.trace_id, /^[a-f0-9-]{36}$/);
  head = (await f.publish(second, head)).body.skill.head;
  await f.assign(issued.connection.connectionId, second.manifestDigest);
  assert.equal(completed(await f.mcp(issued.token, "skills/list")).skills[0].uri, wire(second));
  assert.equal(completed(await f.mcp(issued.token, "resources/read", { uri: wire(second) })).contents[0].text,
    markdown + "New version.\r\n");
  assert.equal((await f.api(`/${skillId}`, "DELETE", { base: head })).status, 200);
  assert.deepEqual(completed(await f.mcp(issued.token, "skills/list")).skills, []);
  assert.ok((await f.mcp(issued.token, "resources/read", { uri: wire(second) })).body.error);
});

test("IYEN-141: MCP search offers the model only what the connection was assigned", async t => {
  const offered = [];
  const f = await fixture(t, { publicCatalog: true, outboundService: async req => {
    offered.push(JSON.parse((await req.clone().json()).messages.at(-1).content).candidates);
    return fixtureSearchResponse(req);
  } });
  const bucket = await f.runtime.getR2Bucket("PUBLIC_SKILLS_BUCKET", "private-mcp-native-activity");
  const commit = "c".repeat(40), release = "public-fixture";
  const original = "---\nname: deploy\ndescription: Public quartz guide\n---\nPublic content\n";
  const digest = value => `sha256:${createHash("sha256").update(value).digest("hex")}`;
  const path = "deploy/SKILL.md", uri = `skill://skillar/public/${path}`;
  const file = { path, uri, digest: digest(original), size: Buffer.byteLength(original) };
  const inventory = JSON.stringify({ schema_version: 1, commit, release, aliases: {}, files: [file], skills: [{
    uri, frontmatter: { name: "deploy", description: "Public quartz guide" }, resources: [file],
  }] });
  await bucket.put(`releases/${commit}/${path}`, original);
  await bucket.put(`releases/${commit}/inventory.json`, inventory);
  await bucket.put("current.json", JSON.stringify({ commit, release, inventory_digest: digest(inventory),
    sequence: 1, revision: 1, high_water: { commit, sequence: 1 } }));
  assert.equal((await f.api("/search-provider", "POST", fixtureSearchEnv)).status, 200);
  const agent = await f.pat();
  const search = async query => completed(await f.mcp(agent.token, "tools/call",
    { name: "search_skills", arguments: { query } })).structuredContent;

  // Control: the same search while the catalog holds only the public skill.
  const control = await search("quartz");
  const controlOffered = offered.at(-1);
  const hidden = await packet("---\nname: deploy\ndescription: Unassigned quartz secret\n---\nHidden body\n");
  const published = await f.publish(hidden);
  assert.equal(published.status, 200);

  const found = await search("quartz");
  assert.deepEqual(found.candidates, control.candidates);
  assert.deepEqual(found.abstained, control.abstained);
  assert.deepEqual(offered.at(-1), controlOffered);
  assert.deepEqual(found.candidates.map(c => c.uri), [`skill://public/${commit}/skillar/public/${path}`]);
  assert.equal(found.abstained, undefined);
  assert.deepEqual(offered.at(-1).map(c => c.description), ["Public quartz guide"]);
  assert.ok(!JSON.stringify(offered).includes("Unassigned quartz secret"));

  // A later version of an assigned skill is as unassigned as another skill.
  await f.assign(agent.connection.connectionId, hidden.manifestDigest);
  const next = await packet("---\nname: deploy\ndescription: Unapproved next version\n---\nNext body\n");
  assert.equal((await f.publish(next, published.body.skill.head)).status, 200);
  await search("quartz");
  // The assigned version stands for the public skill of the same name (IYEN-369).
  assert.deepEqual(offered.at(-1).map(c => c.description), ["Unassigned quartz secret"]);
});

test("IYEN-141: a match only among unassigned skills answers like no match at all", async t => {
  const offered = [];
  const f = await fixture(t, { accounts: ["a", "b"], outboundService: async req => {
    offered.push(JSON.parse((await req.clone().json()).messages.at(-1).content).candidates);
    return fixtureSearchResponse(req);
  } });
  assert.equal((await f.publish(await packet())).status, 200);
  for (const who of ["a", "b"]) assert.equal((await f.api("/search-provider", "POST", fixtureSearchEnv, browser(who))).status, 200);
  const unassigned = await f.pat();
  const nothing = (await f.manage("POST", { name: "B", expiresInDays: 1, recordActivity: false }, browser("b"))).body;
  const answers = [];
  for (const agent of [unassigned, nothing]) {
    const { trace_id, elapsedMs, ...answer } = completed(await f.mcp(agent.token, "tools/call",
      { name: "search_skills", arguments: { query: "quartz" } })).structuredContent;
    answers.push(answer);
  }
  assert.deepEqual(answers[0], answers[1]);
  assert.deepEqual(answers[0].abstained, { reason: "no_overlap", hint: "검색 결과가 없습니다. 다른 검색어로 다시 시도해 주세요." });
  assert.ok(offered.every(candidates => candidates.length === 0));
});

test("the same connection rechecks assignments and never falls forward from the approved version", async t => {
  const f = await fixture(t, { accounts: ["a", "b"], outboundService: async req => {
    const { messages } = await req.clone().json();
    if (JSON.parse(messages.at(-1).content).query === "foreign-lantern") {
      return Response.json({ choices: [{ message: { content: "[]" } }] });
    }
    return fixtureSearchResponse(req);
  } });
  const first = await packet(), second = await packet(markdown + "Version two.\r\n");
  const foreign = await packet("---\nname: foreign-lantern\ndescription: Foreign metadata\n---\nForeign body\n");
  const published = await f.publish(first);
  assert.equal(published.status, 200);
  const head = published.body.skill.head;
  assert.equal((await f.publish(foreign, null, browser("b"))).status, 200);
  assert.equal((await f.api("/search-provider", "POST", fixtureSearchEnv)).status, 200);
  const a1 = await f.pat(true), a2 = await f.pat();
  const b = (await f.manage("POST", { name: "B", expiresInDays: 1, recordActivity: false }, browser("b"))).body;
  const _meta = { sessionId: "pilot-session-a1" };
  const search = async (agent, query) => completed(await f.mcp(agent.token, "tools/call", {
    name: "search_skills", arguments: { query }, _meta,
  })).structuredContent;
  const read = (agent, uri) => f.mcp(agent.token, "resources/read", { uri, _meta });
  const load = async (agent, uri) => completed(await f.mcp(agent.token, "tools/call", {
    name: "load_skill", arguments: { uri }, _meta,
  }));
  const refused = { isError: true, content: [{ type: "text",
    text: `Resource cannot be read. Repeating the same request will not help. ${recovery}` }] };
  const external = ({ isError, content }) => ({ isError, content });
  const externalError = ({ status, body: { id, ...body } }) => ({ status, body });
  const unassigned = await read(a1, wire(first));
  const missingUri = wire(first).replace(skillId, "8d6679d9-c606-4f4a-bbbb-37ae2199d8da");
  assert.deepEqual(external(await load(a1, wire(first))), refused);
  await f.assign(a1.connection.connectionId, first.manifestDigest);
  const approved = (await search(a1, "quartz")).candidates[0];
  assert.equal(approved.uri, wire(first));
  assert.ok(approved.reason);
  const denied = await search(a2, "quartz");
  assert.equal(denied.abstained.reason, "no_overlap");
  assert.deepEqual(denied.candidates, []);
  assert.ok(!JSON.stringify(denied).includes(first.manifestDigest));
  assert.deepEqual(completed(await f.mcp(a2.token, "resources/list")).resources, []);
  assert.ok((await f.mcp(a2.token, "skills/get", { uri: approved.uri })).body.error);
  for (const agent of [a2, b]) {
    assert.ok((await read(agent, approved.uri)).body.error);
    assert.deepEqual(external(await load(agent, approved.uri)), refused);
  }
  assert.deepEqual((await load(a1, approved.uri)).content, [{ type: "text", text: markdown }]);
  assert.deepEqual(external(await load(a1, wire(second))), refused);
  for (let i = 0; i < 2; i++) {
    assert.equal((await search(a1, "foreign-lantern")).abstained.reason, "no_overlap");
  }
  assert.equal((await f.publish(second, head)).status, 200);
  assert.equal((await search(a1, "quartz")).candidates[0].uri, approved.uri);
  const cached = completed(await read(a1, approved.uri));
  assert.equal(cached.ttlMs, 0);
  assert.equal(cached.contents[0].text, markdown);
  assert.ok((await read(a1, wire(second))).body.error);
  const bucket = await f.runtime.getR2Bucket("ACTIVITY_RAW", "private-mcp-native-activity");
  const oldResource = first.manifest.resources.find(file => file.path === "SKILL.md");
  await bucket.delete(`private-skills/account-a/1/${skillId}/${first.manifestDigest}/${oldResource.digest}`);
  const unavailable = await read(a1, approved.uri);
  assert.deepEqual(externalError(unavailable), { status: 200, body: { jsonrpc: "2.0", error: {
    code: -32603, message: `Private catalog unavailable. ${recovery}`,
  } } });
  assert.equal((await search(a1, "quartz")).candidates[0].uri, approved.uri);
  await f.assign(a1.connection.connectionId, second.manifestDigest);
  const replacement = (await search(a1, "quartz")).candidates[0].uri;
  assert.equal(replacement, wire(second));
  assert.match(completed(await read(a1, replacement)).contents[0].text, /Version two/);
  assert.equal((await f.manage("DELETE", { skillId, connectionId: a1.connection.connectionId },
    browser(), "/api/mcp/skill-shelf/assignments")).status, 200);
  assert.deepEqual(external(await load(a1, replacement)), refused);
  const revoked = await read(a1, replacement);
  const missing = await read(a1, missingUri);
  assert.deepEqual(externalError(revoked), externalError(missing));
  assert.deepEqual(externalError(unassigned), externalError(missing));
  assert.deepEqual(externalError(missing), { status: 200, body: { jsonrpc: "2.0", error: {
    code: -32602, message: `Resource cannot be read. Repeating the same request will not help. ${recovery}`,
  } } });
  assert.equal((await search(a1, "quartz")).abstained.reason, "no_overlap");
});

test("private MCP cannot read another account's registered skill or reuse a revoked token", async t => {
  const f = await fixture(t), value = await packet();
  await f.publish(value);
  const foreign = await f.manage("POST", { name: "B only", expiresInDays: 1, recordActivity: false }, browser("b"));
  assert.equal(foreign.status, 201);
  assert.deepEqual(completed(await f.mcp(foreign.body.token, "skills/list")).skills, []);
  assert.ok((await f.mcp(foreign.body.token, "resources/read", { uri: wire(value) })).body.error);
  const issued = await f.pat();
  completed(await f.mcp(issued.token, "skills/list"));
  await f.manage("DELETE", undefined, browser(), `/api/mcp/connections/${issued.connection.connectionId}`);
  assert.equal((await f.mcp(issued.token, "skills/list")).status, 401);
});

test("native standard resource listing pages above fifty without dropping cursors", async t => {
  const f = await fixture(t);
  const files = Array.from({ length: 55 }, (_, i) => ({
    path: `references/file-${String(i).padStart(2, "0")}.txt`, mediaType: "text/plain",
    bytes: new TextEncoder().encode(`synthetic ${i}`),
  }));
  const value = await packet(markdown, files);
  assert.equal((await f.publish(value)).status, 200);
  const issued = await f.pat();
  await f.assign(issued.connection.connectionId, value.manifestDigest);
  const first = completed(await f.mcp(issued.token, "resources/list"));
  assert.equal(first.resources.length, 50);
  assert.equal(typeof first.nextCursor, "string");
  const next = completed(await f.mcp(issued.token, "resources/list", { cursor: first.nextCursor }));
  assert.equal(next.resources.length, 6);
  assert.equal(next.nextCursor, undefined);
  assert.equal(new Set([...first.resources, ...next.resources].map(file => file.uri)).size, 56);
  assert.ok((await f.mcp(issued.token, "skills/list", { cursor: first.nextCursor })).body.error);
});

test("per-request MCP subscriptions finish without advertising undeliverable changes", { timeout: 10000 }, async t => {
  const f = await fixture(t), issued = await f.pat();
  const response = await f.mcp(issued.token, "subscriptions/listen", { notifications: {
    toolsListChanged: true, resourcesListChanged: true, promptsListChanged: true,
    resourceSubscriptions: ["skill://private/not-published"],
  } });
  const result = completed(response);
  assert.equal(result?.resultType, "complete");
  const acknowledged = response.messages.find(message => message.method === "notifications/subscriptions/acknowledged");
  assert.deepEqual(acknowledged.params.notifications, {});
});

test("the actual OAuth resource wrapper supports the SDK legacy transport", async t => {
  const f = await fixture(t), issued = await f.pat(), value = await packet();
  await f.publish(value);
  await f.assign(issued.connection.connectionId, value.manifestDigest);
  const initialized = completed(await f.mcp(issued.token, "initialize", {
    protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "legacy", version: "1" },
  }, { legacy: true }));
  assert.equal(initialized.protocolVersion, "2025-11-25");
  assert.match(initialized.instructions, /one search returns a read plan.*before applying any of them/);
  assert.match(initialized.instructions, /full project-specific skill before starting project behavior analysis/);
  assert.match(initialized.instructions, /full uml-modeling skill before choosing a UML diagram type/);
  assert.match(initialized.instructions, /apply none of it.*ask them to check access, connection and pinned versions.*on your own.*Retry only when the user asks.*a pack retry begins with load_pack/);
  const result = completed(await f.mcp(issued.token, "skills/list", {}, { legacy: true }));
  assert.equal(result.skills[0].uri, wire(value));
});

test("only explicit recording writes remote MCP observations through the account actor", async t => {
  const f = await fixture(t, { outboundService: fixtureSearchResponse }), value = await packet();
  assert.equal((await f.api("/search-provider", "POST", fixtureSearchEnv)).status, 200);
  await f.publish(value);
  const issued = await f.pat(true);
  await f.assign(issued.connection.connectionId, value.manifestDigest);
  const found = completed(await f.mcp(issued.token, "tools/call", {
    name: "search_skills", arguments: { query: "quartz" },
  }));
  const trace = found.structuredContent.trace_id;
  completed(await f.mcp(issued.token, "resources/read", {
    uri: wire(value), _meta: { "app.skillar/traceId": trace },
  }));
  const streams = await f.db.prepare("SELECT * FROM device_streams").all();
  assert.equal(streams.results.length, 1);
  assert.equal(streams.results[0].account_id, "account-a");
  assert.equal(streams.results[0].source_domain, "mcp");
  assert.equal(streams.results[0].sequence, 2);
  completed(await f.mcp(issued.token, "tools/call", {
    name: "load_skill", arguments: { uri: wire(value) }, _meta: { "app.skillar/traceId": trace },
  }));
  assert.equal((await f.db.prepare("SELECT * FROM device_streams").all()).results[0].sequence, 3);
  assert.equal((await f.rows("SELECT record_activity FROM mcp_connections"))[0].record_activity, 1);
});

for (const recordActivity of [false, true]) test(
  `real Pages bridge completes native OAuth with explicit recording=${recordActivity}`, async t => {
  const f = await fixture(t, { outboundService: fixtureSearchResponse });
  assert.equal((await f.api("/search-provider", "POST", fixtureSearchEnv)).status, 200);
  const session = await f.forward("session", origin, { method: "GET" });
  const cookie = session.body.cookie;
  const pages = async (path, { method = "GET", body, headers = {}, signedIn = true } = {}) => {
    const response = await f.rawForward("pages", `${origin}${path}`, {
      method, body, headers: { ...(signedIn ? { cookie } : {}), ...headers },
    });
    const text = await response.text();
    return { status: response.status, headers: response.headers, text,
      body: response.headers.get("content-type")?.includes("application/json") && text ? JSON.parse(text) : null };
  };
  assert.equal((await pages("/api/mcp/connections", { signedIn: false,
    headers: { "x-skillar-principal": JSON.stringify(browser()) } })).status, 401);
  const registered = await pages("/oauth/register", { method: "POST",
    headers: { "content-type": "application/json" }, body: {
      client_name: "Pages native integration", redirect_uris: ["http://127.0.0.1:1455/callback"],
      grant_types: ["authorization_code", "refresh_token"], response_types: ["code"],
      token_endpoint_auth_method: "none",
    } });
  assert.equal(registered.status, 201);
  const verifier = "pages-native-pkce-verifier-".repeat(3);
  const { createHash } = await import("node:crypto");
  const target = "/oauth/authorize?" + new URLSearchParams({
    response_type: "code", client_id: registered.body.client_id,
    redirect_uri: "http://127.0.0.1:1455/callback", state: "pages-native-state",
    scope: "skills:read offline_access", resource: `${origin}/mcp`,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256",
  });
  const redirect = await pages(target, { signedIn: false });
  assert.equal(redirect.status, 303);
  assert.equal(new URL(redirect.headers.get("location"), origin).searchParams.get("returnTo"), target);
  const consent = await pages(target);
  assert.equal(consent.status, 200);
  const handle = /name="handle" value="([^"]+)"/.exec(consent.text)?.[1];
  assert.ok(handle);
  const nativeCookies = consent.headers.getSetCookie().map(value => value.split(";")[0]).join("; ");
  const approved = await pages("/oauth/authorize", { method: "POST",
    headers: { origin, cookie: `${cookie}; ${nativeCookies}`, "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ handle, decision: "approve",
      ...(recordActivity ? { recordActivity: "yes" } : {}) }).toString() });
  assert.equal(approved.status, 302);
  const code = new URL(approved.headers.get("location")).searchParams.get("code");
  assert.ok(code);
  const tokens = await pages("/oauth/token", { method: "POST", signedIn: false,
    headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({
      grant_type: "authorization_code", code, client_id: registered.body.client_id,
      redirect_uri: "http://127.0.0.1:1455/callback", code_verifier: verifier, resource: `${origin}/mcp`,
    }).toString() });
  assert.equal(tokens.status, 200);
  const value = await packet();
  await f.publish(value);
  const authorized = await f.validate(tokens.body.access_token);
  await f.assign(authorized.props.principal.connectionId, value.manifestDigest);
  const listed = completed(await f.mcp(tokens.body.access_token, "skills/list"));
  assert.equal(listed.skills[0].uri, wire(value));
  const found = completed(await f.mcp(tokens.body.access_token, "tools/call", {
    name: "search_skills", arguments: { query: "quartz" },
  }));
  completed(await f.mcp(tokens.body.access_token, "resources/read", {
    uri: wire(value), _meta: { "app.skillar/traceId": found.structuredContent.trace_id },
  }));
  const observationCount = await f.db.prepare("SELECT count(*) AS n FROM device_streams").first();
  assert.equal(observationCount.n, recordActivity ? 1 : 0);
  if (recordActivity) {
    assert.equal((await f.db.prepare("SELECT sequence FROM device_streams").first()).sequence, 2);
  }
  const connections = await pages("/api/mcp/connections");
  assert.equal(connections.status, 200);
  assert.equal(connections.body.connections[0].kind, "oauth");
  assert.equal(connections.body.connections[0].recordActivity, recordActivity);
  const revoked = await pages(`/api/mcp/connections/${connections.body.connections[0].connectionId}`, {
    method: "DELETE", headers: { origin },
  });
  assert.equal(revoked.status, 200);
  assert.equal((await f.mcp(tokens.body.access_token, "skills/list")).status, 401);
});

test("browser authorization failures recover in HTML without changing API errors or native challenges", async t => {
  const f = await fixture(t);
  const session = await f.forward("session", origin, { method: "GET" });
  for (const signedIn of [false, true]) {
    const response = await f.rawForward("pages", `${origin}/oauth/authorize`, {
      method: "POST",
      headers: { origin, accept: "text/html", "content-type": "application/x-www-form-urlencoded",
        ...(signedIn ? { cookie: session.body.cookie } : {}) },
      body: new URLSearchParams({ handle: "invalid-synthetic-handle", decision: "approve" }).toString(),
    });
    assert.equal(response.status, signedIn ? 400 : 401);
    assert.match(response.headers.get("content-type"), /^text\/html/);
    assert.match(response.headers.get("cache-control"), /no-store/);
    const html = await response.text();
    assert.match(html, /<main id="main">/);
    assert.match(html, /href="\/connections\/"/);
    assert.doesNotMatch(html, /invalid-synthetic-handle/);
  }
  const protocol = await f.rawForward("pages", `${origin}/mcp`, {
    method: "POST", headers: { accept: "text/html", "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
  });
  assert.equal(protocol.status, 401);
  assert.match(protocol.headers.get("www-authenticate"), /oauth-protected-resource\/mcp/);
  assert.notEqual(protocol.headers.get("content-type"), "text/html; charset=utf-8");
  const api = await f.rawForward("pages", `${origin}/api/mcp/connections`, {
    method: "GET", headers: { accept: "text/html" },
  });
  assert.equal(api.status, 401);
  assert.match(api.headers.get("content-type"), /^application\/json/);
});

test("concurrent consented MCP calls serialize native recording cuts without dropping observations", async t => {
  const f = await fixture(t, { outboundService: fixtureSearchResponse }), issued = await f.pat(true);
  assert.equal((await f.api("/search-provider", "POST", fixtureSearchEnv)).status, 200);
  const value = await packet();
  await f.publish(value);
  await f.assign(issued.connection.connectionId, value.manifestDigest);
  const calls = await Promise.all(Array.from({ length: 3 }, () => f.mcp(issued.token, "tools/call", {
    name: "search_skills", arguments: { query: "quartz" },
  })));
  for (const response of calls) assert.equal(completed(response).isError, undefined);
  const stream = await f.db.prepare("SELECT sequence,journal_through FROM device_streams").first();
  assert.equal(stream.sequence, 3);
  assert.equal(stream.journal_through, 3);
});

test("HTTP cancellation reaches the in-flight native SDK resource handler and its backend signal", async t => {
  const f = await fixture(t), issued = await f.pat();
  const value = await packet();
  await f.publish(value);
  await f.assign(issued.connection.connectionId, value.manifestDigest);
  const response = await f.forward("cancel", origin, { body: { token: issued.token, uri: wire(value) } });
  assert.equal(response.status, 200);
  assert.equal(response.body.backendAborted, true);
  assert.equal((await f.db.prepare("SELECT count(*) AS n FROM device_streams").first()).n, 0);
});

test("malformed local trace metadata returns invalid params before recording a read", async t => {
  const f = await fixture(t), issued = await f.pat(true), value = await packet();
  await f.publish(value);
  await f.assign(issued.connection.connectionId, value.manifestDigest);
  for (const _meta of [
    { "app.skillar/traceId": 123 }, { "app.skillar/traceId": null },
    { "app.gisool/traceId": "x".repeat(129) },
  ]) {
    const response = await f.mcp(issued.token, "resources/read", { uri: wire(value), _meta });
    assert.equal(response.body.error.code, -32602);
  }
  assert.equal((await f.db.prepare("SELECT count(*) AS n FROM device_streams").first()).n, 0);
});

test("search provider routes query, task context and candidate metadata only to the authenticated account's endpoint", async t => {
  const calls = [];
  const f = await fixture(t, { accounts: ["a", "b", "d"], outboundService: async req => {
    const { model, messages } = await req.json();
    const data = JSON.parse(messages[1].content);
    calls.push({ url: req.url, authorization: req.headers.get("authorization"), model, ...data });
    return Response.json({ choices: [{ message: { content: data.query === "empty selection" ? "[]" : "[2,0,0]" } }] });
  } });
  const versions = new Map();
  for (const account of ["a", "b", "d"]) {
    const value = await packet(`---\nname: skill-${account}\ndescription: private metadata ${account}\n---\nprivate body ${account}\n`);
    versions.set(account, value.manifestDigest);
    assert.equal((await f.publish(value, null, browser(account))).status, 200);
  }
  for (const account of ["a", "b"]) {
    const settings = {
      SKILLAR_SEARCH_BASE_URL: `https://provider-${account}.example.com/v1`,
      SKILLAR_SEARCH_API_KEY: `synthetic-key-${account}`,
      SKILLAR_SEARCH_MODEL: ` model-${account} `,
    };
    for (const method of ["POST", "GET"]) {
      const reply = await f.forward("activity", "https://activity.internal/v1/private-skills/search-provider", {
        method, body: method === "POST" ? settings : undefined, headers: {
          "content-type": "application/json", "x-skillar-principal": JSON.stringify(browser(account)),
          "x-skillar-search-provider-model": "1",
        },
      });
      assert.equal(reply.status, 200);
      assert.deepEqual(reply.body, { configured: true, model: `model-${account}` });
    }
  }
  const tokens = new Map();
  for (const account of ["a", "b", "d"]) {
    const issued = await f.manage("POST", { name: "isolated search", expiresInDays: 1, recordActivity: false }, browser(account));
    assert.equal(issued.status, 201);
    await f.assign(issued.body.connection.connectionId, versions.get(account), skillId, browser(account));
    tokens.set(account, issued.body.token);
  }
  const search = async (account, args) => completed(await f.mcp(tokens.get(account), "tools/call", {
    name: "search_skills", arguments: args,
  }));
  await Promise.all(["a", "b"].flatMap(account => [false, true].map(async contextual => {
    const current_task = `Task ${account}`, next_action = `Action ${account}`;
    const query = contextual ? `Current task: ${current_task}\nNext action: ${next_action}` : `query ${account}`;
    const result = await search(account, contextual ? { current_task, next_action } : { query });
    assert.equal(result.isError, undefined, JSON.stringify(result));
    assert.equal(result.structuredContent.total, 1);
    assert.equal(result.structuredContent.candidates[0].name, `skill-${account}`);
    assert.deepEqual(calls.filter(call => call.query === query), [{
      url: `https://provider-${account}.example.com/v1/chat/completions`,
      authorization: `Bearer synthetic-key-${account}`, model: `model-${account}`, mode: "discovery",
      query, candidates: [{ id: 0, name: `skill-${account}`, description: `private metadata ${account}`, automatic: true }],
    }]);
  })));
  const missing = await search("d", { current_task: "Task d", next_action: "Action d" });
  assert.equal(missing.isError, true);
  assert.equal(missing.content[0].text, "search_provider_not_configured");
  assert.equal(calls.length, 4);
});

test("unconfigured legacy MCP query keeps the empty result and setup hint", async t => {
  const f = await fixture(t), { token } = await f.pat();
  const reply = completed(await f.mcp(token, "tools/call", {
    name: "search_skills", arguments: { query: "quartz" },
  }));
  assert.equal(reply.isError, undefined);
  const parsed = JSON.parse(reply.content[0].text);
  assert.deepEqual(parsed, reply.structuredContent);
  assert.match(parsed.trace_id, /^[a-f0-9-]{36}$/);
  assert.equal(parsed.total, 0);
  assert.deepEqual(parsed.candidates, []);
  assert.deepEqual(parsed.abstained, {
    reason: "no_overlap",
    hint: "Configure your search agent provider at https://skillar.sh/dashboard/#search-provider before searching.",
  });
});

test("hosted task search filters semantic matches before returning ranks, reasons or references", async t => {
  const requests = [];
  const match = { current_task: "Coordinate rollout", next_action: "Promote the build" };
  const fallback = { ...match, next_action: "Promote with shared guidance" };
  const reason = "Use private-a for a controlled rollout.";
  let arrayAnswer;
  const f = await fixture(t, { accounts: ["a", "b"], publicCatalog: true, outboundService: async req => {
    const { messages } = await req.json();
    const data = JSON.parse(messages[1].content);
    requests.push({ url: req.url, ...data });
    if (arrayAnswer) {
      const ids = JSON.stringify(data.candidates.map(({ id }) => ({ id, reason: "Array match" })));
      return Response.json({ choices: [{ message: { content: arrayAnswer(ids) } }] });
    }
    if (messages[0].content.includes("short-lowercase-slug")) {
      const project = data.candidates.filter(c => c.name === "private-a").map(c => c.id);
      const publicIds = data.candidates.filter(c => c.name === "published-original").map(c => c.id);
      return Response.json({ choices: [{ message: { content: JSON.stringify({
        ranked: [...project, ...publicIds].map(id => ({ id, reason: "Pinned match" })),
        axes: [{ id: "project", candidates: project }, { id: "deliverable", candidates: publicIds }],
        read_plan: [{ before_action: "Analyze rollout", required: project },
          { before_action: "Write report", required: publicIds }],
      }) } }] });
    }
    const selected = data.candidates.filter(c => c.description === "Approved quartz guide" ||
      (data.query.endsWith(fallback.next_action) && c.name === "published-original"));
    return Response.json({ choices: [{ message: { content: JSON.stringify(selected.map(({ id, name }) =>
      ({ id, reason: name === "published-original" ? "Shared quartz guide fits." : reason }))) } }] });
  } });
  const bucket = await f.runtime.getR2Bucket("PUBLIC_SKILLS_BUCKET", "private-mcp-native-activity");
  const commit = "c".repeat(40), release = "public-fixture";
  const original = "---\nname: published-original\ndescription: Shared quartz guide\n---\nOriginal content\n";
  const digest = value => `sha256:${createHash("sha256").update(value).digest("hex")}`;
  const path = "published-original/SKILL.md", uri = `skill://skillar/public/${path}`;
  const file = { path, uri, digest: digest(original), size: Buffer.byteLength(original) };
  const inventory = JSON.stringify({ schema_version: 1, commit, release, aliases: {}, files: [file], skills: [{
    uri, frontmatter: { name: "published-original", description: "Shared quartz guide" }, resources: [file],
  }] });
  await bucket.put(`releases/${commit}/${path}`, original);
  await bucket.put(`releases/${commit}/inventory.json`, inventory);
  await bucket.put("current.json", JSON.stringify({ commit, release, inventory_digest: digest(inventory),
    sequence: 1, revision: 1, high_water: { commit, sequence: 1 } }));
  const first = await packet("---\nname: private-a\ndescription: Approved quartz guide\n---\nApproved body\n");
  const next = await packet("---\nname: private-a-current\ndescription: Current rollout guide\n---\nCurrent body\n");
  const other = await packet("---\nname: private-b\ndescription: Private quartz b\n---\nOther body\n");
  const published = await f.publish(first, null, browser("a"));
  assert.equal(published.status, 200);
  assert.equal((await f.publish(other, null, browser("b"))).status, 200);
  assert.equal((await f.api("/search-provider", "POST", fixtureSearchEnv, browser("a"))).status, 200);
  assert.equal((await f.api("/search-provider", "POST", { ...fixtureSearchEnv,
    SKILLAR_SEARCH_BASE_URL: "https://provider-b.example.com/v1" }, browser("b"))).status, 200);
  const assigned = await f.pat(), unassigned = await f.pat();
  await f.assign(assigned.connection.connectionId, first.manifestDigest);
  assert.equal((await f.publish(next, published.body.skill.head)).status, 200);
  const foreign = await f.manage("POST", { name: "foreign connection", expiresInDays: 1, recordActivity: false }, browser("b"));
  assert.equal(foreign.status, 201);
  const search = async (token, args, version, headers) => {
    const reply = completed(await f.mcp(token, "tools/call", { name: "search_skills", arguments: args,
      ...(version === undefined ? {} : { _meta: { "sh.skillar/discovery-version": version } }) }, { headers }));
    assert.equal(reply.isError, undefined, JSON.stringify(reply));
    assert.deepEqual(JSON.parse(reply.content[0].text), reply.structuredContent);
    return reply.structuredContent;
  };
  const approved = await search(assigned.token, match);
  assert.equal(approved.total, 1);
  assert.equal(approved.candidates[0].uri, wire(first));
  assert.equal(approved.candidates[0].name, "private-a");
  assert.equal(approved.candidates[0].reason, reason);
  assert.ok(!JSON.stringify(approved).includes("Current rollout guide"));
  const denied = await search(unassigned.token, match);
  assert.equal(denied.total, 0);
  assert.deepEqual(denied.candidates, []);
  assert.deepEqual(denied.abstained, { reason: "no_overlap", hint: "검색 결과가 없습니다. 다른 검색어로 다시 시도해 주세요." });
  assert.equal((await search(foreign.body.token, match)).abstained.reason, "no_overlap");
  const alternative = await search(unassigned.token, { ...fallback, limit: 1 });
  assert.deepEqual(alternative.candidates.map(c => c.name), ["published-original"]);
  assert.equal(alternative.candidates[0].rank, 1);
  assert.equal(alternative.total, 1);
  assert.equal(alternative.abstained, undefined);
  assert.match(alternative.candidates[0].reason, /Shared quartz guide/);
  for (const result of [denied, alternative]) {
    const serialized = JSON.stringify(result);
    for (const hidden of ["private-a", "Approved quartz guide", "Current rollout guide", reason,
      first.manifestDigest, next.manifestDigest]) {
      assert.ok(!serialized.includes(hidden));
    }
  }
  const expected = (account, args, assigned = []) => ({
    url: account === "a" ? `${fixtureSearchEnv.SKILLAR_SEARCH_BASE_URL}/chat/completions` : "https://provider-b.example.com/v1/chat/completions",
    query: `Current task: ${args.current_task}\nNext action: ${args.next_action}`, mode: "discovery",
    candidates: [...assigned, { name: "published-original", description: "Shared quartz guide", automatic: true }]
      .map((candidate, id) => ({ id, ...candidate })),
  });
  // Only the assigned version is offered: not the newer one, and nothing to a connection without assignments.
  assert.deepEqual(requests, [expected("a", match, [{ name: "private-a", description: "Approved quartz guide", automatic: true }]),
    expected("a", match), expected("b", match), expected("a", fallback)]);
  const publicUri = alternative.candidates[0].uri;
  assert.equal(publicUri, `skill://public/${commit}/skillar/public/${path}`);
  const read = completed(await f.mcp(unassigned.token, "resources/read", { uri: publicUri }));
  assert.deepEqual(read.contents, [{ uri: publicUri, mimeType: "text/markdown", text: original }]);
  const loaded = completed(await f.mcp(unassigned.token, "tools/call", { name: "load_skill", arguments: { uri: publicUri } }));
  assert.deepEqual(loaded.content, [{ type: "text", text: original }]);
  const args = { ...fallback, limit: 1 };
  const extended = await search(assigned.token, args, 1);
  assert.deepEqual(Object.keys(extended).sort(), ["discovery", "recommendation", "trace_id"]);
  assert.deepEqual(extended.recommendation, { kind: "set",
    skills: [{ uri: wire(first), digest: approved.candidates[0].digest, invocation: "automatic" },
      { uri: publicUri, digest: file.digest, invocation: "automatic" }],
    reason: "Covers the needed parts of this task: project, deliverable" });
  assert.deepEqual(extended.discovery, {
    version: 1,
    axes: [{ id: "project", required: [{ uri: wire(first), digest: approved.candidates[0].digest }] },
      { id: "deliverable", required: [{ uri: publicUri, digest: file.digest }] }],
    read_plan: [{ step_id: "step-1", before_action: "Analyze rollout", required: [{ uri: wire(first), digest: approved.candidates[0].digest }] },
      { step_id: "step-2", before_action: "Write report", required: [{ uri: publicUri, digest: file.digest }] }],
  });
  assert.deepEqual(requests.at(-1).candidates.map(c => c.name), ["private-a", "published-original"]);
  const viaHeader = await search(assigned.token, args, undefined, { "skillar-discovery-version": "1" });
  assert.deepEqual({ ...viaHeader, trace_id: extended.trace_id }, extended);
  const unmarked = await search(assigned.token, args);
  assert.equal(unmarked.discovery, undefined);
  assert.equal(unmarked.recommendation, undefined);
  assert.equal((await search(assigned.token, args, undefined, { "skillar-discovery-version": "2" })).discovery, undefined);
  const noAssignment = await search(unassigned.token, args, 1);
  assert.deepEqual(noAssignment.discovery.axes[0], { id: "project", required: [] });
  assert.deepEqual(noAssignment.recommendation, { kind: "skill", uri: publicUri, digest: file.digest,
    invocation: "automatic", reason: "Pinned match" });
  assert.equal(noAssignment.candidates, undefined);
  assert.deepEqual(noAssignment.discovery.read_plan, extended.discovery.read_plan.slice(1));
  assert.deepEqual(requests.at(-1).candidates.map(c => c.name), ["published-original"]);
  // A provider that ignores the plan format and returns a bare or fenced array is served like an unmarked request.
  for (const wrap of [ids => ids, ids => `Here:\n\`\`\`json\n${ids}\n\`\`\``]) {
    arrayAnswer = wrap;
    const fallback = await search(assigned.token, args, 1);
    const plain = await search(assigned.token, args);
    assert.ok(plain.candidates.length);
    // Same shape and references. A version 1 search offers only assigned skills, so it can keep the model's reason.
    const bare = ({ trace_id, candidates, ...rest }) => ({ ...rest, candidates: candidates.map(({ reason, ...c }) => c) });
    assert.deepEqual(bare(fallback), bare(plain));
  }
  arrayAnswer = undefined;
  const unsupportedVersion = await search(unassigned.token, args, 2);
  assert.equal(unsupportedVersion.discovery, undefined);
  assert.deepEqual(unsupportedVersion.candidates, alternative.candidates);

});

test("task context and a legacy query share hosted MCP selection; abstention differs from provider failures", { timeout: 35000 }, async t => {
  const calls = [];
  const f = await fixture(t, { outboundService: async req => {
    const { messages } = await req.json();
    const data = JSON.parse(messages[1].content);
    calls.push({ prompt: messages[0].content, ...data });
    if (data.query.endsWith("Stall")) await new Promise(resolve => setTimeout(resolve, 20500));
    if (data.query.endsWith("Fail")) return new Response(null, { status: 502 });
    const action = data.query.split("\nNext action: ").at(-1);
    const target = { quartz: "deploy", "Deploy quartz": "deploy", "Check invoices": "billing" }[action];
    const chosen = data.candidates.find(c => c.name === target);
    return Response.json({ choices: [{ message: { content: JSON.stringify(chosen ? [
      { id: chosen.id, reason: `Matches ${target}\nwork.` },
    ] : []) } }] });
  } });
  const skill = (name, description) => packet(`---\nname: ${name}\ndescription: ${description}\n---\nProof: ${name}.\n`);
  const deployment = await skill("deploy", "Deploy quartz"), billing = await skill("billing", "Check invoices");
  assert.equal((await f.publish(deployment)).status, 200);
  assert.equal((await f.publish(billing, null, browser(), "268b4d0b-ffe7-4ba4-b36b-4cef802b2f77")).status, 200);
  const { token, connection } = await f.pat(true);
  await f.assign(connection.connectionId, deployment.manifestDigest);
  await f.assign(connection.connectionId, billing.manifestDigest, "268b4d0b-ffe7-4ba4-b36b-4cef802b2f77");
  const search = async args => completed(await f.mcp(token, "tools/call", { name: "search_skills", arguments: args }));
  const forAction = next_action => search({ current_task: "Close the weekly checklist", next_action });
  async function expectFailure(promise, error) {
    const reply = await promise;
    assert.equal(reply.isError, true);
    assert.equal(reply.content[0].text, error);
    assert.equal(reply.structuredContent, undefined);
  }
  await expectFailure(forAction("Deploy quartz"), "search_provider_not_configured");
  assert.equal(calls.length, 0);
  assert.equal((await f.api("/search-provider", "POST", fixtureSearchEnv)).status, 200);
  const legacy = await search({ query: "quartz" });
  const deploy = await forAction("Deploy quartz"), audit = await forAction("Check invoices");
  const listed = completed(await f.mcp(token, "tools/list")).tools.find(tool => tool.name === "search_skills");
  assert.ok(!("query" in listed.inputSchema.properties));
  assert.ok(!listed.inputSchema.required?.some(key => ["current_task", "next_action"].includes(key)));
  assert.match(listed.description, /both fields together/);
  const mixed = completed(await f.mcp(token, "tools/call", { name: "search_skills",
    arguments: { current_task: "Close the weekly checklist", next_action: "Deploy quartz", query: "PRIVATE_UNLISTED" } }));
  assert.deepEqual(mixed.structuredContent.candidates, deploy.structuredContent.candidates);
  assert.ok(!JSON.stringify(calls).includes("PRIVATE_UNLISTED"), "the provider never receives the unlisted query");
  // The old text parser and the structured MCP result see the same candidate contract.
  assert.deepEqual(JSON.parse(legacy.content[0].text), legacy.structuredContent);
  assert.deepEqual(legacy.structuredContent.candidates, deploy.structuredContent.candidates);
  assert.equal(legacy.structuredContent.candidates[0].uri, wire(deployment));
  assert.equal(new Set(calls.map(call => call.prompt)).size, 1);
  assert.deepEqual(calls.map(({ query }) => query), ["quartz",
    "Current task: Close the weekly checklist\nNext action: Deploy quartz",
    "Current task: Close the weekly checklist\nNext action: Check invoices",
    "Current task: Close the weekly checklist\nNext action: Deploy quartz"]);
  for (const [result, name] of [[deploy, "deploy"], [audit, "billing"]]) {
    const hit = result.structuredContent.candidates[0];
    assert.equal(hit.name, name);
    assert.equal(hit.reason, `Matches ${name} work.`);
    const read = completed(await f.mcp(token, "resources/read", { uri: hit.uri }));
    assert.ok(read.contents[0].text.includes(`Proof: ${name}.`));
  }
  const none = await forAction("Plant tulips");
  assert.equal(none.structuredContent.abstained.reason, "no_overlap");
  assert.deepEqual(none.structuredContent.candidates, []);
  await expectFailure(forAction("Fail"), "search_provider_unavailable");
  await expectFailure(forAction("Stall"), "search_provider_timeout");
});


test("single-skill preview returns one pinned recommendation without changing legacy callers", async t => {
  const f = await fixture(t, { outboundService: fixtureSearchResponse, singleRecommendationPreview: true });
  const value = await packet(), { token, connection } = await f.pat();
  assert.equal((await f.api("/search-provider", "POST", fixtureSearchEnv)).status, 200);
  assert.equal((await f.publish(value)).status, 200);
  await f.assign(connection.connectionId, value.manifestDigest);
  const search = async args => completed(await f.mcp(token, "tools/call", { name: "search_skills", arguments: args })).structuredContent;
  const preview = await search({ current_task: "Review quartz", next_action: "Inspect diff" });
  assert.deepEqual(Object.keys(preview).sort(), ["recommendation", "trace_id"]);
  assert.equal(preview.recommendation.kind, "skill");
  assert.equal(preview.recommendation.uri, wire(value));
  assert.ok(preview.recommendation.reason.trim());
  assert.equal((await search({ query: "quartz" })).candidates[0].uri, wire(value));
});

test("only a listed account gets the new search; everyone else is served as before despite flags and version marks", async t => {
  for (const newSearchAccounts of [null, "", " , ", "account-other,account-a-suffix", "account-other, account-a "]) {
    const listed = newSearchAccounts?.includes(" account-a ") ?? false, prompts = [];
    const f = await fixture(t, { newSearchAccounts, singleRecommendationPreview: true, packRecommendationPreview: true,
      outboundService: async req => {
        const { messages } = await req.json();
        prompts.push(messages[0].content);
        const ids = JSON.parse(messages[1].content).candidates.map(c => c.id);
        const ranked = ids.map(id => ({ id, reason: "Pinned match" }));
        return Response.json({ choices: [{ message: { content: JSON.stringify(
          messages[0].content.includes("short-lowercase-slug")
            ? { ranked, axes: [{ id: "review", candidates: ids }], read_plan: [{ before_action: "Review", required: ids }] }
            : ranked) } }] });
      } });
    const value = await packet(), { token, connection } = await f.pat();
    assert.equal((await f.api("/search-provider", "POST", fixtureSearchEnv)).status, 200);
    assert.equal((await f.publish(value)).status, 200);
    await f.assign(connection.connectionId, value.manifestDigest);
    const instructions = completed(await f.mcp(token, "server/discover")).instructions;
    const tool = completed(await f.mcp(token, "tools/list")).tools.find(({ name }) => name === "search_skills");
    const found = completed(await f.mcp(token, "tools/call", { name: "search_skills",
      arguments: { current_task: "Review quartz", next_action: "Inspect diff" },
      _meta: { "sh.skillar/discovery-version": 1 } }, { headers: { "skillar-discovery-version": "1" } })).structuredContent;
    const missing = await f.mcp(token, "tools/call", { name: "load_skill",
      arguments: { uri: wire(value).replace("SKILL.md", "missing.md") } });
    const label = JSON.stringify(newSearchAccounts);
    assert.equal(prompts.at(-1).includes("short-lowercase-slug"), listed, label);
    assert.equal(/read_plan/.test(instructions), listed, label);
    assert.equal(/skill set, pack or read plan/.test(instructions), listed, label);
    assert.equal(/single recommendation/.test(tool.description), listed, label);
    assert.equal(/skill set, pack or read plan/.test(JSON.stringify(missing.body)), listed, label);
    assert.match(JSON.stringify(missing.body), /[Cc]annot be read|not be read|unavailable/, label);
    assert.deepEqual(Object.keys(found).sort(), listed ? ["discovery", "recommendation", "trace_id"]
      : ["candidates", "note", "total", "trace_id"], label);
  }
});

for (const [kind, privateBody] of [["the same content", "Shared body\n"], ["other content", "My edited body\n"]]) {
  test(`IYEN-369: an assigned private skill stands for the public one of the same name with ${kind}`, async t => {
    const offered = [];
    const f = await fixture(t, { publicCatalog: true, outboundService: async req => {
      const { messages } = await req.json();
      const data = JSON.parse(messages[1].content);
      offered.push(data.candidates.map(c => c.name));
      const ids = data.candidates.map(c => c.id);
      return Response.json({ choices: [{ message: { content: JSON.stringify(
        messages[0].content.includes("short-lowercase-slug")
          ? { ranked: ids.map(id => ({ id, reason: "Match" })), axes: [{ id: "project", candidates: ids }],
            read_plan: [{ before_action: "Start", required: ids }] }
          : ids.map(id => ({ id, reason: "Match" }))) } }] });
    } });
    const bucket = await f.runtime.getR2Bucket("PUBLIC_SKILLS_BUCKET", "private-mcp-native-activity");
    const commit = "c".repeat(40), release = "public-fixture";
    const head = "---\nname: twin-skill\ndescription: Shared quartz guide\n---\n";
    const original = `${head}Shared body\n`;
    const digest = value => `sha256:${createHash("sha256").update(value).digest("hex")}`;
    const path = "twin-skill/SKILL.md", uri = `skill://skillar/public/${path}`;
    const file = { path, uri, digest: digest(original), size: Buffer.byteLength(original) };
    const inventory = JSON.stringify({ schema_version: 1, commit, release, aliases: {}, files: [file], skills: [{
      uri, frontmatter: { name: "twin-skill", description: "Shared quartz guide" }, resources: [file],
    }] });
    await bucket.put(`releases/${commit}/${path}`, original);
    await bucket.put(`releases/${commit}/inventory.json`, inventory);
    await bucket.put("current.json", JSON.stringify({ commit, release, inventory_digest: digest(inventory),
      sequence: 1, revision: 1, high_water: { commit, sequence: 1 } }));
    const publicUri = `skill://public/${commit}/skillar/public/${path}`;
    const mine = await packet(`${head}${privateBody}`);
    assert.equal((await f.publish(mine)).status, 200);
    assert.equal((await f.api("/search-provider", "POST", fixtureSearchEnv)).status, 200);
    const assigned = await f.pat(), unassigned = await f.pat();
    await f.assign(assigned.connection.connectionId, mine.manifestDigest);
    const args = { current_task: "Coordinate rollout", next_action: "Promote the build" };
    const search = async (token, version) => completed(await f.mcp(token, "tools/call", { name: "search_skills",
      arguments: args, ...(version === undefined ? {} : { _meta: { "sh.skillar/discovery-version": version } }) }))
      .structuredContent;

    const found = await search(assigned.token);
    assert.equal(found.total, 1);
    assert.deepEqual(found.candidates.map(c => [c.uri, c.rank]), [[wire(mine), 1]]);
    assert.deepEqual(offered.at(-1), ["twin-skill"]);
    const planned = await search(assigned.token, 1);
    assert.equal(planned.recommendation.uri, wire(mine));
    assert.deepEqual(planned.discovery.axes[0].required.map(ref => ref.uri), [wire(mine)]);
    assert.deepEqual(planned.discovery.read_plan.flatMap(step => step.required.map(ref => ref.uri)), [wire(mine)]);
    assert.deepEqual(offered.at(-1), ["twin-skill"]);

    const other = await search(unassigned.token);
    assert.equal(other.total, 1);
    assert.deepEqual(other.candidates.map(c => c.uri), [publicUri]);
    const read = completed(await f.mcp(assigned.token, "resources/read", { uri: publicUri }));
    assert.equal(read.contents[0].text, original);
  });
}
