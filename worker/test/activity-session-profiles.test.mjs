// SPDX-License-Identifier: AGPL-3.0-only
import assert from "node:assert/strict";
import test from "node:test";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { fixture, browser } from "./helpers/activity-dashboard.mjs";

const compiled = await build({
  stdin: {
    contents: `export {activityRequest} from "../site/lib/activity-routes.ts";
      export {signCookie,SESSION_COOKIE} from "../site/lib/auth.ts";
      export {activityContentRequest} from "./src/activity/content-api.ts";`,
    resolveDir: fileURLToPath(new URL("../", import.meta.url)), loader: "ts",
  },
  bundle: true, write: false, format: "esm", platform: "node", target: "es2022",
});
const { activityRequest, activityContentRequest, signCookie, SESSION_COOKIE } = await import(
  `data:text/javascript;base64,${Buffer.from(compiled.outputFiles[0].text).toString("base64")}`
);
const origin = "https://skillar.sh";

async function pages(t) {
  const f = await fixture(t);
  const sql = await readFile(new URL("../../site/migrations/0006_mcp_connections.sql", import.meta.url), "utf8");
  await f.accounts.batch(sql.replace(/^--.*$/gm, "").split(";").map(part => part.trim()).filter(Boolean)
    .map(part => f.accounts.prepare(part)));
  await f.accounts.prepare("UPDATE devices SET label='laptop', last_used_at=7").run();
  const calls = { pages: 0, service: [] };
  const counted = { prepare(sql) { calls.pages += 1; return f.accounts.prepare(sql); } };
  const service = { env: { ACTIVITY: f.db, ACCOUNTS: f.accounts, PUBLIC_ORIGIN: origin, ACTIVITY_INGEST_ENABLED: "true" }, older: false };
  const env = {
    ACCOUNTS: counted, ACTIVITY_ENABLED: "true", ACTIVITY_INGEST_ENABLED: "true", PUBLIC_ORIGIN: origin,
    GOOGLE_CLIENT_ID: "fixture", GOOGLE_CLIENT_SECRET: "fixture",
    SESSION_KEY: "session-profiles-key-at-least-32-characters",
    ACTIVITY_SERVICE: { fetch: async request => {
      const path = new URL(request.url).pathname;
      calls.service.push(path);
      // A service deployed before the path existed answers an unknown request without a principal this way.
      if (service.older && path.endsWith("/session-profiles")) return Response.json({ error: "unauthorized" }, { status: 401 });
      return activityContentRequest(request, service.env);
    } },
  };
  const cookie = `${SESSION_COOKIE}=${await signCookie({ sub: "account-a", sid: browser().sessionId }, "session", env, Math.floor(Date.now() / 1000))}`;
  const read = async (headers = { cookie }) => {
    const response = await activityRequest(new Request(`${origin}/api/dashboard/profiles?fromMs=0&toMs=1000&mcp=1`, { headers }), env);
    return { status: response.status, body: await response.json() };
  };
  return { f, calls, service, read };
}

test("the profiles read is one service call that answers what the ordinary path answers", async t => {
  const { calls, service, read } = await pages(t);
  const one = await read();
  assert.equal(one.status, 200, JSON.stringify(one.body));
  assert.deepEqual(calls, { pages: 0, service: ["/v1/activity/dashboard/session-profiles"] });
  assert.equal(one.body.devices[0].label, "laptop");
  assert.equal(one.body.devices[0].lastUsedAt, 7);
  service.older = true;
  assert.deepEqual(await read(), one);
});

for (const [name, sql] of [
  ["logged-out session", "DELETE FROM sessions"],
  ["expired session", "UPDATE sessions SET expires_at=0"],
  ["revoked account", "UPDATE accounts SET state='revoked'"],
]) test(`the one-call profiles read discloses nothing for a ${name}`, async t => {
  const { f, read } = await pages(t);
  await f.accounts.prepare(sql).run();
  const answer = await read();
  assert.equal(answer.status, 401, JSON.stringify(answer.body));
  assert.equal(answer.body.devices, undefined);
});

test("no cookie is refused without asking the service", async t => {
  const { calls, read } = await pages(t);
  assert.equal((await read({})).status, 401);
  assert.deepEqual(calls.service, []);
});

test("a logout during the service's reads discards what was read", async t => {
  const { f, service, read } = await pages(t);
  service.env = { ...service.env, ACCOUNTS: { prepare(sql) {
    if (!sql.includes("SELECT device_id, label")) return f.accounts.prepare(sql);
    return { bind: (...args) => ({ all: async () => {
      const rows = await f.accounts.prepare(sql).bind(...args).all();
      await f.accounts.prepare("DELETE FROM sessions").run();
      return rows;
    } }) };
  } } };
  const answer = await read();
  assert.equal(answer.status, 401, JSON.stringify(answer.body));
  assert.equal(answer.body.devices, undefined);
});
