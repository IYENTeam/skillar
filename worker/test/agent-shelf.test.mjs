// SPDX-License-Identifier: AGPL-3.0-only
import assert from "node:assert/strict";
import { test } from "node:test";
import { browser, createPrivateMcpAuthFixture } from "./helpers/private-mcp-auth.mjs";

const shelf = "/api/mcp/skill-shelf";
const assignments = `${shelf}/assignments`;
const skillId = "60fa4927-e140-4aae-92b7-acfe95db1abd";
const digest = "a".repeat(64);

test("members save their own skills and pin or revoke a version per connection", async t => {
  const f = await createPrivateMcpAuthFixture(t);
  const { connection: { connectionId } } = await f.pat();
  const selection = { skillId, connectionId, digest };
  await f.db.batch([
    f.db.prepare(`INSERT INTO private_skills
      (account_id,generation,skill_id,digest,revision,name,description,updated_at,mutation_id)
      VALUES ('account-a',1,?,?,1,'Skill','Description',1,'test')`).bind(skillId, digest),
    f.db.prepare(`INSERT INTO private_skill_versions
      (account_id,generation,skill_id,digest,manifest_json,entry_json,created_at)
      VALUES ('account-a',1,?,?,'{}','{}',1)`).bind(skillId, digest),
  ]);
  assert.equal((await f.manage("PUT", { skillId }, browser("b"), shelf)).status, 404);
  assert.equal((await f.manage("PUT", selection, browser(), assignments)).status, 404);
  assert.equal((await f.manage("PUT", { skillId }, browser(), shelf)).status, 200);
  assert.equal((await f.manage("PUT", { ...selection, digest: "b".repeat(64) }, browser(), assignments)).status, 404);
  assert.equal((await f.manage("PUT", selection, browser(), assignments, { origin: "https://example.invalid" })).status, 403);
  assert.equal((await f.manage("PUT", selection, browser(), assignments)).status, 200);
  assert.deepEqual((await f.manage("GET", undefined, browser(), shelf)).body, { skills: [{ skillId }], assignments: [selection] });
  assert.deepEqual((await f.manage("GET", undefined, browser("b"), shelf)).body, { skills: [], assignments: [] });
  assert.equal((await f.manage("DELETE", { skillId, connectionId }, browser("b"), assignments)).status, 404);
  assert.equal((await f.manage("DELETE", { skillId, connectionId }, browser(), assignments)).status, 200);
  assert.deepEqual((await f.manage("GET", undefined, browser(), shelf)).body, { skills: [{ skillId }], assignments: [] });
});
