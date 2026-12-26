import assert from "node:assert/strict";
import { once } from "node:events";
import { chmodSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import test from "node:test";
import { modernClient, wire, withDaemon } from "./helpers/mcp.mjs";
import { makeTempDir, removeDir } from "./_helpers.mjs";
import { fixtureSearchEnv } from "../../scripts/test-search-provider.mjs";

const marks = { key: "MARK-KEY", body: "MARK-BODY", task: "MARK-TASK", next: "MARK-NEXT", url: "mark-url" };
const env = {
  SKILLAR_SEARCH_BASE_URL: `https://${marks.url}.example.com/v1`,
  SKILLAR_SEARCH_API_KEY: marks.key,
  SKILLAR_SEARCH_MODEL: fixtureSearchEnv.SKILLAR_SEARCH_MODEL,
};
const args = { current_task: marks.task, next_action: marks.next };

/** Runs one search against a fake provider; settings come from `vars`, or from SKILLAR_HOME when vars is empty. */
async function search(provider, { vars = env, home, send } = {}) {
  const names = [...Object.keys(env), "SKILLAR_HOME"];
  const saved = names.map(name => [name, process.env[name]]);
  const previousFetch = globalThis.fetch;
  for (const name of names) delete process.env[name];
  const sandbox = home ?? makeTempDir("skillar-search-errors-");
  Object.assign(process.env, vars, { SKILLAR_HOME: sandbox });
  globalThis.fetch = (url, options) => String(url).startsWith("http://127.0.0.1") ? previousFetch(url, options) : provider(url, options);
  try {
    let out;
    await withDaemon(async daemon => {
      const result = send ? await send(daemon) : await modernClient(daemon.port).callTool({ name: "search_skills", arguments: args });
      out = { result, rows: daemon.rows() };
    });
    return out;
  } finally {
    globalThis.fetch = previousFetch;
    for (const [name, value] of saved) if (value === undefined) delete process.env[name]; else process.env[name] = value;
    if (!home) removeDir(sandbox);
  }
}

function check({ result, rows }, code, ...expected) {
  assert.equal(result.isError, true);
  const { error } = JSON.parse(result.content[0].text);
  assert.equal(error.code, code);
  for (const pattern of expected) assert.match(error.message, pattern);
  const wireText = JSON.stringify(result);
  for (const mark of Object.values(marks)) assert.ok(!wireText.includes(mark), `${mark} leaked`);
  const finished = rows.filter(row => row.kind === "skill_request" && row.data.status !== "in_progress");
  assert.deepEqual(finished.map(row => [row.data.status, row.data.errorCode]), [["failed", code]]);
  return error;
}

const respond = (body, status = 200) => async () => new Response(body, { status });
const settings = [/skillar search-provider set/, /SKILLAR_SEARCH_\*/, /environment variables take precedence/];
const unavailable = "search_provider_unavailable";

test("local search explains provider HTTP errors", async () => {
  for (const [status, expected] of [
    [401, [/API key/, ...settings]], [403, [/API key/, ...settings]],
    [429, [/Try again later/, /rate limit/]],
    [400, [/base URL and model name/, ...settings]], [404, [/base URL and model name/, ...settings]],
    [500, [/provider's status and try again/]], [503, [/provider's status and try again/]],
    [402, [/account/, ...settings]], [302, [/base URL/, ...settings]],
  ]) {
    check(await search(respond(marks.body, status)), unavailable, new RegExp(`HTTP ${status}\\b`), ...expected);
  }
});

test("local search explains connection failures, timeouts, unusable answers and a disallowed base URL", async () => {
  const refused = async () => { throw new TypeError(`fetch failed ${marks.url} ${marks.key}`); };
  check(await search(refused), unavailable, /base URL/, /network/, ...settings);
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const closed = { ...env, SKILLAR_SEARCH_BASE_URL: `http://127.0.0.1:${server.address().port}/${marks.url}` };
  await new Promise(resolve => server.close(resolve));
  check(await search(respond("unused"), { vars: closed }), unavailable, /base URL/, /network/, ...settings);

  const timeout = AbortSignal.timeout;
  AbortSignal.timeout = ms => timeout.call(AbortSignal, ms === 20_000 ? 20 : ms);
  const hang = (_url, { signal }) => new Promise((_resolve, reject) => {
    const keepAlive = setTimeout(() => {}, 5000);
    signal.addEventListener("abort", () => { clearTimeout(keepAlive); reject(signal.reason); }, { once: true });
  });
  try { check(await search(hang), "search_provider_timeout", /Try again/, /model and base URL/, ...settings); }
  finally { AbortSignal.timeout = timeout; }

  for (const body of [JSON.stringify({ choices: [{ message: { content: `${marks.body} only prose` } }] }), marks.body]) {
    check(await search(respond(body)), unavailable, /format/, /model/, ...settings);
  }

  const insecure = { ...env, SKILLAR_SEARCH_BASE_URL: `http://${marks.url}.example.com/v1` };
  check(await search(respond("unused"), { vars: insecure }), unavailable, /base URL is not allowed/, ...settings);
});

test("local search names an unreadable provider settings file", { skip: process.getuid?.() === 0 }, async () => {
  const home = makeTempDir("skillar-search-unreadable-");
  const file = join(home, "search-provider.json");
  writeFileSync(file, JSON.stringify(env));
  chmodSync(file, 0o000);
  try {
    check(await search(respond("unused"), { vars: {}, home }), "search_provider_unreadable", /search-provider\.json/, /permissions/);
  } finally { chmodSync(file, 0o600); removeDir(home); }
});

test("modern and legacy MCP requests receive the same provider error", async () => {
  const denied = respond(marks.body, 401);
  const modern = check(await search(denied), unavailable, /HTTP 401/);
  const legacy = await search(denied, { send: async daemon => (await wire(daemon.port,
    { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "search_skills", arguments: args } },
    { "mcp-protocol-version": "2025-06-18" })).body.result });
  assert.deepEqual(check(legacy, unavailable), modern);
});
