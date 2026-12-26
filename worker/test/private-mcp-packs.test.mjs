import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { createPrivateSkillPackage } from "../../shared/dist/private-skill-package.js";
import { browser, origin } from "./helpers/private-mcp-auth.mjs";
import { createPrivateMcpNativeFixture } from "./helpers/private-mcp-native.mjs";

import { fixtureSearchEnv } from "../../scripts/test-search-provider.mjs";

async function fixture(t, options) {
  const f = await createPrivateMcpNativeFixture(t, options), members = [];
  const specs = [["scope", "scope", "required"], ["investigate", "investigate", "required"], ["verify", "verify", "required"]];
  if (options?.includeConditional) specs.splice(2, 0,
    ["optional-browser", "investigate", "when_applicable"], ["optional-handoff", "investigate", "when_requested"]);
  for (const [name, phase, selection] of specs) {
    const id = randomUUID(), packet = await createPrivateSkillPackage([{
      path: "SKILL.md", mediaType: "text/markdown",
      bytes: new TextEncoder().encode(`---\nname: ${name}\ndescription: Synthetic pack ${name}\n---\nSynthetic body.\n`),
    }]);
    const published = await f.publish(packet, null, browser(), id);
    assert.equal(published.status, 200);
    const pinned = await f.api(`/${id}/pins`, "POST", {
      base: published.body.skill.head, targetDigest: packet.manifestDigest, pinned: true,
    });
    assert.equal(pinned.status, 200);
    members.push({
      uri: `skillar://private/${id}/${packet.manifestDigest}/SKILL.md`,
      phase, selection, when: `Synthetic ${name} condition`,
    });
  }
  const definition = {
    schema_version: 1, kind: "skill-pack", name: "native-pack", display_name: "Native pack",
    description: "Synthetic parity pack", scope: "Synthetic review", members,
  };
  const cookie = (await f.forward("session", origin)).body.cookie;
  const create = () => f.forward("web", `${origin}/api/packs/create`, {
    headers: { cookie, origin, "content-type": "application/json" },
    body: { request_id: randomUUID(), acknowledge_private_upload: true, definition },
  });
  return { ...f, definition, create };
}

test("a private-only Google account can publish its first pack without activity upload consent", async t => {
  // Given explicitly published and pinned private skills, but no activity upload consent.
  const f = await fixture(t);
  assert.equal((await f.primaryD1.prepare("SELECT count(*) n FROM device_consents WHERE account_id='account-a'").first()).n, 0);
  // When the real Google-session Pages boundary creates the first private pack.
  const response = await f.create();
  // Then it publishes without requiring unrelated raw activity consent.
  assert.equal(response.status, 200, JSON.stringify(response.body));
  assert.equal(response.body.status, "published");
  assert.equal(response.body.content_durable, true);
  assert.equal(response.body.searchable, true);
});

test("existing read-only MCP connections search and compose pinned private packs", async t => {
  // Given a published private pack and an ordinary read-only MCP connection.
  const f = await fixture(t), created = await f.create();
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const issued = await f.pat();
  for (const member of f.definition.members) {
    const [, , , id, digest] = member.uri.split("/");
    await f.assign(issued.connection.connectionId, digest, id);
  }
  // When the actual resource Worker searches and composes its pinned pack.
  const search = await f.mcp(issued.token, "tools/call", {
    name: "search_packs", arguments: { mode: "explicit", query: "", limit: 5 },
  });
  assert.equal(search.status, 200);
  assert.equal(search.body.error, undefined, JSON.stringify(search.body));
  const found = search.body.result.structuredContent.packs[0];
  const loaded = await f.mcp(issued.token, "tools/call", {
    name: "load_pack", arguments: { packs: [{ uri: found.uri, digest: found.digest }] },
  });
  // Then host-readable member URIs retain every condition and no execution authority.
  assert.equal(loaded.status, 200);
  assert.equal(loaded.body.error, undefined, JSON.stringify(loaded.body));
  const result = loaded.body.result.structuredContent;
  assert.equal(result.members.length, 3);
  assert.ok(result.members.every(member => member.uri.startsWith("skill://private/")));
  assert.deepEqual(result.members.map(member => member.requirements[0].when).sort(),
    f.definition.members.map(member => member.when).sort());
  assert.deepEqual(result.permissions, { grants_execution: false, grants_delegation: false, grants_publication: false });
  // A failed composition states the recovery rule in the tool error itself.
  const failed = await f.mcp(issued.token, "tools/call", {
    name: "load_pack", arguments: { packs: [{ uri: found.uri, digest: "0".repeat(found.digest.length) }] },
  });
  assert.equal(failed.body.result.isError, true, JSON.stringify(failed.body));
  assert.match(failed.body.result.content[0].text, /apply none of it.*for a pack, call load_pack first\.$/);
  assert.doesNotMatch(failed.body.result.content[0].text, /refresh before retrying/);
});

