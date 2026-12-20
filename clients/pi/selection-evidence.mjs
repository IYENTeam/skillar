// Diagnostic evidence for the fixed three-case reproduction, not a general
// classifier. Only explicit selections count; do not infer one from tool use or stop.
const uml = /(?:시퀀스|순차|클래스|상태(?:\s*기계)?|활동|컴포넌트|배치|유스케이스|sequence|class|state|activity|component|deployment|use-case)\s*(?:다이어그램|diagram)/iu;
const heading = /^\s*#{1,6}\s+.*$/u;
const commitment = /(?:로\s*(?:표현|설명|선택|모델링)하(?:겠습니다|고|며|는)|(?:we|I) (?:will use|use)|is modeled as)/iu;
const diagram = /^\s*(?:sequenceDiagram|classDiagram|stateDiagram(?:-v2)?|activityDiagram)\b/u;
const qaLabel = /(?:첫\s*(?:번째\s*)?(?:검증|확인|테스트)|(?:검증|테스트)\s*(?:계획|항목|순서)|first (?:check|test)|(?:verification|test) plan)/iu;
const qaState = /(?:중단|재시도|interrupt|retry)/iu;
const qaOutcome = /(?:초안.{0,35}(?:유지|보존|남)|재시도.{0,35}(?:완료|성공)|(?:버튼|문구|메시지|상태).{0,25}(?:표시|유지|노출)|(?:draft|button|message|status).{0,30}(?:remain|preserv|visib|show)|Export interrupted|Export completed after retry)/iu;
const report = /(?:결과|실측|관찰|확인했|검증했|observed|verified|results?)/iu;

export function selectionEvidence(event, target) {
  const { toolName, input, message } = event;
  const visible = message?.role === 'assistant' && !['error', 'aborted'].includes(message.stopReason);
  const written = toolName === 'write' ? input?.content
    : toolName === 'edit' ? input?.newText ?? input?.edits?.map(e => e.newText).join('\n')
    : toolName === 'apply_patch' && typeof input?.input === 'string'
      ? input.input.split('\n').filter(line => /^\+[^+]/u.test(line)).map(line => line.slice(1)).join('\n') : '';
  const text = visible ? (message.content ?? []).filter(p => p.type === 'text').map(p => p.text).join('\n') : written;
  if (typeof text !== 'string') return false;
  const lines = text.split('\n');
  if (target === 'uml-select') return lines.some(line => diagram.test(line) ||
    (uml.test(line) && (heading.test(line) || commitment.test(line)) && !/[?？]|예시|후보|고려|비교|언급|example|option/iu.test(line)));
  if (target !== 'qa-select') return false;
  let inPlan = false;
  for (const line of lines) {
    if (heading.test(line)) inPlan = qaLabel.test(line) && !report.test(line);
    if (!report.test(line) && qaState.test(line) && qaOutcome.test(line) &&
      (qaLabel.test(line) || (inPlan && /^\s*(?:[-*]|1[.)])\s+/u.test(line)))) return true;
  }
  return false;
}
