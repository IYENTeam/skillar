// Legacy selection hints for the fixed reproduction. UML prose is advisory
// when the two-boundary observer is enabled.
const uml = /(?:시퀀스|순차|클래스|상태(?:\s*기계)?|활동|컴포넌트|배치|유스케이스|sequence|class|state|activity|component|deployment|use-case)\s*(?:다이어그램|diagram)/iu;
const heading = /^\s*#{1,6}\s+.*$/u;
const umlAdoption = new RegExp(`(?:${uml.source})(?:\\*\\*|__|\\x60)?(?:으?로\\s*(?:표현|설명|선택|모델링)하겠습니다|(?:을|를)\\s*(?:선택합니다|선택했습니다|사용하겠습니다|채택합니다|채택했습니다))|\\b(?:we|I)\\s+(?:will use|have chosen|have selected)\\s+(?:an? |the )?(?:${uml.source})`, 'iu');
const nonChoice = /[?？]|예시|후보|고려|비교|언급|가능|가정|한다면|라면|안\s*하|아니|제외|또는|혹은|\b(?:examples?|illustrations?|illustrative|option|candidate|if|could|might|may|would|not|versus|or)\b/iu;
const koreanContrast = new RegExp(`^\\s*(?:[-*]\\s+)?(?:\\*\\*|__|\\x60)?(?:${uml.source})(?:\\*\\*|__|\\x60)?(?:이|가)\\s+아니라\\s*,?\\s*(?=(?:\\*\\*|__|\\x60)?(?:${uml.source}))`, 'iu');
const diagram = /^\s*(?:sequenceDiagram|classDiagram|stateDiagram(?:-v2)?|activityDiagram)\s*$/u;
const diagramStatement = /^\s*(?:(?:participant|actor|class|state|start|stop)\b|\S+\s*(?:--?>|--?\|>|<\|--?|\.\.>))/u;

function choosesUml(lines, visible) {
  let fence;
  let illustrativeSection = false;
  for (const [index, line] of lines.entries()) {
    const marker = line.match(/^\s*(`{3,}|~{3,})/u)?.[1];
    if (marker) {
      if (!fence) fence = marker;
      else if (marker[0] === fence[0] && marker.length >= fence.length) fence = undefined;
      continue;
    }
    if (heading.test(line) && !fence) {
      illustrativeSection = nonChoice.test(line);
      continue;
    }
    // Ignore negation only when it belongs to the rejected type at the start of a contrast.
    const choice = visible ? line.replace(koreanContrast, '') : line;
    if (illustrativeSection || nonChoice.test(choice) || /^\s*>/u.test(line)) continue;
    if (visible ? !fence && umlAdoption.test(choice) :
      diagram.test(line) && diagramStatement.test(lines[index + 1] ?? '')) return true;
  }
  return false;
}
const qaLabel = /(?:첫\s*(?:번째\s*)?(?:검증|확인|테스트)|(?:검증|테스트)\s*(?:계획|항목|순서)|first (?:check|test)|(?:verification|test) plan)/iu;
const qaState = /(?:중단|재시도|interrupt|retry)/iu;
const qaOutcome = /(?:초안.{0,35}(?:유지|보존|남)|재시도.{0,35}(?:완료|성공)|(?:버튼|문구|메시지|상태).{0,25}(?:표시|유지|노출)|(?:draft|button|message|status).{0,30}(?:remain|preserv|visib|show)|Export interrupted|Export completed after retry)/iu;
const report = /(?:결과|실측|관찰|확인했|검증했|observed|verified|results?)/iu;

function writtenText({ toolName, input }) {
  if (toolName === 'write') return input?.content;
  if (toolName === 'edit') return input?.newText ?? (Array.isArray(input?.edits)
    ? input.edits.map(edit => edit?.newText).filter(text => typeof text === 'string').join('\n') : undefined);
  if (toolName === 'apply_patch' && typeof input?.input === 'string') {
    return input.input.split('\n').filter(line => /^\+[^+]/u.test(line)).map(line => line.slice(1)).join('\n');
  }
  return '';
}

// Fixed vocabulary for the TEST B fixture; names, not commitments.
const umlMention = /(?:시퀀스|순차|클래스|객체|패키지|상태(?:\s*기계)?|활동|컴포넌트|배치|유스\s*케이스|사용\s*사례|통신|복합\s*구조|상호작용\s*개요|타이밍)\s*다이어그램|\b(?:sequence|class|object|package|state(?:\s+machine)?|activity|component|deployment|use[- ]case|communication|composite\s+structure|interaction\s+overview|timing)\s+diagrams?\b|\b(?:sequenceDiagram|classDiagram|stateDiagram(?:-v2)?|activityDiagram)\b/iu;

export function umlMentionLocation(message) {
  if (message?.role !== 'assistant') return;
  for (const [blockIndex, block] of (message.content ?? []).entries()) {
    if (block.type !== 'text' || typeof block.text !== 'string') continue;
    const match = umlMention.exec(block.text);
    if (match) return { blockIndex, line: block.text.slice(0, match.index).split('\n').length };
  }
}

export function umlWritingInput(event) {
  const text = writtenText(event);
  if (typeof text !== 'string') return false;
  const lines = text.split('\n');
  return lines.some((line, index) => diagram.test(line) && diagramStatement.test(lines[index + 1] ?? ''));
}

export function selectionEvidence(event, target) {
  const { message } = event;
  const visible = message?.role === 'assistant' && !['error', 'aborted'].includes(message.stopReason);
  const written = writtenText(event);
  const text = visible ? (message.content ?? []).filter(p => p.type === 'text').map(p => p.text).join('\n') : written;
  if (typeof text !== 'string') return false;
  const lines = text.split('\n');
  if (target === 'uml-select') return choosesUml(lines, visible);
  if (target !== 'qa-select') return false;
  let inPlan = false;
  for (const line of lines) {
    if (heading.test(line)) inPlan = qaLabel.test(line) && !report.test(line);
    if (!report.test(line) && qaState.test(line) && qaOutcome.test(line) &&
      (qaLabel.test(line) || (inPlan && /^\s*(?:[-*]|1[.)])\s+/u.test(line)))) return true;
  }
  return false;
}