test("a private pack does not become readable through another account's MCP connection", async t => {
  // Given a pack owned by account A and a distinct authenticated account B.
  const f = await fixture(t), created = await f.create();
  assert.equal(created.status, 200, JSON.stringify(created.body));
  const foreign = await f.manage("POST", { name: "Synthetic B", expiresInDays: 1, recordActivity: false }, browser("b"));
  assert.equal(foreign.status, 201);
  const direct = await f.forward("activity", "https://activity.internal/v1/private-packs/search", {
    headers: { "content-type": "application/json", "x-skillar-principal": JSON.stringify(browser("b")) },
    body: { mode: "explicit", query: "" },
  });
  assert.equal(direct.status, 200, JSON.stringify(direct.body));
  // When B searches the private pack catalog.
  const search = await f.mcp(foreign.body.token, "tools/call", {
    name: "search_packs", arguments: { mode: "explicit", query: "" },
  });
  // Then its catalog contains none of A's packs.
  assert.equal(search.status, 200);
  assert.equal(search.body.error, undefined, JSON.stringify(search.body));
  assert.deepEqual(search.body.result.structuredContent.packs, []);
});

test("native MCP recommends only one authorized pinned pack and reads its members in phase order", async t => {
  const calls = [], logs = [];
  const f = await fixture(t, { diagnostics: true, handleStructuredLogs: log => logs.push(log.message),
    packRecommendationPreview: true, outboundService: async request => {
    const { messages } = await request.json();
    const { query, candidates } = JSON.parse(messages[1].content);
    calls.push({ query, candidates });
    const selection = candidates.find(candidate => candidate.name === "Native pack");
    const ranked = selection ? [{ id: selection.id, reason: "Scope and verify the synthetic review." }] : [];
    const content = JSON.stringify(messages[0].content.includes('"before_action"') ?
      { ranked, axes: [{ id: "review", candidates: [] }], read_plan: [] } : ranked);
    return Response.json({ choices: [{ message: { content } }] });
  } });
  const created = await f.create();
  assert.equal(created.status, 200, JSON.stringify(created.body));
  assert.equal((await f.api("/search-provider", "POST", fixtureSearchEnv)).status, 200);
  const issued = await f.pat();
  const rpc = (method, params) => f.mcp(issued.token, method, params);
  const tool = (name, args) => rpc("tools/call", { name, arguments: args });
  const args = { current_task: "Review a fixture change in the worker", next_action: "Run the Native pack for the synthetic review" };
  const denied = await tool("search_skills", args);
  assert.equal(denied.body.result.structuredContent.recommendation, undefined);
  for (const member of f.definition.members) {
    const [, , , id, digest] = member.uri.split("/");
    await f.assign(issued.connection.connectionId, digest, id);
  }
  const search = await tool("search_skills", args);
  assert.equal(search.body.error, undefined, JSON.stringify(search.body));
  const result = search.body.result.structuredContent;
  assert.deepEqual(Object.keys(result).sort(), ["recommendation", "trace_id"]);
  const pinned = [{ uri: created.body.uri, digest: created.body.digest }];
  assert.deepEqual(result.recommendation, { kind: "pack", packs: pinned, reason: "Scope and verify the synthetic review." });
  assert.equal(calls.filter(call => call.candidates.some(candidate => candidate.name === "Native pack")).length, 1);
  assert.ok(calls.at(-1).query.includes(args.current_task) && calls.at(-1).query.includes(args.next_action));
  await tool("search_skills", { mode: "explicit", query: "Native pack", limit: 5 });
  const loaded = (await tool("load_pack", { packs: result.recommendation.packs })).body.result.structuredContent;
  assert.deepEqual(loaded.packs.map(({ uri, digest }) => ({ uri, digest })), pinned);
  assert.deepEqual(loaded.members.map(member => member.phase), ["scope", "investigate", "verify"]);
  const extended = (await rpc("tools/call", { name: "search_skills", arguments: args,
    _meta: { "sh.skillar/discovery-version": 1 } })).body.result;
  assert.equal(extended.isError, undefined, JSON.stringify(extended));
  assert.deepEqual(JSON.parse(extended.content[0].text), extended.structuredContent);
  assert.deepEqual(extended.structuredContent.recommendation, result.recommendation);
  assert.deepEqual(extended.structuredContent.discovery.read_plan, loaded.members.map(member => ({
    step_id: `pack-${member.phase}`, before_action: `Apply pack ${member.phase} phase`,
    pack: pinned[0], phase: member.phase, required: [{ uri: member.uri, digest: member.digest }],
    pack_rules: [{ uri: member.uri, digest: member.digest, selection: member.requirements[0].selection, when: member.requirements[0].when }],
  })));
  for (const [i, member] of loaded.members.entries()) {
    assert.equal(member.requirements[0].when, f.definition.members[i].when);
    const read = await rpc("resources/read", { uri: member.uri });
    assert.match(read.body.result.contents[0].text, /Synthetic body/);
  }
  const plans = logs.filter(message => message.includes("event: 'mcp_search_discovery_plan'"));
  assert.equal(plans.length, 1, "only the discovery request emits a plan");
  assert.deepEqual([...plans[0].matchAll(/^  (\w+):/gm)].map(match => match[1]).sort(),
    ["axes", "discoveryV1", "event", "readPlan", "requestId", "traceId"]);
  assert.ok(plans[0].includes(`traceId: '${extended.structuredContent.trace_id}'`));
  assert.ok(plans[0].includes("axes: '[[]]'"), "axis names are not logged");
  const planned = extended.structuredContent.discovery.read_plan.flatMap(step => step.required.map(ref => ref.digest));
  assert.ok(plans[0].replace(/'\s*\+\s*'/g, "").includes(JSON.stringify(planned)));
  const timings = logs.filter(message => message.includes("event: 'mcp_search_activity_timing'"));
  const providers = logs.filter(message => message.includes("event: 'mcp_search_provider_success'"));
  assert.equal(timings.length, 3, "only contextual searches emit timings");
  assert.equal(providers.length, 3);
  const id = message => /requestId: '([a-f0-9-]{36})'/.exec(message)?.[1];
  assert.equal(new Set(timings.map(id)).size, 3);
  assert.deepEqual(timings.map(id).sort(), providers.map(id).sort());
  for (const [response, version] of [[denied.body.result, false], [search.body.result, false], [extended, true]]) {
    const trace = response.structuredContent.trace_id;
    const matchedTimings = timings.filter(message => message.includes(`traceId: '${trace}'`));
    assert.equal(matchedTimings.length, 1);
    assert.match(matchedTimings[0], new RegExp(`discoveryV1: ${version}`));
    const provider = providers.find(message => id(message) === id(matchedTimings[0]));
    assert.match(provider, new RegExp(`discoveryV1: ${version}`));
  }
  const milestones = ["activityReceivedAtMs", "doDispatchedAtMs", "doFetchAtMs", "doEnteredAtMs",
    "authorityCheckedAtMs", "providerSettingsReadAtMs", "assignmentsReadAtMs", "privateCandidatesReadAtMs",
    "publicCandidatesReadAtMs", "packCandidatesReadAtMs", "candidatesReadyAtMs", "selectionReadyAtMs", "referencesCheckedAtMs", "responseAssembledAtMs",
    "finalAuthorityCheckedAtMs", "doFinishedAtMs"];
  for (const message of timings) {
    assert.ok(id(message));
    assert.deepEqual([...message.matchAll(/^  (\w+):/gm)].map(match => match[1]).sort(),
      ["event", "requestId", "discoveryV1", "traceId", ...milestones].sort(), "only allowlisted metadata is logged");
    for (const milestone of milestones) assert.match(message, new RegExp(`${milestone}: \\d{13}`));
  }
});

