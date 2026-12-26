// SPDX-License-Identifier: AGPL-3.0-only
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { convertV4MiniflareOptions, Miniflare } from "miniflare";

const root = fileURLToPath(new URL("..", import.meta.url));
const origin = "https://example.workers.dev";
const skillar = "https://skillar.sh";

function bundle() {
  const out = mkdtempSync(join(tmpdir(), "skillar-agent-"));
  try {
    execFileSync(process.execPath, [join(root, "node_modules/wrangler/bin/wrangler.js"),
      "deploy", "--env=", "--dry-run", "--outdir", out],
    { cwd: root, stdio: "pipe", env: { ...process.env, WRANGLER_SEND_METRICS: "false" } });
    return readFileSync(join(out, "index.js"), "utf8");
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
}

test("OAuth registration uses a hash of the session as the app name", async t => {
  const sent = [];
  const registrations = [];
  const worker = new Miniflare(convertV4MiniflareOptions({
    modules: true,
    script: bundle(),
    compatibilityDate: "2026-09-03",
    compatibilityFlags: ["nodejs_compat"],
    durableObjects: { SKILLAR_AGENT: { className: "SkillarAgent", useSQLite: true } },
    async outboundService(request) {
      const { pathname } = new URL(request.url);
      const body = await request.text();
      sent.push(JSON.stringify([request.url, [...request.headers], body]));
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
        const registration = JSON.parse(body);
        registrations.push(registration);
        return Response.json({ ...registration, client_id: "example-client" }, { status: 201 });
      }
      return new Response(null, { status: 401, headers: { "www-authenticate": "Bearer" } });
    },
  }));
  t.after(() => worker.dispose());

  // A cookie issued under the previous name is not reused.
  const previous = `__Host-skillar-example=${"a".repeat(64)}`;
  const initial = await worker.dispatchFetch(origin, { headers: { cookie: previous } });
  const cookie = initial.headers.get("set-cookie").split(";", 1)[0];
  const [name, session] = cookie.split("=");
  assert.equal(name, "__Host-skillar-example-v2");
  assert.notEqual(session, "a".repeat(64));

  const connect = await worker.dispatchFetch(`${origin}/connect`, {
    method: "POST", redirect: "manual", headers: { cookie, origin },
  });
  const location = connect.headers.get("location");
  assert.ok(location.startsWith(`${skillar}/oauth/authorize`), location);
  assert.equal(registrations.length, 1);
  assert.equal(registrations[0].client_name, createHash("sha256").update(session).digest("hex"));
  for (const outbound of [...sent, location]) assert.ok(!outbound.includes(session));
});
