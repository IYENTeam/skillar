// SPDX-License-Identifier: AGPL-3.0-only
import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import { test } from "node:test";
import { browser, fixture, migrate, otherId, packet, skillId, uri } from "./helpers/private-skill-backend.mjs";

const sql = new URL("../../site/migrations/0014_agent_shelf_backfill.sql", import.meta.url);
const run = (f, query, ...args) => f.accounts.prepare(query).bind(...args).run();
const rows = (f, query, ...args) => f.rows(f.accounts, query, ...args);
const catalog = async (f, who) => {
  const { status, body } = await f.send("/mcp/catalog", "GET", undefined, who);
  assert.equal(status, 200, JSON.stringify(body));
  return body.skills.flatMap(s => s.versions.map(v => [s.skillId, v.digest]));
};
const read = (f, who, value) => f.send("/resources/read", "POST", { uri: uri(value) }, who);

async function connect(f, { account = "account-a", generation = 1, revoked = null } = {}) {
  const connectionId = randomUUID(), deviceId = `device-${account}`;
  const tokenHash = createHash("sha256").update(connectionId).digest("hex");
  await run(f, `INSERT INTO mcp_connections
    (connection_id,account_id,auth_generation,device_id,kind,name,token_hash,scopes_json,created_at,expires_at,revoked_at)
    VALUES (?,?,?,?,'pat','Test',?,'["skills:read"]',unixepoch(),unixepoch()+86400*365,?)`,
  connectionId, account, generation, deviceId, tokenHash, revoked);
  return { ...browser(account), kind: "mcp", sessionId: null, scopes: ["skills:read"], generation,
    deviceId, tokenHash, connectionId };
}

async function publish(f, value, base = null, who = browser(), id = skillId) {
  const response = await f.publish(value, base, who, id);
  assert.equal(response.status, 200, JSON.stringify(response.body));
  return response.body.skill.head;
}

const assignments = f => rows(f, `SELECT account_id, generation, connection_id, skill_id, digest
  FROM agent_skill_assignments ORDER BY connection_id, skill_id`);

test("backfill preserves the legacy catalog and exact reads only for eligible existing connections", async t => {
  const f = await fixture(t);
  await f.seed("account-b");
  const old = await packet("previous-version"), head = await packet("current-version");
  const previous = await publish(f, old);
  const current = await publish(f, head, previous);
  const deleted = await publish(f, head, null, browser(), otherId);
  assert.equal((await f.send(`/${otherId}`, "DELETE", { base: deleted })).status, 200);
  await publish(f, old, null, browser("account-b"), otherId);
  const legacy = await connect(f), explicit = await connect(f), foreign = await connect(f, { account: "account-b" });
  await connect(f, { revoked: 1 });
  await connect(f, { generation: 2 });
  await run(f, `INSERT INTO agent_skill_shelf VALUES ('account-a',1,?)`, skillId);
  await run(f, `INSERT INTO agent_skill_assignments VALUES ('account-a',1,?,?,?)`,
    explicit.connectionId, skillId, old.manifestDigest);

  // Account projection is the pre-pilot MCP catalog (head + active pins).
  const before = await catalog(f, browser());
  assert.deepEqual(before, [[skillId, head.manifestDigest]]);
  const original = await read(f, browser(), head);
  assert.equal(original.status, 200);
  assert.deepEqual(await catalog(f, legacy), []);

  await migrate(f.accounts, sql);
  assert.deepEqual(await catalog(f, legacy), before);
  assert.deepEqual(await read(f, legacy, head), original);
  assert.deepEqual(await catalog(f, explicit), [[skillId, old.manifestDigest]]);
  assert.deepEqual(await catalog(f, foreign), [[otherId, old.manifestDigest]]);
  assert.deepEqual(await rows(f, "SELECT * FROM agent_skill_shelf ORDER BY account_id"), [
    { account_id: "account-a", generation: 1, skill_id: skillId },
    { account_id: "account-b", generation: 1, skill_id: otherId },
  ]);
  const saved = await assignments(f);
  assert.equal(saved.length, 3);
  await migrate(f.accounts, sql);
  assert.deepEqual(await assignments(f), saved);

  const fresh = await connect(f);
  assert.deepEqual(await catalog(f, fresh), []);
  assert.equal((await read(f, fresh, head)).status, 404);
  await publish(f, await packet("newer-version"), current);
  assert.deepEqual(await catalog(f, legacy), before);
  assert.deepEqual(await read(f, legacy, head), original);
});

test("a non-head pin introduced after preflight aborts the migration batch; after resolution only head is assigned", async t => {
  const f = await fixture(t);
  const old = await packet("pinned-version"), head = await packet("current-version");
  const former = await publish(f, old);
  const current = await publish(f, head, former);
  const existing = await connect(f);
  const pin = pinned => f.send(`/${skillId}/pins`, "POST", { base: pinned.base,
    targetDigest: old.manifestDigest, pinned: pinned.enabled });
  assert.deepEqual(await catalog(f, browser()), [[skillId, head.manifestDigest]]);
  const pinned = await pin({ base: current, enabled: true });
  assert.equal(pinned.status, 200);
  assert.equal((await catalog(f, browser())).length, 2);
  await assert.rejects(migrate(f.accounts, sql), /head_must_match_pinned/);
  assert.deepEqual(await assignments(f), []);
  assert.deepEqual(await rows(f, "SELECT * FROM agent_skill_shelf"), []);

  assert.equal((await pin({ base: pinned.body.skill.head, enabled: false })).status, 200);
  await migrate(f.accounts, sql);
  assert.deepEqual(await catalog(f, existing), [[skillId, head.manifestDigest]]);
  assert.equal((await read(f, existing, old)).status, 404);
});
