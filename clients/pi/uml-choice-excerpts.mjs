// Opt-in evidence for the fixed TEST B diagnostic; neither a classifier nor a verdict.
const umlType = /(?:시퀀스|순차|클래스|상태(?:\s*기계)?|활동|컴포넌트|배치|유스케이스|sequence|class|state|activity|component|deployment|use[- ]case)\s*(?:다이어그램|diagram)|\b(?:sequenceDiagram|classDiagram|stateDiagram(?:-v2)?|activityDiagram)\b/iu;
const rationale = /이유|기준|적합|때문|보여\s*주|초점|because|reason|criterion|rather than/iu;
const sensitive = /authorization|bearer|password|credential|secret|token|api[ _-]?key|비밀번호|인증|토큰|https?:\/\/|@|(?:^|\s)[~/]|\b[\da-f]{8}-[\da-f-]{27,}\b|\d{3,}|[\w-]{24,}/iu;

export function umlChoiceExcerpts(message) {
  if (message?.role !== 'assistant' || ['error', 'aborted'].includes(message.stopReason)) return [];
  const excerpts = [];
  for (const part of message.content ?? []) {
    if (part.type !== 'text' || typeof part.text !== 'string' || !umlType.test(part.text)) continue;
    const lines = part.text.split(/\r?\n/u).map(line => line.trim());
    for (const [i, line] of lines.entries()) {
      if (!umlType.test(line) && !(rationale.test(line) && lines.slice(Math.max(0, i - 2), i + 3).some(s => umlType.test(s)))) continue;
      // Skip unsafe or long lines intact; truncation could hide a qualifier or expose part of a secret.
      if (line.length > 220 || sensitive.test(line)) continue;
      if (!excerpts.includes(line)) excerpts.push(line);
      if (excerpts.length === 6) return excerpts;
    }
  }
  return excerpts;
}
