// SPDX-License-Identifier: AGPL-3.0-only
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";

const root = fileURLToPath(new URL("..", import.meta.url));
const origin = "https://example.workers.dev";
const skillar = "https://skillar.sh";
const uri = "skill://private/review/digest/SKILL.md";

// Restart the real Agent over its stored connection to cover the SDK's background restore.
test("the first request after a restart waits for the stored connection", async t => {
  const out = mkdtempSync(join(tmpdir(), "skillar-restore-"));
  t.after(() => rmSync(out, { recursive: true, force: true }));
  execFileSync(process.execPath, [join(root, "node_modules/wrangler/bin/wrangler.js"),
    "deploy", "--env=", "--dry-run", "--outdir", out],
  { cwd: root, stdio: "pipe", env: { ...process.env, WRANGLER_SEND_METRICS: "false" } });
  const script = readFileSync(join(out, "index.js"), "utf8");

  let delay = 0;
  let registrations = 0;
  async function outboundService(request) {
    const { pathname } = new URL(request.url);
    if (pathname.startsWith("/.well-known/oauth-protected-resource")) {
      return Response.json({ resource: `${skillar}/mcp`, authorization_servers: [skillar] });
    }
    if (pathname.startsWith("/.well-known/")) {
      return Response.json({
        issuer: skillar, authorization_endpoint: `${skillar}/oauth/authorize`,
        token_endpoint: `${skillar}/oauth/token`, registration_endpoint: `${skillar}/oauth/register`,
        response_types_supported: ["code"], grant_types_supported: ["authorization_code"],
        code_challenge_methods_supported: ["S256"], token_endpoint_auth_methods_supported: ["none"],
      });
    }
    if (pathname === "/oauth/register") {
      registrations++;
      return Response.json({ ...await request.json(), client_id: "example-client" }, { status: 201 });
    }
    if (pathname === "/oauth/token") return Response.json({ access_token: "token", token_type: "Bearer" });
    if (request.headers.get("authorization") !== "Bearer token") {
      return new Response(null, { status: 401, headers: { "www-authenticate": "Bearer" } });
    }
    if (request.method !== "POST") return new Response(null, { status: 405 });
    const { id, method, params } = await request.json();
    if (id === undefined) return new Response(null, { status: 202 });
    if (method === "initialize") await new Promise(resolve => setTimeout(resolve, delay));
    const result = {
      initialize: { protocolVersion: params?.protocolVersion, capabilities: { resources: {} },
        serverInfo: { name: "skillar", version: "1" } },
      "resources/list": { resources: [] },
      "resources/templates/list": { resourceTemplates: [] },
      "resources/read": { contents: [{ uri, text: "Review guidance" }] },
    }[method];
    return Response.json({ jsonrpc: "2.0", id,
      ...(result ? { result } : { error: { code: -32601, message: "Method not found" } }) });
  }
  const start = () => new Miniflare(convertV4MiniflareOptions({
    modules: true, script, outboundService,
    compatibilityDate: "2026-09-03",
    compatibilityFlags: ["nodejs_compat"],
    durableObjects: { SKILLAR_AGENT: { className: "SkillarAgent", useSQLite: true } },
    resourcePersistencePath: join(out, "state"),
  }));

  let worker = start();
  t.after(() => worker.dispose());
  const cookie = (await worker.dispatchFetch(origin)).headers.get("set-cookie").split(";", 1)[0];
  const post = (path, body = "") => worker.dispatchFetch(`${origin}${path}`, {
    method: "POST", redirect: "manual", body,
    headers: { cookie, origin, "content-type": "application/x-www-form-urlencoded", "content-length": String(body.length) },
  });
  const authorize = new URL((await post("/connect")).headers.get("location"));
  const callback = new URL(authorize.searchParams.get("redirect_uri"));
  callback.searchParams.set("state", authorize.searchParams.get("state"));
  callback.searchParams.set("code", "code");
  await worker.dispatchFetch(callback, { redirect: "manual", headers: { cookie } });
  const page = await (await worker.dispatchFetch(origin, { headers: { cookie } })).text();
  assert.match(page, /action="\/read"/);

  await worker.dispose();
  delay = 1_000;
  worker = start();
  const response = await post("/read", new URLSearchParams({ uri }).toString());
  assert.equal(response.status, 200);
  assert.equal((await response.json()).contents[0].text, "Review guidance");
  assert.equal(registrations, 1);
});
