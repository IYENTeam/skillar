// SPDX-License-Identifier: AGPL-3.0-only
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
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
async function browser(initialState, waitForConnections, overrides = {}, { target, authorizeAt } = {}) {
  let state = initialState;
  const agent = new SkillarAgent();
  const kv = new Map();
  agent.ctx = { storage: { kv: { get: kv.get.bind(kv), put: kv.set.bind(kv), delete: kv.delete.bind(kv) } } };
  const connections = [];
  agent.addMcpServer = async (_name, url, options) => {
    connections.push({ url, options });
    return { state: "authenticating", authUrl: `${authorizeAt}/oauth/authorize` };
  };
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
  const env = { SKILLAR_TARGET: target, SKILLAR_AGENT: { get(name) {
    assert.equal(name, createHash("sha256").update(session).digest("hex"));
    return { fetch: (request) => agent.onRequest(request) };
  } } };
  agent.env = env;
  const initial = await worker.fetch(new Request(origin), env);
  const cookie = initial.headers.get("set-cookie").split(";", 1)[0];
  session = cookie.split("=")[1];
  const post = (path, body = "", accept = "application/json") => worker.fetch(new Request(`${origin}${path}`, {
    method: "POST", body, headers: {
      accept, origin, cookie, "content-type": "application/x-www-form-urlencoded", "content-length": String(body.length),
    },
  }), env);
  return {
    connections,
    post,
    setState: (next) => { state = next; },
    get: (path) => worker.fetch(new Request(`${origin}${path}`, { headers: { cookie } }), env),
    read: (uri) => post("/read", new URLSearchParams({ uri }).toString()),
    search: (accept) => post("/search", "current_task=Review+a+pull+request&next_action=Inspect+the+diff", accept),
    retry: (id) => post("/retry-pack", new URLSearchParams({ id }).toString()),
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
    { serverId: "skillar", name: "search_skills", arguments: { current_task: "Review a pull request", next_action: "Inspect the diff" },
      _meta: { "sh.skillar/discovery-version": 1 } },
    { serverId: "skillar", uri, _meta: { "app.skillar/traceId": "trace" } },
  ]);
});

