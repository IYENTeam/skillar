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

test('a third-slot UML decision deadline gets a body alongside the first project deadline', async () => {
  const [project, secondary, uml] = ['project', 'secondary', 'uml-modeling']
    .map(name => ({ uri: `skill://private/${name}/SKILL.md`, digest: `pinned-${name}` }));
  const plan = [
    { before_action: 'Analyze the project', required: [project] },
    { before_action: 'Inspect dependencies', required: [secondary] },
    { before_action: 'Choose UML diagram type', required: [uml] },
    { before_action: 'Choose pack strategy', pack: {}, required: [refs[0]] },
  ];
  const search = { discovery: { read_plan: plan } };
  const checked = [];
  const result = await inlineRequiredReply(search, plan, async ref => `full ${ref.digest}`, async pinned => {
    checked.push(...pinned);
    return true;
  }, new AbortController().signal);
  assert.deepEqual(result.structuredContent.required_bodies, [uml, project].map(ref => ({ ...ref, text: `full ${ref.digest}` })));
  assert.deepEqual(checked.map(({ uri, digest }) => ({ uri, digest })), [uml, project]);
  assert.deepEqual(result.structuredContent.discovery.read_plan, plan);
});
