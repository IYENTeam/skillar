// SPDX-License-Identifier: AGPL-3.0-only
import assert from 'node:assert/strict';
import test from 'node:test';
import { inlineRequiredEnabled, inlineRequiredReply, inlineSearchReplyMaxBytes } from '../src/private-mcp/inline-required.ts';

const dev = 'https://dev.skillar.sh';
const refs = ['oversize', 'readable', 'later'].map(key => ({ uri: `skill://private/${key}/SKILL.md`, digest: key }));
const body = { trace_id: 'synthetic', discovery: { read_plan: [{ required: refs }] } };
const reply = (read, authorize = async () => true) => inlineRequiredReply(body, body.discovery.read_plan, read, authorize, new AbortController().signal);

test('inline validation is off without the exact dev connection and issuer', () => {
  assert.ok(inlineRequiredEnabled(dev, dev, 'test-b', 'test-b'));
  assert.ok(!inlineRequiredEnabled(dev, dev, undefined, 'test-b'));
  assert.ok(!inlineRequiredEnabled(dev, dev, 'test-b', 'different'));
  assert.ok(!inlineRequiredEnabled(dev, 'https://skillar.sh', 'test-b', 'test-b'));
  assert.ok(!inlineRequiredEnabled('https://skillar.sh', 'https://skillar.sh', 'test-b', 'test-b'));
});

test('only the first two required bodies are attempted and oversized text is omitted in full', async () => {
  const read = [];
  const result = await reply(async ref => {
    read.push(ref);
    return ref === refs[0] ? '\uac00'.repeat(inlineSearchReplyMaxBytes / 4) : 'complete text';
  });
  assert.deepEqual(read, refs.slice(0, 2));
  assert.deepEqual(result.structuredContent.required_bodies, [{ ...refs[1], text: 'complete text' }]);
  assert.deepEqual(JSON.parse(result.content[0].text), result.structuredContent);
  assert.deepEqual(result.structuredContent.discovery, body.discovery);
  assert.ok(Buffer.byteLength(JSON.stringify(result)) <= inlineSearchReplyMaxBytes);
});

test('read or final authorization failure preserves the original search and read plan', async () => {
  assert.deepEqual((await reply(async () => { throw new Error('not authorized'); })).structuredContent, body);
  assert.deepEqual((await reply(async () => 'private', async () => false)).structuredContent, body);
});
