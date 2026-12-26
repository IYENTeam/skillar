import assert from 'node:assert/strict';
import test from 'node:test';
import { attachReadObservation } from './session-observation.mjs';

const candidates = '컴포넌트 다이어그램과 시퀀스 다이어그램은 후보입니다. 아직 확정하지 않았습니다.';
const choice = '호출 흐름은 시퀀스 다이어그램으로 표현하겠습니다.';
const reason = '이유: 참여자 사이의 메시지 순서를 보여 주기 위해서입니다.';

function observe(messages, enabled) {
  const handlers = new Map(), rows = [];
  attachReadObservation({ on: (name, fn) => handlers.set(name, fn) }, {
    runId: 'synthetic', expected: [], actionSteps: () => [], captureUmlChoiceExcerpts: enabled,
    write: row => rows.push({ eventId: rows.length, ts: 100 + rows.length, ...row }),
  });
  handlers.get('before_agent_start')();
  for (const [stopReason, text] of messages) {
    handlers.get('message_end')({ message: { role: 'assistant', stopReason, content: [
      { type: 'thinking', thinking: '시퀀스 다이어그램 [not visible]' }, { type: 'text', text },
    ] } });
  }
  return rows.filter(row => row.type === 'uml_choice_message');
}

test('preserves candidate qualifiers and records the actual commitment and reason on a later event', () => {
  const messages = [['toolUse', `검토 중입니다.\n${candidates}`], ['stop', `분석 결과입니다.\n${choice}\n${reason}\n이상입니다.`]];
  const [first, final] = observe(messages, true);
  assert.deepEqual(first.excerpts, [candidates]);
  assert.deepEqual(final.excerpts, [choice, reason]);
  assert.ok(first.eventId < final.eventId && first.ts < final.ts);
  assert.deepEqual(observe(messages), []);
});

test('does not persist diagnostic secrets, thinking, overlong lines or aborted output', () => {
  const [visible, aborted] = observe([
    ['stop', `분석 결과입니다.\n${choice}\n이유: Authorization: Bearer sample-only\n시퀀스 다이어그램 ${'가'.repeat(221)}`],
    ['aborted', choice],
  ], true);
  assert.deepEqual(visible.excerpts, [choice]);
  assert.deepEqual(aborted.excerpts, []);
});
