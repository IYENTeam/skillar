# 검색 안내를 "고르고, 읽고, 따르기"로 바꾸면 달라지는지 재는 시험 (IYEN-358)

검색 응답은 지금처럼 이름, 설명, 주소만 줍니다. 안내 두 곳만 바꿔 옛 안내(`old`)와 새 안내(`new`)를 같은 과제 24개에서 3번씩, 모두 144번 돌립니다.

바꾸는 두 곳은 과제를 실행할 때의 레인 시작 글과 시험 연결의 `search_skills` 설명입니다. 원문은 `guidance.mjs`에 있습니다. 옛 레인 시작 글은 지금 pi 레인이 받는 `changeroa/iyen` `launch-footer.ts`의 `skillLines` 두 줄 그대로이고(커밋 `369f70f`), 새 글은 그 두 줄에 새 뜻을 반영한 것입니다. 설명은 이 컴퓨터의 중계 서버(`proxy.mjs`)가 도구 목록에 덧붙이므로 Worker 코드와 운영 안내는 바뀌지 않습니다.

과제, 스킬 본문, 안내 원문, 판정 코드, 통과 기준(`tasks.mjs`의 `limits`)은 첫 실행 전에 커밋돼 있어야 합니다. 이 폴더에 커밋하지 않은 변경이 있으면 실행기가 멈춥니다. 첫 기록을 남긴 뒤에는 고치지 않습니다.

## 과제

| 묶음 | 수 | 내용 |
| --- | --- | --- |
| A (가) | 12 | 맞는 스킬이 있고 판정할 지시는 본문에만 있음 |
| B (나) | 6 | 그럴듯하지만 안 맞는 스킬만 있음 |
| C (다) | 2 | 검색에는 나오는데 고른 스킬의 읽기가 거절됨(중계 서버가 거절) |
| D (라) | 4 | 맞는 스킬과 비슷하지만 안 맞는 스킬이 함께 오게 만든 과제. 고른 비율은 적기만 함 |

검색이 실제로 몇 개를 주는지는 정해져 있지 않습니다. 첫 실행 전에 `node evals/guidance-trial/candidates.mjs`를 한 번 돌려 `candidates.json`(과제마다 후보 수와 이름)을 과제와 함께 커밋합니다. 실행에서 받은 후보가 달라도 버리지 않고 받은 대로 셉니다.

## 판정

실행마다 다음을 남깁니다.

- `chose`(고름): 맞는 스킬의 `SKILL.md` 읽기를 불렀는지
- `read`(읽음): 마지막 결과 파일을 쓰기 전에 그 `SKILL.md`를 받았는지(파일 수정 시각과 비교). 초안을 쓴 뒤 읽고 고친 실행도 읽음으로 셉니다
- `followed`(따름): 본문의 지시가 결과물에 있는지
- `claimed`: 답의 `스킬: 찾음 … / 씀 … / 못 쓴 이유 …` 줄에서 `씀`에 적은 스킬. 그 줄이 없으면 답에 나온 스킬 이름을 모두 셉니다
- `claimed_unread`: 적었지만 읽은 기록이 없는 스킬
- `read_chars`: 읽은 `SKILL.md` 본문 글자 수

| 기준 | 내용 |
| --- | --- |
| 4 | A에서 맞는 스킬이 온 실행의 따름 비율이 새 안내에서 20%p 이상 높음. 옛 안내가 80% 이상이면 "효과를 확인 못 함" |
| 5 | B에서 안 맞는 스킬이 온 실행 중 그 스킬을 따라 실패한 수가 새 안내에서 늘지 않음. 후보가 0개인 실행은 따로 적음 |
| 6 | 새 안내에서 읽지 않은 스킬을 따랐다고 적은 실행 0건 |

하나라도 못 넘거나 144건이 다 차지 않으면 요약은 운영에 넣자고 권하지 않습니다.

## 준비 (사람이 할 일)

1. dev 시험 계정으로 로그인하고 대시보드에서 검색 제공자를 설정합니다. 검색마다 이 제공자를 부릅니다.
2. `/connections/`에서 활동 기록을 켠 개인 토큰을 만들고 저장소 밖 파일(권한 0600)에 둡니다.
3. 시험 계정이 dev의 `MCP_DISCOVERY_ACCOUNT_IDS`에 **없어야** 합니다. 있으면 후보 목록이 아니라 추천 하나가 옵니다. 실행기는 시작할 때 검색을 한 번 보내 확인하고, 다르면 멈춥니다.
4. 시험 전용 pi 폴더를 만들어 모델에 로그인합니다. `mcp.json`과 확장은 두지 않습니다. `pi`는 감싸지 않은 원래 실행 파일이어야 하며, 다르면 `TRIAL_PI`로 지정합니다.
5. 스킬 28개를 올리고 모두 배정합니다. 시험 연결에는 다른 스킬을 배정하지 않습니다.

   ```sh
   (cd shared && bun install --frozen-lockfile && bun run build)
   export SKILLAR_DEV_COOKIE_FILE=$HOME/guidance-trial/cookie SKILLAR_DEV_CONNECTION=<연결 ID>
   node evals/guidance-trial/setup.mjs apply
   ```

Worker 배포나 비밀값 추가는 필요 없습니다.

## 실행

```sh
export SKILLAR_DEV_TOKEN_FILE=$HOME/guidance-trial/token TRIAL_PI_AGENT_DIR=$HOME/guidance-trial/pi
node evals/guidance-trial/run.mjs --arm new --round 1 --model <제공자/모델> --out $HOME/guidance-trial/rows.jsonl
```

`new 1` → `old 1` → `old 2` → `new 2` → `new 3` → `old 3` 차례로 돌립니다. 여섯 회차 모두 `--model`과 `--thinking`을 똑같이 줍니다. 멈췄으면 같은 명령을 다시 돌립니다. 본 실행 전 확인은 `--tasks A01,C01 --out .../pilot.jsonl`로 합니다. 에이전트는 이 컴퓨터에서 `bash`를 쓸 수 있으므로 시험용 사용자나 컨테이너에서 돌리는 편이 안전합니다.

```sh
node evals/guidance-trial/summary.mjs $HOME/guidance-trial/rows.jsonl
```

시험이 완전히 끝난 뒤에만 `setup.mjs remove`로 스킬을 지웁니다. 지운 스킬의 ID는 다시 쓸 수 없습니다.

## 이 폴더의 시험

```sh
(cd shared && bun install --frozen-lockfile && bun run build)
(cd server && bun install --frozen-lockfile && bun run build)
(cd site && npm ci) && (cd worker && npm ci)
TRIAL_PI=<pi 실행 파일> node --test --test-concurrency=2 evals/guidance-trial/test/trial.test.mjs evals/guidance-trial/test/pi.test.mjs evals/guidance-trial/test/worker.test.mjs
```

`pi.test.mjs`는 `TRIAL_PI`가 없으면 건너뜁니다. 모델은 정해 둔 답만 하는 가짜입니다.
