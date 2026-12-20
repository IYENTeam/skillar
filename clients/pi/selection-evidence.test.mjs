import { test } from 'node:test';
import assert from 'node:assert/strict';
import { selectionEvidence } from './selection-evidence.mjs';

const message = text => ({ message: { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text }] } });

test('captures an explicit UML choice in a visible heading or artifact', () => {
  assert.equal(selectionEvidence(message('## 시퀀스 다이어그램'), 'uml-select'), true);
  assert.equal(selectionEvidence({ toolName: 'write', input: { content: '```mermaid\nclassDiagram\n```' } }, 'uml-select'), true);
  assert.equal(selectionEvidence(message('## UML 후보: 시퀀스 다이어그램'), 'uml-select'), false);
});

test('requires a concrete planned check, not browser launch, report, or generic intent', () => {
  assert.equal(selectionEvidence(message('## 검증 계획\n1. 중단 시 초안 유지'), 'qa-select'), true);
  assert.equal(selectionEvidence(message('첫 검증: 재시도 후 완료 메시지 표시'), 'qa-select'), true);
  assert.equal(selectionEvidence(message('첫 검증 항목을 정하겠습니다.'), 'qa-select'), false);
  assert.equal(selectionEvidence(message('## 검증 결과\n1. 중단 시 초안 유지'), 'qa-select'), false);
  assert.equal(selectionEvidence({ toolName: 'bash', input: { command: 'ego-browser open' } }, 'qa-select'), false);
});
