import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { createReadObserver } from './provider-observation.mjs';

const body = '# Exact fixture body\n\nDo the work.\n';
const digest = createHash('sha256').update(body).digest('hex');
const ref = { uri: 'skill://fixture/SKILL.md', digest, stepId: 'act' };

for (const [scenario, status] of Object.entries({
  before: 'on_time', after: 'late', failure: 'failed', skipped: 'unread', truncated: 'unknown',
  wrongId: 'unknown', wrongBody: 'unknown', missingResponse: 'unknown', missingAction: 'unknown',
  interrupted: 'unknown',
})) test(`classifies ${scenario} without retaining payloads`, () => {
  const log = [];
  const observer = createReadObserver({ runId: 'fixture', expected: [ref], write: event => log.push(event) });
  observer.search('search-trace');
  if (scenario === 'after') observer.action('act');
  if (scenario !== 'skipped') {
    observer.read({ uri: ref.uri, toolCallId: 'call' });
    observer.readResult('call', scenario === 'failure' ? { failed: true } : { body: scenario === 'wrongBody' ? 'wrong version' : body });
    observer.providerRequest('request', { messages: [{ role: 'tool', tool_call_id: scenario === 'wrongId' ? 'other' : 'call',
      content: scenario === 'truncated' ? body.slice(0, -1) : body }] });
    if (scenario !== 'missingResponse') observer.providerResponseStarted('request');
  }
  if (!['after', 'missingAction'].includes(scenario)) observer.action('act');
  observer.end(scenario !== 'interrupted');
  assert.deepEqual(log.at(-1), { ...ref, runId: 'fixture', traceId: 'search-trace', status });
  assert.ok(!JSON.stringify(log).includes('Exact fixture body'));
});

for (const [scenario, status] of Object.entries({ before: 'on_time', after: 'late', truncated: 'unknown', missingAction: 'unknown' })) {
  test(`search inline body: ${scenario}`, () => {
    const logs = [];
    const observer = createReadObserver({ runId: 'fixture', expected: [ref], write: event => logs.push(event) });
    const bodyRef = { uri: ref.uri, digest: `sha256:${digest}` };
    const text = JSON.stringify({ trace_id: 'trace', required_bodies: [{ ...bodyRef, text: body }] });
    observer.search('trace', [{ required: [bodyRef] }], 'searchCall|item', [{ type: 'text', text }]);
    if (scenario === 'after') observer.action('act');
    observer.observeResponsesAttempt(1, { input: [{ type: 'function_call_output', call_id: 'searchCall',
      output: scenario === 'truncated' ? text.slice(0, -1) : text }] })?.();
    if (!['after', 'missingAction'].includes(scenario)) observer.action('act');
    observer.end(true);
    assert.equal(logs.at(-1).status, status);
    assert.doesNotMatch(JSON.stringify(logs), /Exact fixture body/);
  });
}
