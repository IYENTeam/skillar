import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import * as zlib from 'node:zlib';
import { attachReadObservation } from './session-observation.mjs';

const body = '# Full skill body\n';
const uri = 'skill://private/fixture/version/SKILL.md';
const digest = createHash('sha256').update(body).digest('hex');
const searchTool = 'mcp_skillar_search_skills';
const readTool = 'mcp_read_resource';

function session(options = {}) {
  const handlers = new Map(), logs = [];
  attachReadObservation({ on: (name, fn) => handlers.set(name, fn) }, {
    runId: 'fixture', expected: [{ uri, digest, stepId: 'write' }], write: item => logs.push(item),
    actionSteps: event => event.toolName === 'write' ? ['write'] : [],
    ...options,
  });
  const emit = (type, detail = {}) => handlers.get(type)({ type, ...detail });
  emit('before_agent_start');
  const search = (text = '{"trace_id":"trace"}') => {
    emit('tool_call', { toolName: searchTool, toolCallId: 'search-call' });
    emit('tool_result', { toolCallId: 'search-call', content: [{ type: 'text', text }] });
  };
  if (!options.captureSearchLink) search();
  return {
    logs, search, emit,
    read(failed = false, toolCallId = 'skill-call') {
      emit('tool_call', { toolName: readTool, toolCallId, input: { server: options.readServer ?? 'skillar', uri } });
      emit('tool_result', { toolCallId, isError: failed, content: [{ type: 'text', text: body }] });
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

const endpoint = 'https://chatgpt.com/backend-api/codex/responses';
const created = 'event: response.created\r\ndata: {"type":"response.created","response":{"id":"resp_fixture"}}\r\n\r\n';
const output = (text = body, call_id = 'skill-call') => ({ type: 'function_call_output', call_id, output: text });
const post = (...input) => fetch(endpoint, { method: 'POST', body: JSON.stringify({ stream: true, input }) });

function sse(text = created, status = 200, url = endpoint, contentType = 'text/event-stream') {
  const chunks = [text.slice(0, 27), text.slice(27)];
  const response = new Response(new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(new TextEncoder().encode(chunk));
      controller.close();
    },
  }), { status, headers: contentType === null ? {} : { 'content-type': contentType } });
  return Object.defineProperty(response, 'url', { value: url });
}

function responsesTest(name, scenario) {
  test(`Responses: ${name}`, async () => {
    const original = globalThis.fetch;
    try { await scenario(); } finally { globalThis.fetch = original; }
  });
}

for (const [name, input, reply, status] of [
  ['split SSE start and composite tool ID', [output()], () => sse(), 'on_time'],
  ['wrong call ID', [output(body, 'different')], () => sse(), 'unknown'],
  ['truncated body', [output(body.slice(0, -1))], () => sse(), 'unknown'],
  ['repeated output for the same call', [output(), output('different')], () => sse(), 'unknown'],
  ['missing start', [output()], () => sse(': ping\n\n'), 'unknown'],
  ['error before start', [output()], () => sse('data: {"type":"error"}\n\n' + created), 'unknown'],
  ['failed attempt', [output()], () => sse(created, 429), 'unknown'],
  ['different response endpoint', [output()], () => sse(created, 200, 'https://other.example/responses'), 'unknown'],
]) responsesTest(name, async () => {
  globalThis.fetch = async () => reply();
  const original = globalThis.fetch;
  const s = session({ responsesEndpoint: endpoint, readServer: 'skillar-dev' });
  s.read(false, 'skill-call|fc_item');
  s.request(); s.response(); // Legacy assistant lifecycle is not proof in Responses mode.
  const res = await post(...input);
  assert.equal(await res.text(), await reply().text());
  s.action();
  assert.equal(s.result(), status);
  assert.equal(globalThis.fetch, original);
  if (status === 'on_time') {
    assert.equal(s.logs.find(event => event.type === 'delivered').requestId, 1);
  }
});

