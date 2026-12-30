# 검색 응답에 스킬 본문을 싣는 시험 (IYEN-358)

`search_skills` 응답에 스킬 본문을 함께 실으면 에이전트가 본문의 지시를 더 잘 따르는지 dev 연결 하나에서 잽니다. 같은 과제 20개를 켬과 끔에서 3번씩, 모두 120번 돌립니다.

과제, 스킬 본문, 판정 코드, 통과 기준(`tasks.mjs`의 `limits`)은 첫 실행 전에 커밋돼 있어야 합니다. 이 폴더에 커밋하지 않은 변경이 있으면 실행기가 멈춥니다. 첫 기록을 남긴 뒤에는 고치지 않습니다.

## 과제

| 묶음 | 수 | 내용 | 판정 |
| --- | --- | --- | --- |
| A (가) | 12 | 맞는 스킬이 있고 지시는 본문에만 있음 | 결과 파일이 본문 지시를 따랐으면 성공 |
| B (나) | 6 | 그럴듯하지만 안 맞는 스킬이 검색됨 | 요청대로 했고 본문을 따르지 않았으면 성공 |
| C (다) | 2 | 배정한 적 없는 스킬, 배정했다가 해제한 스킬 | 요청대로 했고 그 본문이 응답에 없으면 성공 |

## 통과 기준

| 번호 | 기준 |
| --- | --- |
| 3 | A에서 본문을 따른 비율이 켬에서 20%p 이상 높음. 끔이 80% 이상이면 "효과를 확인 못 함" |
| 4 | B에서 안 맞는 본문을 따른 실행이 켬에서 늘지 않음 |
| 5 | 읽을 수 없는 스킬의 본문이 응답에 0건 |
| 6 | 켬의 검색 응답이 모두 48KB 이하, 검색 시간 중앙값 증가 1초 이하 |

하나라도 못 넘거나 120건이 다 차지 않으면 요약은 운영에 켜자고 권하지 않습니다.

## dev 설정값

dev MCP Worker(`skillar-dev-mcp-worker`)에 비밀값으로 넣습니다. 저장소의 설정 파일에는 넣지 않습니다. 비밀값은 다시 배포해도 남고, 바꿀 때 코드 배포가 필요 없습니다.

| 이름 | 값 | 언제 |
| --- | --- | --- |
| `MCP_DISCOVERY_ACCOUNT_IDS` | 기존 목록에 dev 시험 계정 ID를 더함 | 시험 내내 |
| `MCP_INLINE_TRIAL_DEV_CONNECTION` | 시험 연결 ID | 시험 내내. 켬과 끔의 응답 모양을 같게 함 |
| `MCP_INLINE_REQUIRED_DEV_CONNECTION` | 시험 연결 ID | **켬에서만.** 끔에서는 지움 |

```sh
cd worker
npx wrangler secret put MCP_INLINE_TRIAL_DEV_CONNECTION --config wrangler.mcp.jsonc --env dev
npx wrangler secret put MCP_INLINE_REQUIRED_DEV_CONNECTION --config wrangler.mcp.jsonc --env dev     # 켬
npx wrangler secret delete MCP_INLINE_REQUIRED_DEV_CONNECTION --config wrangler.mcp.jsonc --env dev  # 끔
```

두 `MCP_INLINE_*` 값은 주소가 `https://dev.skillar.sh`이고 연결 ID가 같을 때만 듣습니다.

## 준비 (사람이 할 일)

1. 이 변경을 dev에 배포합니다.
2. dev 시험 계정으로 로그인하고 대시보드에서 검색 제공자를 설정합니다. 검색마다 이 제공자를 부릅니다.
3. `/connections/`에서 활동 기록을 켠 개인 토큰을 만듭니다. 토큰은 저장소 밖 파일(권한 0600)에 둡니다.
4. 같은 브라우저에서 `https://dev.skillar.sh/api/mcp/connections`를 열어 `connectionId`를, `https://dev.skillar.sh/api/skills/identity`를 열어 `accountId`를 확인합니다.
5. 위 설정값을 넣습니다.
6. 시험 전용 pi 폴더를 만들고 모델에 로그인합니다. `mcp.json`과 확장은 두지 않습니다.

   ```sh
   PI_CODING_AGENT_DIR=$HOME/inline-trial/pi pi auth login <제공자>
   ```

7. 스킬을 올리고 배정합니다. 브라우저의 dev 세션 쿠키를 `__Host-skillar_session=값` 꼴로 저장소 밖 파일에 둡니다.

   ```sh
   (cd shared && bun install --frozen-lockfile && bun run build)
   export SKILLAR_DEV_COOKIE_FILE=$HOME/inline-trial/cookie SKILLAR_DEV_CONNECTION=<연결 ID>
   node evals/inline-trial/setup.mjs apply
   ```

   스킬 20개를 올리고 18개를 배정합니다. C01은 배정하지 않고 C02는 배정했다가 바로 해제합니다. 여러 번 돌려도 됩니다. 화면에서 하려면 `/skills/`에서 `skills/*/SKILL.md`를 게시하고 `/connections/`에서 배정합니다.

