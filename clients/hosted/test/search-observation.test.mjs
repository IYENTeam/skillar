import assert from 'node:assert/strict';
import { test } from 'node:test';
import { classifySearch, createSearchObservation, observedSearchRoute, searchCallKey } from '../search-observation.mjs';

const traceId = 'ffffffff-ffff-4fff-afff-ffffffffffff';
function fixture() {
  const events = [];
  const bridge = createSearchObservation({ runtime: 'pi', destination: 'https://dev.skillar.sh/mcp',
    file: 'fixture', write: event => events.push(event) });
  bridge.ready();
  return { events, bridge, received: [], routes: [], coverageComplete: true };
}

for (const kind of ['direct', 'indirect']) test(`matches ${kind} send and receive by call ID and origin by trace ID`, () => {
  const f = fixture();
  const request = { method: 'tools/call', id: 1, params: { name: 'search_skills', arguments: { query: 'fixture query' }, _meta: { existing: 1 } } };
  const outgoing = f.bridge.outbound(request);
  assert.deepEqual(outgoing.params.arguments, request.params.arguments);
  assert.equal(outgoing.params._meta.existing, 1);
  assert.equal(request.params._meta[searchCallKey], undefined);
  f.bridge.dispatch(JSON.stringify(outgoing));
  f.bridge.settle(1, { structuredContent: { trace_id: traceId } });
  f.bridge.close();
  f.routes.push(observedSearchRoute({ toolName: 'mcp_skillar_search_skills', toolCallId: 'tool',
    ...(kind === 'indirect' ? { parentToolCallId: 'eval' } : {}),
    content: [{ type: 'text', text: JSON.stringify({ trace_id: traceId, secret: 'fixture response' }) }] }));
  assert.equal(classifySearch(f), 'unknown');
  f.received.push({ callId: outgoing.params._meta[searchCallKey] });
  assert.equal(classifySearch(f), kind);
  f.received[0].callId = traceId;
  assert.equal(classifySearch(f), 'unknown');
  assert.doesNotMatch(JSON.stringify(f.events), /fixture (query|response)/);
});

test('only a healthy, closed, fully covered trace can prove no outbound search', () => {
  const f = fixture();
  assert.equal(classifySearch(f), 'unknown');
  f.bridge.close();
  assert.equal(classifySearch(f), 'not_called');
  assert.equal(classifySearch({ ...f, coverageComplete: false }), 'unknown');
  assert.equal(classifySearch({ ...f, events: f.events.slice(1) }), 'unknown');
  const pending = fixture();
  pending.bridge.outbound({ method: 'tools/call', id: 1, params: { name: 'search_skills' } });
  pending.bridge.close();
  assert.equal(classifySearch(pending), 'unknown');
});

test('without the dev pi opt-in there is no observation', () => {
  const dev = 'https://dev.skillar.sh/mcp';
  for (const [runtime, destination, file] of [['pi', dev, ''], ['pi', 'https://skillar.sh/mcp', 'fixture'], ['codex', dev, 'fixture']]) {
    assert.equal(createSearchObservation({ runtime, destination, file }), undefined);
  }
});

test('a failed write leaves the session incomplete', () => {
  const events = [];
  const bridge = createSearchObservation({ runtime: 'pi', destination: 'https://dev.skillar.sh/mcp', file: 'fixture',
    write: event => { if (event.type === 'bridge_ready') throw new Error(); events.push(event); } });
  bridge.ready();
  bridge.close();
  assert.equal(events.at(-1).gap, true);
  assert.equal(classifySearch({ events, received: [], routes: [], coverageComplete: true }), 'unknown');
});

for (const [name, args, intents] of [
  ['both', { current_task: 'PRIVATE Fixture Project', next_action: 'Choose UML type' }, { project: 'present', uml: 'present' }],
  ['missing UML', { current_task: 'PRIVATE Fixture Project' }, { project: 'present', uml: 'absent' }],
  ['unobserved', { query: 'PRIVATE Fixture Project UML' }, { project: 'unknown', uml: 'unknown' }],
]) {
  test(`classifies ${name} only on first dispatch without logging inputs`, () => {
    const rows = [];
    const bridge = createSearchObservation({ runtime: 'pi', destination: 'https://dev.skillar.sh/mcp',
      file: 'fixture', write: row => rows.push(row),
      intentConfig: JSON.stringify({ project: ['Fixture Project'], uml: ['UML'] }) });
    const request = bridge.outbound({ id: 1, method: 'tools/call', params: { name: 'search_skills', arguments: args } });
    bridge.dispatch(JSON.stringify(request));
    bridge.dispatch(JSON.stringify(request));
    const sent = rows.filter(row => row.type === 'search_sent');
    assert.equal(sent[0].callId, request.params._meta[searchCallKey]);
    assert.deepEqual(sent[0].intents, intents);
    assert.equal(sent[1].callId, sent[0].callId);
    assert.equal(sent[1].ordinal, 2);
    assert.equal(sent[1].intents, undefined);
    assert.doesNotMatch(JSON.stringify(rows), /PRIVATE|Fixture Project|Choose UML type/);
  });
}