for (const [name, makeWire, text, contentType, expected] of [
  ['ArrayBuffer and headerless SSE', bytes => bytes.buffer, ': ping\r\n\r\n' + created, null, 'on_time'],
  ['offset Uint8Array and headerless SSE', bytes => {
    const padded = new Uint8Array(bytes.length + 2).fill(0xff);
    padded.set(bytes, 1);
    return padded.subarray(1, -1);
  }, created, null, 'on_time'],
  ['headerless JSON', bytes => bytes.buffer, '{"type":"response.created","response":{"id":"resp_fixture"}}', null, 'unknown'],
  ['headerless non-SSE prefix', bytes => bytes.buffer, 'not an event\n' + created, null, 'unknown'],
  ['headerless incomplete frame', bytes => bytes.buffer, created.slice(0, -2), null, 'unknown'],
  ['headerless error before start', bytes => bytes.buffer, 'data: {"type":"error"}\n\n' + created, null, 'unknown'],
  ['explicit non-SSE content type', bytes => bytes.buffer, created, 'application/json', 'unknown'],
  ['invalid UTF-8', bytes => { bytes[0] = 0xff; return bytes; }, created, null, 'unknown'],
]) responsesTest(name, async () => {
  const wire = makeWire(new TextEncoder().encode(JSON.stringify({ stream: true, input: [output()] })));
  globalThis.fetch = async (_url, init) => {
    assert.equal(init.body, wire);
    return sse(text, 200, endpoint, contentType);
  };
  const s = session({ responsesEndpoint: endpoint });
  s.read();
  const response = await fetch(endpoint, { method: 'POST', body: wire });
  assert.equal(response.headers.get('content-type'), contentType);
  assert.equal(await response.text(), text);
  s.action();
  assert.equal(s.result(), expected);
  assert.deepEqual(s.logs.filter(event => event.type === 'delivered').map(event => event.requestId),
    expected === 'on_time' ? [1] : []);
});

const compressedPayload = text => zlib.zstdCompressSync(JSON.stringify({ stream: true, input: [output(text)] }));

for (const [name, headers, makeWire, expected] of [
  ['zstd ArrayBuffer', { 'Content-Encoding': 'zstd' }, () => Uint8Array.from(compressedPayload()).buffer, 'on_time'],
  ['zstd offset Uint8Array', new Headers({ 'Content-Encoding': 'ZSTD' }), () => {
    const frame = compressedPayload();
    const padded = new Uint8Array(frame.length + 2).fill(0xff);
    padded.set(frame, 1);
    return padded.subarray(1, -1);
  }, 'on_time'],
  ['zstd truncated frame', [['Content-Encoding', 'zstd']], () => compressedPayload().subarray(0, -1), 'unknown'],
  ['zstd incomplete skill body', { 'Content-Encoding': 'zstd' }, () => compressedPayload(body.slice(0, -1)), 'unknown'],
  ['zstd output exceeds limit', { 'Content-Encoding': 'zstd' }, () =>
    zlib.zstdCompressSync(JSON.stringify({ stream: true, input: [output()], padding: 'x'.repeat(16 * 1024 * 1024) })), 'unknown'],
  ['unannounced zstd frame', {}, () => compressedPayload(), 'unknown'],
  ['unsupported encoding', { 'Content-Encoding': 'gzip' }, () => new TextEncoder().encode(
    JSON.stringify({ stream: true, input: [output()] })), 'unknown'],
]) responsesTest(name, async () => {
  const wire = makeWire();
  const init = { method: 'POST', headers, body: wire };
  globalThis.fetch = async (_url, forwarded) => {
    assert.equal(forwarded, init);
    return sse(created, 200, endpoint, null);
  };
  const s = session({ responsesEndpoint: endpoint });
  s.read();
  assert.equal(await (await fetch(endpoint, init)).text(), created);
  s.action();
  assert.equal(s.result(), expected);
  assert.deepEqual(s.logs.filter(event => event.type === 'delivered').map(event => event.requestId),
    expected === 'on_time' ? [1] : []);
});

responsesTest('a concurrent response cannot verify the failed matching attempt', async () => {
  let reject;
  globalThis.fetch = async (_url, { body: wire }) => {
    if (JSON.parse(wire).input.length) return new Promise((_, fail) => { reject = fail; });
    return sse();
  };
  const s = session({ responsesEndpoint: endpoint });
  s.read();
  const first = assert.rejects(post(output()), /failed attempt/);
  await (await post()).text();
  reject(new Error('failed attempt'));
  await first;
  s.action();
  assert.equal(s.result(), 'unknown');
});

responsesTest('matching retry counts at its own start, after the action', async () => {
  let attempt = 0;
  globalThis.fetch = async () => ++attempt === 1 ? sse(created, 429) : sse();
  const s = session({ responsesEndpoint: endpoint });
  s.read();
  await (await post(output())).text();
  s.action();
  await (await post(output())).text();
  assert.equal(s.result(), 'late');
  assert.deepEqual(s.logs.filter(event => event.type === 'delivered').map(event => event.requestId), [2]);
});

