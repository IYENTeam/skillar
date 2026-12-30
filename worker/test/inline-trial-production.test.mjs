// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import test from 'node:test';
import { fixtureSearchEnv } from '../../scripts/test-search-provider.mjs';
import { createPrivateSkillPackage } from '../../shared/dist/private-skill-package.js';
import { origin } from './helpers/private-mcp-auth.mjs';
import { createPrivateMcpNativeFixture } from './helpers/private-mcp-native.mjs';

test('on the production origin both switches change nothing, with or without a read plan', async t => {
  assert.equal(origin, 'https://skillar.sh');
  const f = await createPrivateMcpNativeFixture(t, { outboundService: async request => {
    const { messages } = await request.json();
    const ranked = [{ id: 0, reason: 'Fits.' }];
    return Response.json({ choices: [{ message: { content: JSON.stringify(messages[0].content.includes('read_plan') ? { ranked,
      axes: [{ id: 'rollout', candidates: [0] }], read_plan: [{ before_action: 'Promote', required: [0] }] } : ranked) } }] });
  } });
  assert.equal((await f.api('/search-provider', 'POST', fixtureSearchEnv)).status, 200);
  const pack = await createPrivateSkillPackage([{ path: 'SKILL.md', mediaType: 'text/markdown',
    bytes: new TextEncoder().encode('---\nname: trial\ndescription: Rollout guide\n---\nBody only.\n') }]);
  assert.equal((await f.publish(pack)).status, 200);
  const { token, connection: { connectionId } } = await f.pat();
  await f.assign(connectionId, pack.manifestDigest);
  const base = { MCP_DISCOVERY_ACCOUNT_IDS: 'account-a' };
  const search = async (vars, marked) => {
    const { body } = await f.mcp(token, 'tools/call', { name: 'search_skills',
      arguments: { current_task: 'Coordinate rollout', next_action: 'Promote the build' },
      ...(marked ? { _meta: { 'sh.skillar/discovery-version': 1 } } : {}) }, { vars });
    const { trace_id, ...rest } = body.result.structuredContent;
    return rest;
  };
  for (const marked of [false, true]) {
    const before = await search(base, marked);
    assert.equal(before.discovery !== undefined, marked);
    assert.deepEqual(await search({ ...base, MCP_INLINE_TRIAL_DEV_CONNECTION: connectionId,
      MCP_INLINE_REQUIRED_DEV_CONNECTION: connectionId }, marked), before);
  }
});