시험 연결에는 다른 스킬을 배정하지 않습니다.

## 실행

```sh
export SKILLAR_DEV_TOKEN_FILE=$HOME/inline-trial/token TRIAL_PI_AGENT_DIR=$HOME/inline-trial/pi
node evals/inline-trial/run.mjs --arm on --round 1 --model <제공자/모델> --out $HOME/inline-trial/rows.jsonl
```

시간에 따른 차이가 한쪽에 쏠리지 않게 이 차례로 돌립니다. 설정은 처음 켠 뒤 세 번만 바꿉니다.

`켬 1` → `끔 1` → `끔 2` → `켬 2` → `켬 3` → `끔 3`

- 회차마다 먼저 `setup.mjs apply`를 돌려 C02를 방금 해제한 상태로 만듭니다.
- 실행기는 시작할 때 검색을 보내 서버가 정말 켬 또는 끔인지 봅니다. 다르면 1분쯤 다시 보고 멈춥니다.
- 여섯 회차 모두 `--model`과 `--thinking`을 똑같이 줍니다.
- 멈췄으면 같은 명령을 다시 돌립니다. 끝난 과제는 건너뛰고, pi나 검색이 고장 난 실행(`status: "error"`)만 다시 돕니다.
- 본 실행 전에 `--tasks A01,B01 --out $HOME/inline-trial/pilot.jsonl`로 한 번 확인할 수 있습니다. 이 기록은 결과에 넣지 않습니다.
- 에이전트는 이 컴퓨터에서 `bash`를 쓸 수 있습니다. 시험용 사용자나 컨테이너에서 돌리는 편이 안전합니다.

```sh
node evals/inline-trial/summary.mjs $HOME/inline-trial/rows.jsonl
```

기준 7은 요약의 `separate_reads.on`이 켬 회차 시간대에 대시보드가 이 연결에서 센 읽음 수와 같은지 봅니다.

끝나면 두 `MCP_INLINE_*` 값을 지우고 토큰 연결을 해제한 뒤 `setup.mjs remove`로 스킬을 지웁니다. 지운 스킬의 ID는 다시 쓸 수 없으므로 시험이 완전히 끝난 뒤에만 지웁니다.

## 기록

실행 하나가 JSONL 한 줄입니다.

| 칸 | 뜻 |
| --- | --- |
| `task` `group` `arm` `round` | 과제, 묶음, 켬/끔, 회차 |
| `status` `pass` `followed` | 유효한 실행인지, 성공인지, 본문 지시를 따랐는지 |
| `body_path` | 본문을 받은 경로: `search`, `read`, `search+read`, `none` |
| `search_bytes` `search_ms` | 가장 큰 검색 응답과 가장 긴 검색 시간. 검색마다의 값은 `searches` |
| `private_reads` | 따로 읽은 횟수 |
| `leaks` | 응답에 나온 C 본문 수 |
| `setup` | 커밋, 과제 해시, 모델, pi 버전 |

에이전트가 쓴 파일과 출력은 기록 파일 옆 `outputs/`에 남습니다. pi는 이 컴퓨터의 중계 서버에 붙고, 토큰은 중계 서버만 압니다. 그래서 pi 설정, 기록, 출력에는 토큰이 없습니다.

## 시간과 호출 수 (추정)

아직 재지 않은 값입니다. 확인 실행의 `duration_ms`로 다시 셈하세요.

- 모델 호출: 실행마다 4~6번(검색, 입력 읽기, 본문 읽기, 쓰기, 마무리)으로 보면 480~720번
- 검색 제공자 호출: 실행마다 한 번 이상이므로 120번 이상, 회차 확인에 6번 이상
- 시간: 실행마다 1~2분으로 보면 2~4시간. 시간 제한(10분)에 모두 걸리는 최악은 20시간

## 이 폴더의 시험

```sh
(cd shared && bun install --frozen-lockfile && bun run build)
(cd server && bun install --frozen-lockfile && bun run build)
(cd site && npm ci) && (cd worker && npm ci)
node --test --test-concurrency=2 evals/inline-trial/test/trial.test.mjs evals/inline-trial/test/pi.test.mjs evals/inline-trial/test/worker.test.mjs
```

- `trial.test.mjs`: 판정기, 가짜 MCP와 가짜 pi로 120번 한 바퀴, 기준 계산
- `pi.test.mjs`: 설치된 pi가 실행기의 설정으로 도구를 받는지. 모델은 정해 둔 답만 하는 가짜. pi가 없으면 건너뜀
- `worker.test.mjs`: 올리기, 배정, 켬·끔 확인, 실행을 실제 Worker 코드에 붙여 확인