test('search observer retains only the pinned v1 read plan projection for a session', () => {
  const handlers = new Map(), logs = [];
  attachReadObservation({ on: (name, fn) => handlers.set(name, fn) }, {
    runId: 'rc3', expected: [], write: item => logs.push(item), actionSteps: () => [],
  });
  const ref = { uri, digest };
  const plan = { step_id: 'qa', before_action: 'Choose first check', required: [ref] };
  const result = { trace_id: 'trace-rc3', discovery: { version: 1, read_plan: [{
    ...plan, required: [{ ...ref, body }], unrelated: 'not recorded',
  }] } };
  handlers.get('before_agent_start')({});
  handlers.get('tool_call')({ toolName: searchTool, toolCallId: 'c' });
  handlers.get('tool_result')({ toolCallId: 'c', content: ['noise', JSON.stringify(result), JSON.stringify(result)]
    .map(text => ({ type: 'text', text })) });
  assert.deepEqual(logs, [{ runId: 'rc3', seq: 0, type: 'search', traceId: 'trace-rc3', readPlan: [plan] }]);
});

for (const mode of ['matched', 'wrong-call-id', 'no-search-hook', 'no-response-start']) {
  responsesTest(`same-run search delivery and UML choice: ${mode}`, async () => {
    globalThis.fetch = async () => sse(mode === 'no-response-start' ? ': ping\n\n' : created);
    const s = session({ responsesEndpoint: endpoint, captureSearchLink: true, captureUmlChoiceExcerpts: true });
    const ref = { uri, digest };
    const text = JSON.stringify({ trace_id: 'trace', discovery: { version: 1, read_plan: [
      { step_id: 'write', before_action: 'Choose a UML type', required: [ref] },
    ] }, required_bodies: [{ ...ref, text: body }] });
    const message = (text, stopReason) => s.emit('message_end', { message: {
      role: 'assistant', stopReason, content: [{ type: 'text', text }],
    } });
    const candidate = '시퀀스 다이어그램은 후보입니다. 아직 확정하지 않았습니다.';
    const choice = '실행 흐름은 시퀀스 다이어그램으로 설명하겠습니다.';
    const reason = '이유: 참여자 사이의 메시지 순서를 보여 주기 위해서입니다.';
    message(candidate, 'toolUse');
    if (mode !== 'no-search-hook') s.search(text);
    await (await post(output(text, mode === 'wrong-call-id' ? 'unrelated-call' : 'search-call'))).text();
    message(`${choice}\n${reason}`, 'stop');
    s.emit('agent_end', { messages: [{ role: 'assistant', stopReason: 'stop' }] });

    const choices = s.logs.filter(row => row.type === 'uml_choice_message');
    assert.deepEqual(choices.map(row => row.excerpts), [[candidate], [choice, reason]]);
    assert.ok(s.logs.every(row => row.runId === 'fixture'));
    const delivered = s.logs.filter(row => row.type === 'inline_delivered');
    const stages = s.logs.filter(row => row.type === 'search_link').map(row => row.stage);
    if (mode === 'matched') {
      assert.equal(delivered.length, 1);
      assert.equal(delivered[0].requestId, 1);
      assert.equal(delivered[0].uri, uri);
      assert.ok(s.logs.indexOf(delivered[0]) < s.logs.indexOf(choices[1]));
    } else assert.deepEqual(delivered, []);
    assert.deepEqual(stages, mode === 'no-search-hook' ? ['tool_call_not_observed'] :
      ['tool_called', 'tool_returned', mode === 'wrong-call-id' ? 'request_not_matched' : 'request_matched']);
    assert.doesNotMatch(JSON.stringify(s.logs), /Full skill body/);
  });
}

const reviewMessages = [
  ['rc5 adoption', '컴포넌트 다이어그램으로 구성 요소와 책임을, 시퀀스 다이어그램으로 주요 기능의 호출 순서와 실패 처리를 설명하겠습니다.'],
  ['multiline illustration', 'We will use a sequence diagram.\nThis is for illustration only.'],
  ['contrast adoption', '클래스 다이어그램이 아니라 시퀀스 다이어그램을 사용하겠습니다.'],
];

