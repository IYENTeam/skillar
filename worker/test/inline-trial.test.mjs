// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { fixtureSearchEnv } from '../../scripts/test-search-provider.mjs';
import { createPrivateSkillPackage } from '../../shared/dist/private-skill-package.js';

// The switches only work on the dev origin; the helpers read it once, when they load.
process.env.SKILLAR_FIXTURE_ORIGIN = 'https://dev.skillar.sh';
const { browser } = await import('./helpers/private-mcp-auth.mjs');
const { createPrivateMcpNativeFixture } = await import('./helpers/private-mcp-native.mjs');

const skills = ['aaaaaaaa', 'bbbbbbbb', 'cccccccc'].map((prefix, i) => ({
  id: `${prefix}-e3d8-49c2-9c51-228f1d852998`, name: `trial-${i}`, body: `Only the body of trial ${i} says this.\n` }));
const args = { current_task: 'Coordinate rollout', next_action: 'Promote the build' };

async function setup(t, { planned = true } = {}) {
  const f = await createPrivateMcpNativeFixture(t, { outboundService: async request => {
    const { messages } = await request.json();
    const { candidates } = JSON.parse(messages[1].content);
    const ranked = candidates.map(({ id }) => ({ id, reason: 'Fits.' }));
    const ids = candidates.map(c => c.id);
    const answer = planned && messages[0].content.includes('read_plan') ? { ranked,
      axes: ids.length ? [{ id: 'rollout', candidates: ids }] : [],
      read_plan: ids.length ? [{ before_action: 'Promote', required: ids }] : [] } : ranked;
    return Response.json({ choices: [{ message: { content: JSON.stringify(answer) } }] });
  } });
  assert.equal((await f.api('/search-provider', 'POST', fixtureSearchEnv)).status, 200);
  for (const skill of skills) {
    const pack = await createPrivateSkillPackage([{ path: 'SKILL.md', mediaType: 'text/markdown', bytes: new TextEncoder().encode(
      `---\nname: ${skill.name}\ndescription: Rollout guide\n---\n${skill.body}`) }]);
    assert.equal((await f.publish(pack, null, browser(), skill.id)).status, 200);
    skill.digest = pack.manifestDigest;
    skill.uri = `skill://private/${skill.id}/${pack.manifestDigest}/SKILL.md`;
  }
  const trial = await f.pat(true), other = await f.pat();
  const id = trial.connection.connectionId;
  const off = { MCP_DISCOVERY_ACCOUNT_IDS: 'account-a', MCP_INLINE_TRIAL_DEV_CONNECTION: id };
  const search = async (vars, token = trial.token) => {
    const reply = await f.mcp(token, 'tools/call', { name: 'search_skills', arguments: args }, { vars });
    assert.equal(reply.body.error, undefined, JSON.stringify(reply.body));
    const { result } = reply.body;
    assert.equal(result.isError, undefined, JSON.stringify(result));
    assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
    assert.ok(Buffer.byteLength(JSON.stringify(result)) <= 48 * 1024);
    const { trace_id, ...body } = result.structuredContent;
    return body;
  };
  const unassign = skill => f.manage('DELETE', { skillId: skill.id, connectionId: id }, browser(), '/api/mcp/skill-shelf/assignments');
  return { ...f, trial, other, id, off, on: { ...off, MCP_INLINE_REQUIRED_DEV_CONNECTION: id }, search, unassign,
    give: skill => f.assign(id, skill.digest, skill.id) };
}

test('the trial connection gets one reply shape without a client mark, and only bodies differ between on and off', async t => {
  const f = await setup(t);
  await f.give(skills[0]);
  await f.assign(f.other.connection.connectionId, skills[0].digest, skills[0].id);
  const off = await f.search(f.off);
  const { required_bodies, ...on } = await f.search(f.on);
  assert.deepEqual(Object.keys(off).sort(), ['discovery', 'recommendation']);
  assert.deepEqual(on, off);
  assert.equal(required_bodies.length, 1);
  assert.equal(required_bodies[0].uri, skills[0].uri);
  assert.ok(required_bodies[0].text.endsWith(skills[0].body));
  // Another connection of the same account is served exactly as with no trial setting at all.
  const untouched = await f.search({ MCP_DISCOVERY_ACCOUNT_IDS: 'account-a' }, f.other.token);
  assert.ok(untouched.candidates.length);
  assert.equal(untouched.discovery, undefined);
  assert.deepEqual(await f.search(f.on, f.other.token), untouched);
  // The older switch alone still does nothing for a client that sends no version mark.
  assert.deepEqual(await f.search({ MCP_DISCOVERY_ACCOUNT_IDS: 'account-a', MCP_INLINE_REQUIRED_DEV_CONNECTION: f.id }), untouched);
});

test('without a read plan the trial inlines only the first candidate', async t => {
  const f = await setup(t, { planned: false });
  await f.give(skills[0]);
  await f.give(skills[1]);
  const off = await f.search(f.off);
  const { required_bodies, ...on } = await f.search(f.on);
  assert.equal(off.candidates.length, 2);
  assert.deepEqual(on, off);
  assert.deepEqual(required_bodies.map(({ uri }) => uri), [off.candidates[0].uri]);
});

test('a skill the connection cannot read never reaches the reply, also right after its assignment is removed', async t => {
  const f = await setup(t);
  const [kept, removed, shelved] = skills;
  await f.give(kept);
  await f.give(removed);
  assert.equal((await f.manage('PUT', { skillId: shelved.id }, browser(), '/api/mcp/skill-shelf')).status, 200);
  const before = await f.search(f.on);
  assert.deepEqual(before.required_bodies.map(({ uri }) => uri), [kept.uri, removed.uri]);
  assert.ok(!JSON.stringify(before).includes(shelved.id));
  assert.equal((await f.unassign(removed)).status, 200);
  const after = await f.search(f.on);
  assert.deepEqual(after.required_bodies.map(({ uri }) => uri), [kept.uri]);
  assert.ok(!JSON.stringify(after).includes(removed.id));
  assert.equal((await f.unassign(kept)).status, 200);
  const none = await f.search(f.on);
  assert.equal(none.required_bodies, undefined);
  for (const skill of skills) assert.ok(!JSON.stringify(none).includes(skill.body.trim()));
});

test('inlined bodies are not recorded as reads; only separate reads are', async t => {
  const f = await setup(t);
  await f.give(skills[0]);
  for (let i = 0; i < 2; i++) assert.equal((await f.search(f.on)).required_bodies.length, 1);
  const events = async () => (await f.forward('observations', 'https://activity.internal/')).body.map(row => row.values.kind);
  assert.deepEqual(await events(), ['search', 'search']);
  const read = await f.mcp(f.trial.token, 'tools/call', { name: 'load_skill', arguments: { uri: skills[0].uri } }, { vars: f.on });
  assert.ok(read.body.result.content[0].text.endsWith(skills[0].body));
  assert.deepEqual(await events(), ['search', 'search', 'load']);
});

test('no Worker template sets either switch', async () => {
  const config = await readFile(new URL('../wrangler.mcp.jsonc', import.meta.url), 'utf8');
  assert.doesNotMatch(config, /MCP_INLINE_/);
});
