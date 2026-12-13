// SPDX-License-Identifier: AGPL-3.0-only
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

// Exercise the actual Worker and Agent request handlers with controlled SDK timing.
const agents = `data:text/javascript,${encodeURIComponent(`
  export class Agent {}
  export const getAgentByName = (namespace, name) => namespace.get(name);
`)}`;
const hooks = registerHooks({
  resolve: (specifier, context, next) => specifier === "agents"
    ? { url: agents, shortCircuit: true }
    : next(specifier, context),
});
let worker, SkillarAgent;
try {
  ({ default: worker, SkillarAgent } = await import("../src/index.ts"));
} finally {
  hooks.deregister();
}

const origin = "https://example.workers.dev";
async function browser(initialState, waitForConnections, overrides = {}) {
  let state = initialState;
  const agent = new SkillarAgent();
  agent.getMcpServers = () => ({ servers: state ? { skillar: { state } } : {} });
  agent.mcp = {
    waitForConnections,
    callTool: async ({ serverId, name, arguments: args }) => {
      assert.equal(state, "ready");
      assert.equal(serverId, "skillar");
      assert.equal(name, "search_skills");
      assert.deepEqual(args, { current_task: "Review a pull request", next_action: "Inspect the diff" });
      return { content: [{ type: "text", text: "test skill" }] };
    },
    ...overrides,
  };
  let session;
  const env = { SKILLAR_AGENT: { get(name) {
    assert.equal(name, session);
    return { fetch: (request) => agent.onRequest(request) };
  } } };
  const initial = await worker.fetch(new Request(origin), env);
  const cookie = initial.headers.get("set-cookie").split(";", 1)[0];
  session = cookie.split("=")[1];
  return {
    setState: (next) => { state = next; },
    get: (path) => worker.fetch(new Request(`${origin}${path}`, { headers: { cookie } }), env),
    search: () => {
      const body = "current_task=Review+a+pull+request&next_action=Inspect+the+diff";
      return worker.fetch(new Request(`${origin}/search`, {
        method: "POST", body, headers: {
          origin, cookie, "content-type": "application/x-www-form-urlencoded", "content-length": String(body.length),
        },
      }), env);
    },
  };
}

for (const [path, label, initialState] of [
  ["/?connection=complete", "return from OAuth", "discovering"],
  ["/", "first visit during restore", "connecting"],
]) {
  test(`${label} renders search on the original response`, async () => {
    const waiting = Promise.withResolvers();
    const discovery = Promise.withResolvers();
    const session = await browser(initialState, async ({ timeout }) => {
      assert.ok(Number.isFinite(timeout) && timeout > 0);
      waiting.resolve();
      await discovery.promise;
    });
    const response = session.get(path);
    assert.equal(await Promise.race([response, waiting.promise.then(() => "waiting")]), "waiting");
    session.setState("ready");
    discovery.resolve();
    assert.match(await (await response).text(), /action="\/search"/);
    const result = await session.search();
    assert.equal(result.status, 200);
    assert.deepEqual((await result.json()).content, [{ type: "text", text: "test skill" }]);
  });
}

test("failed discovery offers reconnection without exposing search", async () => {
  const session = await browser("discovering", async () => session.setState("failed"));
  const html = await (await session.get("/?connection=complete")).text();
  assert.match(html, /action="\/connect"/);
  assert.doesNotMatch(html, /action="\/search"/);
  assert.equal((await session.search()).status, 409);
});

test("readiness timeout offers a status check without exposing search", async () => {
  const session = await browser("connecting", async () => {});
  const html = await (await session.get("/")).text();
  assert.match(html, /Check connection status again/);
  assert.doesNotMatch(html, /action="\/search"/);
});

for (const [state, action] of [[undefined, "connect"], ["ready", "search"]]) {
  test(`settled ${action} page does not wait`, async () => {
    const session = await browser(state, () => assert.fail("unexpected wait"));
    assert.ok((await (await session.get("/")).text()).includes(`action="/${action}"`));
  });
}

test("a single automatic recommendation reads exactly its pinned skill once", async () => {
  const calls = [];
  const uri = "skill://private/id/digest/SKILL.md";
  const session = await browser("ready", () => assert.fail("unexpected wait"), {
    callTool: async request => {
      calls.push(request);
      return { structuredContent: { trace_id: "trace", recommendation: {
        kind: "skill", uri, invocation: "automatic", reason: "Matches the code review task.",
      } } };
    },
    readResource: async request => {
      calls.push(request);
      return { contents: [{ uri, text: "Review guidance" }] };
    },
  });
  const response = await session.search();
  assert.equal(response.status, 200);
  assert.equal((await response.json()).skill.contents[0].text, "Review guidance");
  assert.deepEqual(calls, [
    { serverId: "skillar", name: "search_skills", arguments: { current_task: "Review a pull request", next_action: "Inspect the diff" } },
    { serverId: "skillar", uri, _meta: { "app.skillar/traceId": "trace" } },
  ]);
});

for (const failure of [null, "load", "second read", "condition"]) {
  test(`pack preview: ${failure ?? "one pinned load and ordered reads"}`, async () => {
    const digest = "a".repeat(64);
    const packs = [{ uri: "pack://private/review", digest }];
    const members = ["scope", "investigate", "verify"].map((phase, index) => ({
      uri: `skill://private/member-${index}/${digest}/SKILL.md`, phase, required: true, invocation: "automatic",
      requirements: [{ selection: index === 1 && failure === "condition" ? "when_applicable" : "required", when: "Review", phase }],
    }));
    const calls = [];
    const reads = [];
    const session = await browser("ready", () => assert.fail("unexpected wait"), {
      callTool: async request => {
        calls.push(request);
        if (request.name === "search_skills") return { structuredContent: { recommendation: {
          kind: "pack", packs, reason: "The review needs scoping, investigation and verification.",
        } } };
        if (failure === "load") return { isError: true };
        return { structuredContent: { packs, members } };
      },
      readResource: async ({ uri }) => {
        reads.push(uri);
        if (failure === "second read" && reads.length === 2) throw new Error("unavailable");
        return { contents: [{ uri, text: "Staged guidance" }] };
      },
    });
    const response = await session.search();
    const body = await response.json();
    assert.deepEqual(calls.map(call => call.name), ["search_skills", "load_pack"]);
    assert.deepEqual(calls[1].arguments, { packs });
    if (failure) {
      assert.equal(response.status, 502);
      assert.equal(body.applied, 0);
      assert.equal(body.members, undefined);
      assert.match(body.error, /Check access, connection, pinned versions and member conditions/);
    } else {
      assert.equal(response.status, 200);
      assert.deepEqual(body.members.map(({ uri, phase, requirements }) => ({ uri, phase, requirements })),
        members.map(({ uri, phase, requirements }) => ({ uri, phase, requirements })));
    }
    assert.deepEqual(reads, members.slice(0, failure === "second read" ? 2 : failure ? 0 : members.length).map(member => member.uri));
  });
}