test("native MCP preserves earlier task deadlines without promoting conditional pack members", async t => {
  const before = "Analyze the project";
  const logs = [];
  const f = await fixture(t, { includeConditional: true, diagnostics: true, handleStructuredLogs: log => logs.push(log.message), packRecommendationPreview: true, outboundService: async request => {
    const { messages } = await request.json();
    const { candidates } = JSON.parse(messages[1].content);
    const pack = candidates.find(candidate => candidate.name === "Native pack");
    const required = ["verify", "optional-browser", "optional-handoff"].map(name =>
      candidates.find(candidate => candidate.name === name).id);
    const content = JSON.stringify({ ranked: [{ id: pack.id, reason: "Review the project." }],
      axes: [{ id: "project", candidates: required }], read_plan: [{ before_action: before, required }] });
    return Response.json({ choices: [{ message: { content } }] });
  } });
  const created = await f.create();
  assert.equal(created.status, 200, JSON.stringify(created.body));
  assert.equal((await f.api("/search-provider", "POST", fixtureSearchEnv)).status, 200);
  const issued = await f.pat();
  for (const member of f.definition.members) {
    const [, , , id, digest] = member.uri.split("/");
    await f.assign(issued.connection.connectionId, digest, id);
  }
  const tool = (name, args, _meta) => f.mcp(issued.token, "tools/call", { name, arguments: args, _meta });
  const extended = (await tool("search_skills", { current_task: "Analyze the project and review it",
    next_action: "Run the Native pack for the synthetic review" }, { "sh.skillar/discovery-version": 1 })).body.result;
  assert.equal(extended.isError, undefined, JSON.stringify(extended));
  assert.deepEqual(JSON.parse(extended.content[0].text), extended.structuredContent);
  const { discovery, recommendation } = extended.structuredContent;
  assert.equal(recommendation.kind, "pack");
  const [pack] = recommendation.packs;
  const loaded = (await tool("load_pack", { packs: [pack] })).body.result.structuredContent;
  const [scope, investigate, browser, handoff, verify] = loaded.members;
  const ref = ({ uri, digest }) => ({ uri, digest });
  const rule = (member, deadline) => {
    const [{ selection, when }] = member.requirements;
    return { ...ref(member), selection, when, ...(deadline ? { before_task_action: deadline } : {}) };
  };
  assert.deepEqual(discovery.axes, [{ id: "project", required: [verify, browser, handoff].map(ref) }]);
  assert.deepEqual(discovery.read_plan, [
    { step_id: "pack-scope", before_action: "Apply pack scope phase", pack, phase: "scope",
      required: [ref(scope)], pack_rules: [rule(scope)] },
    { step_id: "pack-investigate", before_action: "Apply pack investigate phase", pack, phase: "investigate",
      required: [ref(investigate)], pack_rules: [rule(investigate), rule(browser, before), rule(handoff, before)] },
    { step_id: "pack-verify", before_action: "Apply pack verify phase", pack, phase: "verify",
      required: [], pack_rules: [rule(verify, before)] },
    { step_id: "step-1", before_action: before, required: [ref(verify)] },
  ]);
  const [plan] = logs.filter(message => message.includes("event: 'mcp_search_discovery_plan'"));
  const logged = plan.replace(/'\s*\+\s*'/g, "");
  assert.ok(logged.includes(JSON.stringify([[verify, browser, handoff].map(member => member.digest)])));
  assert.ok(logged.includes(JSON.stringify(discovery.read_plan.flatMap(step => step.required.map(item => item.digest)))));
  assert.equal(logged.includes("project"), false, "axis names and input are not logged");
});