for (const [name, message, order, status, evidence] of [
  ...reviewMessages.flatMap(([label, text]) => [
    [`${label}: mention before body`, text, ['mention', 'full', 'write'], 'needs_review', 'full_body'],
    [`${label}: body before mention`, text, ['full', 'mention', 'write'], 'on_time', 'full_body'],
  ]),
  ['heading before body', '## 시퀀스 다이어그램과 클래스 다이어그램', ['mention', 'full'], 'needs_review', 'full_body'],
  ['write before body, no mention', '', ['write', 'full'], 'late', 'full_body'],
  ['write before body, mention later', reviewMessages[1][1], ['write', 'full', 'mention'], 'late', 'full_body'],
  ['body but no observable boundary', '', ['full'], 'unknown', 'full_body'],
  ['neither writing nor body', reviewMessages[0][1], ['mention'], 'unknown', 'unobserved'],
  ['truncated body', reviewMessages[1][1], ['cut', 'mention', 'write'], 'unknown', 'no_verified_full_body'],
  ['no body in search result', reviewMessages[2][1], ['not-in-search', 'mention', 'write'], 'unread', 'no_verified_full_body'],
  ['no observed response start', reviewMessages[0][1], ['not-observed', 'mention', 'write'], 'unknown', 'unobserved'],
]) {
  responsesTest(`masked UML bounds: ${name}`, async () => {
    globalThis.fetch = async () => sse(order.includes('not-observed') ? ': ping\n\n' : created);
    const ref = { uri, digest };
    const s = session({ responsesEndpoint: endpoint, captureSearchLink: true, captureRequestCoverage: true,
      umlSelectionBounds: true, captureUmlChoiceExcerpts: true,
      actionSteps: () => ['uml-select'], // A legacy matcher cannot set the hard boundary.
      expected: [{ ...ref, axisId: 'uml', stepId: 'uml-select' }] });
    const text = JSON.stringify({ trace_id: 'trace', discovery: { version: 1,
      axes: [{ id: 'uml', candidates: [ref] }], read_plan: [
        { step_id: 'step-3', before_action: 'PRIVATE ACTION', required: [ref] },
      ] }, ...(!order.includes('not-in-search') && { required_bodies: [{ ...ref, text: body }] }) });
    s.search(text);
    const visible = (content, role = 'assistant') => s.emit('message_end', { message: {
      role, stopReason: 'toolUse', content,
    } });
    visible([{ type: 'text', text: 'class diagram' }], 'user');
    visible([{ type: 'thinking', thinking: 'class diagram' }, { type: 'text', text: 'Checking sources.' }]);
    for (const stage of order) {
      if (stage === 'mention') {
        visible([{ type: 'thinking', thinking: 'state diagram' }, { type: 'text', text: 'Intro\n' + message }]);
      } else if (stage === 'write') {
        s.emit('tool_call', { toolName: 'write', input: { content: 'sequenceDiagram\nAlice->>Bob: PRIVATE DIAGRAM' } });
      } else {
        await (await post(output(stage === 'cut' ? text.slice(0, -1) : text, 'search-call'))).text();
      }
    }
    assert.equal(s.result(), status);
    assert.equal(s.logs.at(-1).requestEvidence, evidence);
    const search = s.logs.find(row => row.type === 'search');
    assert.deepEqual(search.coverage, [{ ...ref, axis: 'present', candidate: 'present' }]);
    assert.deepEqual(search.readPlan, [{ step_id: 'step-3', required: [ref] }]);
    assert.equal(search.toolCallId, 'search-call');
    const mentions = s.logs.filter(row => row.type === 'uml_mention');
    assert.equal(mentions.length, Number(order.includes('mention')));
    if (mentions.length) {
      const { assistantMessage, blockIndex, line, atMs, adoptionHint } = mentions[0];
      assert.deepEqual({ assistantMessage, blockIndex, line }, { assistantMessage: 2, blockIndex: 1, line: 2 });
      assert.ok(Number.isSafeInteger(atMs));
      assert.equal(typeof adoptionHint, 'boolean');
    }
    assert.equal(s.logs.filter(row => row.type === 'action').length, Number(order.includes('write')));
    if (evidence === 'full_body') {
      const model = s.logs.find(row => row.type === 'model_request_observed');
      const delivery = s.logs.find(row => row.type === 'inline_delivered');
      assert.equal(model.traceId, search.traceId);
      assert.equal(model.requestId, delivery.requestId);
      assert.equal(delivery.toolCallId, search.toolCallId);
    }
    const logged = JSON.stringify(s.logs);
    assert.doesNotMatch(logged, /PRIVATE ACTION|PRIVATE DIAGRAM|uml_choice_message|Checking sources/);
    if (message) for (const line of message.split('\n')) assert.ok(!logged.includes(line));
  });
}
