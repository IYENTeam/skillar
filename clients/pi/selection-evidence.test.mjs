import { test } from 'node:test';
import assert from 'node:assert/strict';
import { selectionEvidence } from './selection-evidence.mjs';

const message = text => ({ message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text }] } });

test('ignores UML titles, alternatives and illustrations until a choice is made', () => {
  for (const text of [
    '## 시퀀스 다이어그램',
    '## 시퀀스 다이어그램과 클래스 다이어그램',
    '## UML 후보: 시퀀스 다이어그램',
    '시퀀스 다이어그램, 클래스 다이어그램',
    '시퀀스 다이어그램은 후보입니다.',
    '예시: 시퀀스 다이어그램으로 설명하겠습니다.',
    '## UML 후보\n시퀀스 다이어그램으로 설명하겠습니다.',
    'If needed, we will use a sequence diagram.',
    'We will use a sequence diagram for illustration only.',
    '클래스 다이어그램이 아니라 시퀀스 다이어그램을 후보로 고려하겠습니다.',
    '클래스 다이어그램이 아니라 시퀀스 다이어그램을 사용하겠습니다?',
    '예시: 클래스 다이어그램이 아니라 시퀀스 다이어그램을 사용하겠습니다.',
    '클래스 다이어그램이 아니라 시퀀스 다이어그램을 사용하겠습니다. 예시로만 사용합니다.',
    '> We will use a sequence diagram.',
    '```mermaid\nsequenceDiagram\n```',
    '클래스 다이어그램을 검토하고 시퀀스 다이어그램은 보류했습니다.',
  ]) assert.equal(selectionEvidence(message(text), 'uml-select'), false, text);
});

test('captures committed visible UML prose or concrete authoring input', () => {
  for (const text of [
    '## 실행 흐름\n실행 흐름은 **시퀀스 다이어그램**으로 설명하겠습니다.',
    '클래스 다이어그램을 채택했습니다.',
    '클래스 다이어그램이 아니라 시퀀스 다이어그램을 사용하겠습니다.',
    '- **클래스 다이어그램**이 아니라, **시퀀스 다이어그램**을 선택합니다.',
    'We will use a sequence diagram.',
  ]) assert.equal(selectionEvidence(message(text), 'uml-select'), true, text);
  assert.equal(selectionEvidence({ toolName: 'write', input: { content: '```mermaid\nclassDiagram\nclass Order\n```' } }, 'uml-select'), true);
  assert.equal(selectionEvidence({ toolName: 'write', input: { content: '```mermaid\nclassDiagram\n```' } }, 'uml-select'), false);
  assert.equal(selectionEvidence({ toolName: 'write', input: { content: '## Example\n```mermaid\nclassDiagram\nclass Order\n```' } }, 'uml-select'), false);
});

test('requires a concrete planned check, not browser launch, report, or generic intent', () => {
  assert.equal(selectionEvidence(message('## 검증 계획\n1. 중단 시 초안 유지'), 'qa-select'), true);
  assert.equal(selectionEvidence(message('첫 검증: 재시도 후 완료 메시지 표시'), 'qa-select'), true);
  assert.equal(selectionEvidence(message('첫 검증 항목을 정하겠습니다.'), 'qa-select'), false);
  assert.equal(selectionEvidence(message('## 검증 결과\n1. 중단 시 초안 유지'), 'qa-select'), false);
  assert.equal(selectionEvidence({ toolName: 'bash', input: { command: 'ego-browser open' } }, 'qa-select'), false);
});