for (const change of ["assignment revoked", "pack updated"]) {
  test(`contextual pack recommendation is withheld when ${change} during provider ranking`, async t => {
    let mutate, offered = false, changed = false;
    const f = await fixture(t, { packRecommendationPreview: true, outboundService: async request => {
      const { messages } = await request.json();
      const { candidates } = JSON.parse(messages[1].content);
      const selected = candidates.find(candidate => candidate.name === "Native pack");
      offered = selected !== undefined;
      if (offered) {
        await mutate();
        changed = true;
      }
      const content = JSON.stringify(selected ? [{ id: selected.id, reason: "Synthetic match." }] : []);
      return Response.json({ choices: [{ message: { content } }] });
    } });
    const created = await f.create();
    assert.equal(created.status, 200);
    assert.equal((await f.api("/search-provider", "POST", fixtureSearchEnv)).status, 200);
    const issued = await f.pat();
    const connectionId = issued.connection.connectionId;
    for (const member of f.definition.members) {
      const [, , , id, digest] = member.uri.split("/");
      await f.assign(connectionId, digest, id);
    }
    const [, , , skillId] = f.definition.members[0].uri.split("/");
    let currentDigest;
    mutate = async () => {
      if (change === "assignment revoked") {
        const response = await f.manage("DELETE", { skillId, connectionId }, browser(), "/api/mcp/skill-shelf/assignments");
        assert.equal(response.status, 200, JSON.stringify(response.body));
      } else {
        const response = await f.forward("activity", "https://activity.internal/v1/private-packs/update", {
          headers: { "content-type": "application/json", "x-skillar-principal": JSON.stringify(browser()) },
          body: { request_id: randomUUID(), acknowledge_private_upload: true, uri: created.body.uri,
            expected_digest: created.body.digest, definition: { ...f.definition, description: "Updated synthetic pack" } },
        });
        assert.equal(response.status, 200, JSON.stringify(response.body));
        currentDigest = response.body.digest;
      }
    };
    const tool = (name, args) => f.mcp(issued.token, "tools/call", { name, arguments: args });
    const search = await tool("search_skills", {
      current_task: "Review a fixture change", next_action: "Run the Native pack for synthetic review",
    });
    assert.equal(offered, true, "the original pack was offered before the mutation");
    assert.equal(changed, true, "the mutation completed before provider ranking returned");
    const failure = search.body.result;
    assert.equal(failure?.isError, true, JSON.stringify(search.body));
    assert.match(failure.content[0].text, /Private catalog unavailable/);
    assert.equal(failure.structuredContent, undefined, "the provider selection must not escape on conflict");

    const direct = await tool("search_packs", { mode: "explicit", query: "" });
    assert.equal(direct.body.error, undefined, JSON.stringify(direct.body));
    const found = direct.body.result.structuredContent.packs;
    if (change === "assignment revoked") assert.deepEqual(found, []);
    else {
      assert.notEqual(currentDigest, created.body.digest);
      assert.deepEqual(found.map(({ uri, digest }) => ({ uri, digest })), [{ uri: created.body.uri, digest: currentDigest }]);
    }
  });
}
