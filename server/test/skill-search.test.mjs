import { useTestSearchProvider } from "../../scripts/test-search-provider.mjs";
import { before as beforeProvider, after as afterProvider } from "node:test";
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createCodexBridge } from "../dist/codex.js";
import { searchSkills } from "../../shared/dist/search/skill-search.js";

useTestSearchProvider(beforeProvider, afterProvider);

const make = (source, name, keywords = [], manual = false) => {
  const uri = `skill://skillar/${source}/${name}/SKILL.md`;
  return { uri, frontmatter: { name, description: "Inspect a proposed evaluation", keywords,
    ...(manual ? { "disable-model-invocation": true } : {}) },
    resources: [{ uri, size: 0, digest: `sha256:${createHash("sha256").update("").digest("hex")}` }] };
};

test("provider selection preserves exact identities and respects invocation policy", async t => {
  const entries = [make("a", "inspector"), make("z", "inspect", ["평가 설계"]),
    make("b", "inspect", ["평가 설계"]), make("c", "inspect-manual", ["평가 설계"], true)];
  let requests = 0;
  const server = createCodexBridge({
    request: async ({ method }) => { requests++; assert.equal(method, "skills/list"); return { skills: entries }; },
    readResource: async () => assert.fail("metadata discovery must not read bodies"),
  }, "fixture", undefined, true);
  const client = new Client({ name: "discovery-test", version: "1" });
  const [front, back] = InMemoryTransport.createLinkedPair();
  await server.connect(back); await client.connect(front);
  t.after(async () => { await client.close(); await server.close(); });
  const search = async args => {
    const response = await client.callTool({ name: "search_skills", arguments: args });
    assert.ok(!response.isError, JSON.stringify(response));
    return JSON.parse(response.content[0].text);
  };
  const legacy = await search({ query: "inspect" });
  assert.deepEqual(legacy.skills.map(item => item.uri), entries.map(item => item.uri).sort());
  assert.deepEqual(Object.keys(legacy.skills[0]).sort(), ["description", "name", "uri"]);
  const ranked = await search({ query: "inspect", mode: "explicit" });
  assert.deepEqual(ranked.skills.slice(0, 2).map(item => item.uri), [entries[2].uri, entries[1].uri], "same-named sources stay distinct and preserve provider order");
  const manual = ranked.skills.find(item => item.uri === entries[3].uri);
  assert.equal(manual.invocation, "explicit");
  const discovery = await search({ query: "평가 설계", mode: "discovery" });
  assert.equal(discovery.totalMatches, 3);
  assert.equal(discovery.skills.find(item => item.uri === entries[3].uri).invocation, "explicit");
  const automatic = await search({ query: "평가  설계".normalize("NFD"), mode: "automatic", limit: 1 });
  assert.equal(automatic.totalMatches, 2);
  assert.equal(automatic.skills[0].invocation, "automatic");
  assert.equal(automatic.skills[0].digest, entries[2].resources[0].digest);
  const next = await search({ query: "평가  설계".normalize("NFD"), mode: "automatic", limit: 1, offset: automatic.nextOffset });
  assert.equal(next.skills[0].uri, entries[1].uri);
  assert.equal(next.nextOffset, undefined);
  assert.equal((await search({ query: "unknown subject", mode: "automatic" })).totalMatches, 0);
  assert.equal((await search({ query: "spec", mode: "automatic" })).totalMatches, 0, "the provider returned no IDs in automatic mode");
  assert.equal((await search({ query: "spec" })).totalMatches, 4, "legacy mode also follows the provider selection");
  const before = requests;
  for (const args of [{ mode: "automatic" }, { mode: "automatic", query: "  " }, { mode: "discovery" }, { mode: "discovery", query: "  " }, { mode: "typo" }]) {
    assert.equal((await client.callTool({ name: "search_skills", arguments: args })).isError, true);
  }
  assert.equal(requests, before, "invalid discovery does not enumerate the upstream catalog");
});

test("self-hosted search sends when_to_use to the provider and keeps its answer shape", async t => {
  const value = "결제 코드 ".repeat(120).trim();
  const entries = [make("a", "with-value"), make("a", "without"), make("a", "blank")];
  entries[0].frontmatter.when_to_use = value;
  entries[2].frontmatter.when_to_use = "";
  const server = createCodexBridge({ request: async () => ({ skills: entries }) }, "fixture", undefined, true);
  const client = new Client({ name: "when-to-use-test", version: "1" });
  const [front, back] = InMemoryTransport.createLinkedPair();
  await server.connect(back); await client.connect(front);
  const previousFetch = globalThis.fetch;
  t.after(async () => { globalThis.fetch = previousFetch; await client.close(); await server.close(); });
  let offered;
  globalThis.fetch = (url, options) => {
    offered = JSON.parse(JSON.parse(options.body).messages.at(-1).content).candidates;
    return previousFetch(url, options);
  };
  const response = await client.callTool({ name: "search_skills", arguments: { query: "anything", mode: "discovery" } });
  assert.ok(!response.isError, JSON.stringify(response));
  const description = "Inspect a proposed evaluation";
  assert.deepEqual(offered, [
    { id: 0, name: "with-value", description, automatic: true, when_to_use: [...value].slice(0, 500).join("") },
    { id: 1, name: "without", description, automatic: true }, { id: 2, name: "blank", description, automatic: true },
  ]);
  const { skills } = JSON.parse(response.content[0].text);
  assert.equal(skills.length, 3);
  for (const skill of skills) assert.deepEqual(Object.keys(skill).sort(), ["description", "digest", "invocation", "name", "uri"]);
});