for (const failure of [null, "load", "second read", "condition"]) {
  test(`pack preview: ${failure ?? "one pinned load and ordered reads"}`, async () => {
    const digest = "a".repeat(64);
    const packs = [{ uri: "pack://private/review", digest }];
    const members = ["scope", "investigate", "verify"].map((phase, index) => ({
      // The hosted server names the skill; the earlier address, still valid, has no name.
      uri: `skill://private/member-${index}/${index === 0 ? digest : `sha256-${digest}/%EB%B0%B0-${phase}`}/SKILL.md`, phase, required: true, invocation: "automatic",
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

for (const path of ["/search", "/read", "/retry-pack"]) {
  test(`${path} waits for a restoring connection and runs once`, async () => {
    const digest = "a".repeat(64);
    const packs = [{ uri: "pack://private/review", digest }];
    const uri = `skill://private/member-0/${digest}/SKILL.md`;
    const members = ["scope", "investigate", "verify"].map((phase, index) => ({
      uri: `skill://private/member-${index}/${digest}/SKILL.md`, phase, required: true, invocation: "automatic",
      requirements: [{ selection: "required", when: "Review", phase }],
    }));
    const calls = [];
    let restoring = false;
    let failing = path === "/retry-pack";
    const waiting = Promise.withResolvers();
    const restored = Promise.withResolvers();
    const session = await browser("ready", async ({ timeout }) => {
      assert.equal(timeout, 60_000);
      waiting.resolve();
      await restored.promise;
    }, {
      callTool: async ({ name, arguments: args }) => {
        calls.push([name, args]);
        if (name === "search_skills") return { structuredContent: { recommendation: {
          kind: "pack", packs, reason: "Review in phases." } } };
        return failing ? { isError: true } : { structuredContent: { packs, members } };
      },
      readResource: async (request) => {
        if (restoring) calls.push(["read", request.uri]);
        return { contents: [{ uri: request.uri, text: "Guidance" }] };
      },
    });
    let id;
    if (path === "/retry-pack") {
      id = (await (await session.search()).json()).retry_id;
      failing = false;
      calls.length = 0;
    }
    restoring = true;
    session.setState("connecting");
    const response = path === "/search" ? session.search() : path === "/read" ? session.read(uri) : session.retry(id);
    assert.equal(await Promise.race([response, waiting.promise.then(() => "waiting")]), "waiting");
    assert.deepEqual(calls, []);
    session.setState("ready");
    restored.resolve();
    assert.equal((await response).status, 200);
    const reads = members.map(() => "read");
    assert.deepEqual(calls.map(([name]) => name), path === "/search" ? ["search_skills", "load_pack", ...reads]
      : path === "/read" ? ["read"] : ["load_pack", ...reads]);
    if (path === "/retry-pack") {
      assert.deepEqual(calls[0][1], { packs });
      assert.equal((await session.retry(id)).status, 409);
    }
  });
}

for (const [label, initialState, settled, waits] of [
  ["never connected or disconnected", undefined, undefined, 0],
  ["still connecting after the limit", "connecting", "connecting", 3],
  ["failed", "failed", "failed", 3],
  ["waiting for authorization", "authenticating", "authenticating", 3],
]) {
  test(`POST returns 409 without MCP calls when ${label}`, async () => {
    let waited = 0;
    const session = await browser(initialState, async () => { waited++; session.setState(settled); }, {
      callTool: () => assert.fail("unexpected MCP call"),
      readResource: () => assert.fail("unexpected MCP read"),
    });
    for (const response of [await session.search(), await session.read("skill://private/a/b/SKILL.md"), await session.retry("id")]) {
      assert.equal(response.status, 409);
      assert.deepEqual(await response.json(), { error: "Connect Skillar first." });
    }
    assert.equal(waited, waits);
  });
}

for (const [target, expected, wrong] of [
  [undefined, "https://skillar.sh", "https://dev.skillar.sh"],
  ["dev", "https://dev.skillar.sh", "https://skillar.sh"],
]) {
  test(`${target ?? "default"} MCP and OAuth use the same origin`, async () => {
    for (const authorizeAt of [expected, wrong]) {
      const session = await browser(undefined, () => assert.fail("unexpected wait"), {}, { target, authorizeAt });
      const response = await session.post("/connect");
      assert.equal(session.connections.length, 1);
      assert.equal(session.connections[0].url, `${expected}/mcp`);
      assert.equal(response.status, 303);
      assert.equal(response.headers.get("location"), authorizeAt === expected
        ? `${expected}/oauth/authorize` : `${origin}/?connection=failed`);
      assert.ok(response.headers.get("content-security-policy").endsWith(`form-action 'self' ${expected}`));
    }
  });
}

for (const failure of ["load", "second read"]) {
  test(`explicit retry after ${failure} reuses the same pinned pack once`, async () => {
    const digest = "a".repeat(64);
    const packs = [{ uri: "pack://private/review", digest }];
    const members = ["scope", "investigate", "verify"].map((phase, index) => ({
      uri: `skill://private/member-${index}/${digest}/SKILL.md`, phase, required: true, invocation: "automatic",
      requirements: [{ selection: "required", when: "Review", phase }],
    }));
    const calls = [];
    const reads = [];
    let retrying = false;
    const session = await browser("ready", () => assert.fail("unexpected wait"), {
      callTool: async ({ name, arguments: args }) => {
        calls.push([name, args]);
        if (name === "search_skills") return { structuredContent: { recommendation: {
          kind: "pack", packs, reason: "Review in phases.",
        } } };
        if (failure === "load" && !retrying) return { isError: true };
        return { structuredContent: { packs, members } };
      },
      readResource: async ({ uri }) => {
        reads.push(uri);
        if (failure === "second read" && !retrying && uri === members[1].uri) throw new Error("unavailable");
        return { contents: [{ uri, text: "Staged guidance" }] };
      },
    });
    const response = await session.search("text/html");
    assert.equal(response.status, 502);
    const html = await response.text();
    assert.match(html, /No pack members were applied/);
    assert.doesNotMatch(html, /Staged guidance/);
    assert.match(html, /action="\/retry-pack"/);
    const id = html.match(/name="id" value="([a-f0-9-]+)"/)[1];
    const otherSession = await browser("ready", () => assert.fail("unexpected wait"), {
      callTool: () => assert.fail("unexpected MCP call from another browser session"),
    });
    assert.equal((await otherSession.retry(id)).status, 409);
    assert.equal((await session.retry("unknown")).status, 409);
    assert.deepEqual(calls.map(([name]) => name), ["search_skills", "load_pack"]);
    assert.deepEqual(reads.splice(0), failure === "load" ? [] : members.slice(0, 2).map(({ uri }) => uri));

    retrying = true;
    const [retried, duplicate] = await Promise.all([session.retry(id), session.retry(id)]);
    const success = [retried, duplicate].find(result => result.status === 200);
    assert.deepEqual([retried.status, duplicate.status].sort(), [200, 409]);
    assert.deepEqual((await success.json()).members.map(({ uri }) => uri), members.map(({ uri }) => uri));
    assert.deepEqual(calls.map(([name]) => name), ["search_skills", "load_pack", "load_pack"]);
    assert.deepEqual(calls.slice(1), [["load_pack", { packs }], ["load_pack", { packs }]]);
    assert.deepEqual(reads, members.map(({ uri }) => uri));
  });
}

test("a set whose second skill fails applies nothing and retries the same references", async () => {
  const ref = (name) => ({ uri: `skill://private/${name}/v/SKILL.md`, digest: `sha256:${name}` });
  const skills = ["first", "second"].map(name => ({ ...ref(name), invocation: "automatic" }));
  const read_plan = ["first", "second"].map(name => ({ step_id: name, before_action: `Use ${name}`, required: [ref(name)] }));
  const calls = [], reads = [];
  let retrying = false;
  const session = await browser("ready", () => assert.fail("unexpected wait"), {
    callTool: async ({ name }) => {
      calls.push(name);
      return { structuredContent: { recommendation: { kind: "set", skills, reason: "Both." }, discovery: { read_plan } } };
    },
    readResource: async ({ uri }) => {
      reads.push(uri);
      if (!retrying && uri === ref("second").uri) throw new Error("unavailable");
      return { contents: [{ uri, text: "Staged guidance" }] };
    },
  });
  const failed = await session.search("text/html");
  assert.equal(failed.status, 502);
  const html = await failed.text();
  assert.match(html, /No skills in the set were applied/);
  assert.doesNotMatch(html, /Staged guidance/);
  const again = await session.retry(html.match(/name="id" value="([a-f0-9-]+)"/)[1]);
  const body = await again.json();
  assert.equal(body.applied, 0);
  assert.doesNotMatch(JSON.stringify(body), /Staged guidance/);
  retrying = true;
  reads.length = 0;
  const done = await session.retry(body.retry_id);
  assert.equal(done.status, 200);
  assert.equal((await done.json()).plan.length, 2);
  assert.deepEqual(reads, [ref("first").uri, ref("second").uri]);
  assert.deepEqual(calls, ["search_skills"]);
});

test("a skill recommendation without a read plan is read once", async () => {
  const uri = "skill://private/only/v/SKILL.md", reads = [];
  const session = await browser("ready", () => assert.fail("unexpected wait"), {
    callTool: async () => ({ structuredContent: { recommendation: { kind: "skill", uri, reason: "Fits." } } }),
    readResource: async (request) => { reads.push(request.uri); return { contents: [{ uri, text: "Guidance" }] }; },
  });
  assert.equal((await session.search()).status, 200);
  assert.deepEqual(reads, [uri]);
});
