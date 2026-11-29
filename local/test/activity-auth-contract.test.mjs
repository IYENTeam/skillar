import assert from "node:assert/strict";
import test from "node:test";
import { onRequest } from "../../site/functions/api/[[path]].ts";
import { pkceChallenge, randomToken } from "../../site/lib/auth.ts";
import { fixture, packet } from "../../worker/test/helpers/activity-content.mjs";

// Contract: the same activity request classified twice — once by the public
// Pages routes (device auth, ingest flag, read-only set) and once by the
// internal Worker (principal, ingest flag, consent) — must reach the same
// allow/deny outcome on both sides. Pins the duplicated classification in
// site/lib/activity-routes.ts and worker/src/activity/content-api.ts.

const CHUNKS = "/v1/activity/chunks"; // write route: flag-gated on both sides
const EXPORT = "/v1/activity/export"; // read-only route: survives the ingest flag on both sides

const exportBody = (changes = {}) => ({
  deviceId: "device-a", sourceDomain: "source", generation: 1, consentVersion: 1,
  projectId: "project", rootId: null, range: { fromMs: 0, toMs: 1000 },
  backfill: null, afterSequence: 0, ...changes,
});

async function issueToken(remote, scopes = ["activity:read", "activity:ingest"]) {
  const token = randomToken();
  await remote.accounts.prepare(`INSERT INTO api_tokens
    (token_hash,account_id,device_id,scopes_json,issuer,audience,auth_generation,expires_at,revoked_at)
    VALUES (?,?,?,?,?,?,?,?,NULL)`)
    .bind(await pkceChallenge(token), "account-a", "device-a", JSON.stringify(scopes),
      "https://skillar.sh", "skillar:activity", 1, Math.floor(Date.now() / 1000) + 3600).run();
  return token;
}

// Public side: the production Pages entrypoint with the real Worker fixture
// behind the service binding, exactly as deployed.
function pagesSide(remote, { ingest = "true" } = {}) {
  const state = { dispatched: 0 };
  const env = {
    GOOGLE_CLIENT_ID: "fixture", GOOGLE_CLIENT_SECRET: "fixture",
    SESSION_KEY: "fixture-session-key-at-least-32-characters", PUBLIC_ORIGIN: "https://skillar.sh",
    ACCOUNTS: remote.accounts, ACTIVITY_ENABLED: "true", ACTIVITY_INGEST_ENABLED: ingest,
    ACTIVITY_SERVICE: { async fetch(request) {
      state.dispatched++;
      const response = await remote.send(new URL(request.url).pathname, await request.json(),
        JSON.parse(request.headers.get("x-skillar-principal")));
      return Response.json(response.body, { status: response.status });
    } },
  };
  const send = async (path, body, token) => {
    const response = await onRequest({ env, request: new Request(`https://skillar.sh${path}`, {
      method: "POST",
      headers: {
        ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
        origin: "https://skillar.sh", "content-type": "application/json",
      },
      body: JSON.stringify(body),
    }) });
    return { status: response.status, dispatched: state.dispatched };
  };
  return { send, state };
}

test("ingest flag classification matches across Pages and Worker", async t => {
  const remote = await fixture(t), token = await issueToken(remote);
  const on = pagesSide(remote), off = pagesSide(remote, { ingest: "false" });
  const chunk = async label => (await packet({ contract: label }, { batchId: `flag-${label}` })).uploads[0];

  // Flag on: both sides allow the write, through the public route and directly.
  assert.equal((await on.send(CHUNKS, await chunk("on-pages"), token)).status, 201);
  assert.equal((await remote.send(CHUNKS, await chunk("on-direct"))).status, 201);
  assert.equal(on.state.dispatched, 1);

  // Flag off on both sides: the write is denied with the same 404 on each
  // side, and Pages never forwards it.
  assert.equal((await remote.send("/test/off")).status, 200);
  const denied = await off.send(CHUNKS, await chunk("off-pages"), token);
  assert.equal(denied.status, 404);
  assert.equal(off.state.dispatched, 0, "Pages must not forward a flagged-off write");
  assert.equal((await remote.send(CHUNKS, await chunk("off-direct"))).status, 404);

  // The duplicated read-only set must agree: the read route stays allowed on
  // both sides while ingest is off.
  assert.equal((await off.send(EXPORT, exportBody(), token)).status, 200);
  assert.equal((await remote.send(EXPORT, exportBody())).status, 200);
  assert.equal(off.state.dispatched, 1);
});

test("consent given and revoked matches across Pages and Worker", async t => {
  const remote = await fixture(t), token = await issueToken(remote);
  const pages = pagesSide(remote);
  const chunk = async label => (await packet({ contract: label }, { batchId: `consent-${label}` })).uploads[0];

  // Consent given (seeded): write and read are allowed through both sides.
  assert.equal((await pages.send(CHUNKS, await chunk("given-pages"), token)).status, 201);
  assert.equal((await remote.send(CHUNKS, await chunk("given-direct"))).status, 201);
  assert.equal((await pages.send(EXPORT, exportBody(), token)).status, 200);
  assert.equal((await remote.send(EXPORT, exportBody())).status, 200);

  // Consent revoked: Pages still forwards (consent is enforced against the
  // primary record, worker-side) and both sides deny with the same 403.
  await remote.accounts.prepare("DELETE FROM device_consents WHERE account_id='account-a'").run();
  const before = pages.state.dispatched;
  const writePages = await pages.send(CHUNKS, await chunk("revoked-pages"), token);
  const writeDirect = await remote.send(CHUNKS, await chunk("revoked-direct"));
  assert.equal(writePages.status, 403);
  assert.equal(writeDirect.status, 403);
  assert.equal(pages.state.dispatched, before + 1, "consent denial is the Worker's call, not a Pages pre-check");
  const readPages = await pages.send(EXPORT, exportBody(), token);
  const readDirect = await remote.send(EXPORT, exportBody());
  assert.equal(readPages.status, 403);
  assert.equal(readDirect.status, 403);
});

test("unauthenticated requests are denied at both boundaries", async t => {
  const remote = await fixture(t);
  const pages = pagesSide(remote);
  const chunk = (await packet({ contract: "auth" }, { batchId: "auth-1" })).uploads[0];

  // No device credential: the public side denies before any forwarding.
  const pagesDenied = await pages.send(CHUNKS, chunk);
  assert.equal(pagesDenied.status, 401);
  assert.equal(pages.state.dispatched, 0, "Pages must not forward unauthenticated requests");

  // The internal side never trusts a request without a valid principal either:
  // both boundaries deny, even though they report different codes.
  const directDenied = await remote.send(CHUNKS, chunk, null);
  assert.ok(directDenied.status >= 400 && directDenied.status < 500,
    `Worker must deny a principal-less request, got ${directDenied.status}`);
});
