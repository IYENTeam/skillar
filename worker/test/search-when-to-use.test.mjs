// SPDX-License-Identifier: AGPL-3.0-only
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { fixtureSearchEnv, fixtureSearchResponse } from "../../scripts/test-search-provider.mjs";
import { createPrivateSkillPackage } from "../../shared/dist/private-skill-package.js";
import { SearchProviderError, selectSkills } from "../../shared/search/agent.ts";
import { skillRead } from "../src/skill-tools.ts";
import { createPrivateMcpNativeFixture } from "./helpers/private-mcp-native.mjs";

const candidate = (name, whenToUse, automatic = true) => ({ name, description: `${name} description`, automatic, whenToUse });
async function offered(candidates, options = {}) {
  let user;
  const result = await selectSkills({ settings: fixtureSearchEnv, query: "q", mode: "discovery", candidates: () => candidates, ...options,
    fetcher: async (_url, init) => {
      user = JSON.parse(init.body).messages.at(-1).content;
      return Response.json({ choices: [{ message: { content: "[0]" } }] });
    } });
  return { user, matches: result.matches, candidates: JSON.parse(user).candidates };
}

test("only candidates with a when_to_use value carry one", async () => {
  const { user } = await offered([candidate("a", "A일 때"), candidate("b"), candidate("c", ""), candidate("d", " \n")]);
  assert.equal(user, '{"query":"q","mode":"discovery","candidates":[' +
    '{"id":0,"name":"a","description":"a description","automatic":true,"when_to_use":"A일 때"},' +
    '{"id":1,"name":"b","description":"b description","automatic":true},' +
    '{"id":2,"name":"c","description":"c description","automatic":true},' +
    '{"id":3,"name":"d","description":"d description","automatic":true}]}');
});

test("when_to_use is cut at 500 code points without changing the stored candidate", async () => {
  for (const [value, expected] of [["가".repeat(500), "가".repeat(500)], ["가".repeat(501), "가".repeat(500)],
    ["😀".repeat(501), "😀".repeat(500)], ["a" + "😀".repeat(600), "a" + "😀".repeat(499)]]) {
    const original = candidate("a", value);
    const { candidates, matches } = await offered([original]);
    assert.equal(candidates[0].when_to_use, expected);
    assert.equal(matches[0], original);
    assert.equal(original.whenToUse, value);
  }
});

test("when_to_use is dropped from every candidate only when it takes the data over 512,000 bytes", async () => {
  const bytes = text => Buffer.byteLength(text);
  const list = [candidate("small", "짧은 값"), candidate("large", "값")];
  const room = 512_000 - bytes((await offered(list)).user);
  list[1].description += "x".repeat(room);
  const full = await offered(list);
  assert.equal(bytes(full.user), 512_000);
  assert.ok(full.candidates.every(c => c.when_to_use));
  list[1].description += "x";
  const reduced = await offered(list);
  assert.ok(reduced.candidates.every(c => !("when_to_use" in c)));
  assert.deepEqual(reduced.matches, [list[0]]);
  await assert.rejects(offered([candidate("huge", undefined), { ...candidate("b", "값"), description: "x".repeat(512_000) }]),
    error => error instanceof SearchProviderError && /exceeds/.test(error.message));
});

test("automatic mode still offers only automatic candidates", async () => {
  const { candidates } = await offered([candidate("manual", "직접 부를 때", false), candidate("auto", "늘")], { mode: "automatic" });
  assert.deepEqual(candidates, [{ id: 0, name: "auto", description: "auto description", automatic: true, when_to_use: "늘" }]);
});

