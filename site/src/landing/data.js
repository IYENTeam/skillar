// Swap a tool's picture or name here; `icon: null` shows the name on the tile instead.
export const AGENTS = {
  claude: { name: 'Claude Code', icon: '/home/agents/claude.svg' },
  codex: { name: 'Codex', icon: '/home/agents/codex.svg' },
  cursor: { name: 'Cursor', icon: '/home/agents/cursor.svg' },
  gemini: { name: 'Gemini CLI', icon: '/home/agents/gemini.svg' },
  openclaw: { name: 'OpenClaw', icon: '/home/agents/openclaw.svg' },
}
export const SKILLS = {
  frontend: { name: 'frontend-design', desc: '웹 인터페이스 설계와 구현' },
  pr: { name: 'pr-summary', desc: 'PR 변경 내용 요약' },
  review: { name: 'code-review', desc: '코드 변경 사항 검토' },
  git: { name: 'git-workflow', desc: '브랜치와 커밋 관리' },
  docs: { name: 'api-docs', desc: 'API 문서 작성' },
}
export const AG = Object.keys(AGENTS)
export const SK = Object.keys(SKILLS)
export const ASK = 'PR 변경 내용을 정리해 줘.'
export const ENDPOINT = 'https://skillar.sh/mcp'
// the first screen: left and right each start a request every 2s, one second apart
export const JOBS = [
  { who: 'claude', skill: 'pr', ask: ASK },
  { who: 'codex', skill: 'pr', ask: 'PR 설명을 써 줘.' },
  { who: 'cursor', skill: 'review', ask: '이 코드 리뷰해 줘.' },
  { who: 'gemini', skill: 'review', ask: '고칠 데 있는지 봐 줘.' },
  { who: 'claude', skill: 'git', ask: '작업별로 커밋 나눠 줘.' },
  { who: 'codex', skill: 'docs', ask: 'API 문서 써 줘.' },
  { who: 'openclaw', skill: 'git', ask: '브랜치 정리해 줘.' },
  { who: 'gemini', skill: 'frontend', ask: '로그인 화면 만들어 줘.' },
  { who: 'claude', skill: 'frontend', ask: '이 화면 간격 맞춰 줘.' },
  { who: 'codex', skill: 'review', ask: '머지해도 되는지 봐 줘.' },
  { who: 'cursor', skill: 'docs', ask: '이 함수 설명 달아 줘.' },
  { who: 'gemini', skill: 'pr', ask: '이번 PR 요약해 줘.' },
]