test("a server ignoring an explicitly selected commit cannot silently supply current content", async t => {
  const entry = make("team", "inspect");
  const server = createCodexBridge({
    request: async ({ method }) => ({ ...(method === "skills/list" ? { skills: [entry] } : { skill: entry }), _meta: { commit: "b".repeat(40), release: "2" } }),
    readResource: async () => assert.fail("mismatched content must fail before any body read"),
  }, "fixture", undefined, true);
  const client = new Client({ name: "commit-test", version: "1" });
  const [front, back] = InMemoryTransport.createLinkedPair();
  await server.connect(back); await client.connect(front);
  t.after(async () => { await client.close(); await server.close(); });
  for (const [name, args] of [["search_skills", { query: "inspect" }], ["load_skill", { uri: entry.uri }]]) {
    const response = await client.callTool({ name, arguments: { ...args, commit: "a".repeat(40) } });
    assert.equal(response.isError, true);
    assert.match(response.content[0].text, /commit is unavailable/);
  }
  const unknown = await client.callTool({ name: "read_skill_file", arguments: { skill_uri: entry.uri, uri: entry.uri, load_id: "0".repeat(64) } });
  assert.equal(unknown.isError, true);
});

test("compact excerpts retain Unicode and full descriptions remain searchable", async t => {
  const entries = Array.from({ length: 7 }, (_, i) => {
    const entry = make("team", `flow-${i}`);
    entry.frontmatter.description = "앞부분 😀 ".repeat(60) + "needle " + "뒷부분 🧪 ".repeat(60);
    return entry;
  });
  const server = createCodexBridge({ request: async () => ({ skills: entries }) }, "fixture", undefined, true);
  const client = new Client({ name: "compact-test", version: "1" });
  const [front, back] = InMemoryTransport.createLinkedPair();
  await server.connect(back); await client.connect(front);
  t.after(async () => { await client.close(); await server.close(); });
  for (const mode of ["legacy", "automatic", "explicit", "discovery"]) {
    const response = await client.callTool({ name: "search_skills", arguments: { query: "needle", mode } });
    assert.ok(!response.isError);
    const data = JSON.parse(response.content[0].text);
    assert.equal(data.totalMatches, 7);
    assert.equal(data.skills.length, 5);
    assert.equal(data.nextOffset, 5);
    for (const item of data.skills) {
      assert.ok(Array.from(item.description).length <= 240);
      assert.equal(item.descriptionTruncated, true);
      assert.match(item.description, /needle/);
      assert.ok(item.description.isWellFormed());
    }
    const next = JSON.parse((await client.callTool({ name: "search_skills", arguments: { query: "needle", mode, offset: data.nextOffset } })).content[0].text);
    assert.equal(next.skills.length, 2);
    assert.equal(next.nextOffset, undefined);
    assert.equal(new Set([...data.skills, ...next.skills].map(item => item.uri)).size, 7);
  }
});

test("natural requests rank subject evidence, preserve identity and abstain on incidental words", () => {
  const docs = [
    { uri: 'skill://test/state/SKILL.md', name: 'state', description: '온보딩과 인증 대기 상태를 검토한다.', keywords: ['이메일 인증', '링크 만료'], automatic: true, digest: '1' },
    { uri: 'skill://test/report/SKILL.md', name: 'report', description: '개발 진행 상황 공유문을 작성한다.', keywords: ['진행 상황', '일정 의존성'], automatic: true, digest: '2' },
    { uri: 'skill://test/manual/SKILL.md', name: 'manual', description: '실패 원인 분석 방법', keywords: ['실패 원인'], automatic: false, digest: '3' },
  ];
  assert.equal(searchSkills(docs, '이메일 인증 링크가 만료되면 다음에 무엇을 보여줄지 검토해줘', 'discovery')[0].name, 'state');
  assert.equal(searchSkills(docs, '개발 진행 상황을 팀에 공유할 때 일정 의존성도 설명해줘', 'automatic')[0].name, 'report');
  assert.equal(searchSkills(docs, '토마토 조리 방법', 'discovery').length, 0);
  assert.equal(searchSkills(docs, '치통 원인 치료 방법', 'discovery').length, 0);
  assert.equal(searchSkills(docs, 'manual', 'discovery')[0].automatic, false);
  assert.equal(searchSkills(docs, 'manual', 'automatic').length, 0);
  assert.equal(searchSkills(docs, 'man', 'discovery').length, 0);
  const old = searchSkills(docs, '일정 의존성', 'discovery').map(d => d.uri);
  assert.deepEqual(searchSkills(structuredClone(docs), '일정 의존성', 'discovery').map(d => d.uri), old);
  docs[1].keywords = ['독립 주제']; docs[1].description = '완전히 다른 내용';
  assert.equal(searchSkills(docs, '일정 의존성', 'discovery').length, 0, 'metadata updates must not reuse an old index');
  assert.equal(searchSkills(docs, '독립 주제', 'discovery')[0].name, 'report');
});