const digest = value => `sha256:${createHash("sha256").update(value).digest("hex")}`;
const long = "공개 배포 때 ".repeat(100).trim();
function publicRelease(source) {
  const commit = "c".repeat(40), release = "fixture";
  const files = [], skills = [];
  for (const [name, extra] of [["with-value", { when_to_use: long }], ["hyphenated", { "when-to-use": "붙임표 이름" }], ["without", {}], ["not-text", { when_to_use: ["a"] }]]) {
    const uri = `skill://skillar/${source}/${name}/SKILL.md`, file = { path: `${name}/SKILL.md`, uri, digest: digest(name), size: name.length };
    files.push(file);
    skills.push({ uri, frontmatter: { name, description: "Public quartz guide", ...extra }, resources: [{ uri, digest: file.digest, size: file.size }] });
  }
  const inventory = JSON.stringify({ schema_version: 1, commit, release, aliases: {}, files, skills });
  return { [`releases/${commit}/inventory.json`]: inventory, "current.json": JSON.stringify({ commit, release, inventory_digest: digest(inventory),
    sequence: 1, revision: 1, high_water: { commit, sequence: 1 } }) };
}
const publicValues = { "with-value": [...long].slice(0, 500).join(""), hyphenated: "붙임표 이름", without: undefined, "not-text": undefined };
const values = candidates => Object.fromEntries(candidates.map(c => [c.name, c.when_to_use]));

test("team skill search sends when_to_use and keeps its answer shape", async t => {
  const objects = publicRelease("team");
  const bucket = { get: async key => {
    if (objects[key] === undefined) return null;
    const bytes = new TextEncoder().encode(objects[key]);
    return { size: bytes.length, httpEtag: '"e"', etag: "e", text: async () => objects[key], json: async () => JSON.parse(objects[key]), arrayBuffer: async () => bytes.buffer };
  } };
  let sent;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    sent = JSON.parse(JSON.parse(init.body).messages.at(-1).content).candidates;
    return fixtureSearchResponse(new Request(url, init));
  });
  const found = await skillRead(bucket, "search_skills", { current_task: "quartz", next_action: "deploy", mode: "discovery" }, "https://fixture.example", "1", fixtureSearchEnv);
  assert.deepEqual(values(sent), publicValues);
  assert.equal(found.totalMatches, 4);
  assert.deepEqual(Object.keys(found.skills[0]).sort(),
    ["created_at", "created_by", "description", "digest", "invocation", "name", "updated_at", "updated_by", "uri"]);
});

test("hosted MCP search sends when_to_use of assigned private and public skills and keeps its answer shape", async t => {
  const requests = [];
  const f = await createPrivateMcpNativeFixture(t, { publicCatalog: true, outboundService: async request => {
    requests.push(JSON.parse((await request.clone().json()).messages.at(-1).content).candidates);
    return fixtureSearchResponse(request);
  } });
  const bucket = await f.runtime.getR2Bucket("PUBLIC_SKILLS_BUCKET", "private-mcp-native-activity");
  for (const [key, value] of Object.entries(publicRelease("public"))) await bucket.put(key, value);
  const stored = "비공개 ".repeat(200).trim();
  const packet = await createPrivateSkillPackage([{ path: "SKILL.md", mediaType: "text/markdown",
    bytes: new TextEncoder().encode(`---\nname: private-one\ndescription: Deploy quartz\nwhen_to_use: ${stored}\n---\nBody\n`) }]);
  assert.equal((await f.publish(packet)).status, 200);
  assert.equal((await f.api("/search-provider", "POST", fixtureSearchEnv)).status, 200);
  const agent = await f.pat();
  const search = async () => {
    const response = await f.mcp(agent.token, "tools/call", { name: "search_skills", arguments: { query: "quartz", limit: 50 } });
    assert.equal(response.status, 200);
    return response.body.result.structuredContent;
  };

  await search();
  assert.deepEqual(values(requests.at(-1)), publicValues, "an unassigned skill is not offered");
  await f.assign(agent.connection.connectionId, packet.manifestDigest);
  const found = await search();
  assert.deepEqual(values(requests.at(-1)), { ...publicValues, "private-one": [...stored].slice(0, 500).join("") });
  assert.equal(found.total, 5);
  for (const item of found.candidates) {
    assert.deepEqual(Object.keys(item).sort(), ["description", "digest", "invocation", "name", "rank", "reason", "score", "uri"]);
  }
  // The dashboard's own search reads the same stored entry, whose value is not cut.
  const dashboard = await f.api("/search", "POST", { query: "quartz", mode: "discovery", limit: 5 });
  assert.equal(dashboard.status, 200);
  assert.deepEqual(values(requests.at(-1)), { "private-one": [...stored].slice(0, 500).join("") });
  assert.ok(!JSON.stringify(dashboard.body).includes("비공개"));
  assert.equal((await f.api("/mcp/catalog", "GET")).body.skills[0].versions[0].entry.whenToUse, stored);
});
