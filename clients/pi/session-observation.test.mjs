import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { attachReadObservation } from './session-observation.mjs';

const body = '# Full skill body\n';
const uri = 'skill://private/fixture/version/SKILL.md';
const digest = createHash('sha256').update(body).digest('hex');
const searchTool = 'mcp_skillar_search_skills';
const readTool = 'mcp_read_resource';

function session() {
  const handlers = new Map(), logs = [];
  attachReadObservation({ on: (name, fn) => handlers.set(name, fn) }, {
    runId: 'fixture', expected: [{ uri, digest, stepId: 'write' }], write: item => logs.push(item),
    actionSteps: event => event.toolName === 'write' ? ['write'] : [],
  });
  const emit = (type, detail = {}) => handlers.get(type)({ type, ...detail });
  emit('before_agent_start');
  emit('tool_call', { toolName: searchTool, toolCallId: 'search-call' });
  emit('tool_result', { toolCallId: 'search-call', content: [{ type: 'text', text: '{"trace_id":"trace"}' }] });
  return {
    read(failed = false) {
      emit('tool_call', { toolName: readTool, toolCallId: 'skill-call', input: { server: 'skillar', uri } });
      emit('tool_result', { toolCallId: 'skill-call', isError: failed, content: [{ type: 'text', text: body }] });
    },
    request(content = body, id = 'skill-call') {
      emit('before_provider_request', { payload: { messages: [{ role: 'tool', content, tool_call_id: id }] } });
    },
    response(status = 200, start = true) {
      emit('after_provider_response', { status });
      if (start) emit('message_start', { message: { role: 'assistant' } });
    },
    action() {
      emit('tool_call', { toolName: 'write', toolCallId: 'write-call', input: { content: 'private artifact' } });
    },
    result(stopReason = 'stop') {
      emit('agent_end', { messages: [{ role: 'assistant', stopReason }] });
      assert.doesNotMatch(JSON.stringify(logs), /Full skill body|private artifact/);
      assert.equal(logs.at(-1).traceId, 'trace');
      return logs.at(-1).status;
    },
  };
}

for (const [name, simulate, expected] of [
  ['full tool result on the matching accepted request before action', s => { s.read(); s.request(); s.response(); s.action(); }, 'on_time'],
  ['full tool result after action', s => { s.action(); s.read(); s.request(); s.response(); }, 'late'],
  ['explicit read failure', s => { s.read(true); s.action(); }, 'failed'],
  ['normal end without read', s => { s.action(); }, 'unread'],
  ['no observed action', s => { s.read(); s.request(); s.response(); }, 'unknown'],
  ['truncated provider payload', s => { s.read(); s.request(body.slice(0, -1)); s.response(); s.action(); }, 'unknown'],
  ['provider tool call ID differs', s => { s.read(); s.request(body, 'different'); s.response(); s.action(); }, 'unknown'],
  ['HTTP success without a response start', s => { s.read(); s.request(); s.response(200, false); s.action(); }, 'unknown'],
  ['provider request rejected', s => { s.read(); s.request(); s.response(429, false); s.action(); }, 'unknown'],
]) {
  test(name, () => { const s = session(); simulate(s); assert.equal(s.result(), expected); });
}

test('aborted run cannot establish successful delivery', () => {
  const s = session();
  s.read(); s.request(); s.response(); s.action();
  assert.equal(s.result('aborted'), 'unknown');
});
