# 스킬을 고르는 모델에게 `when_to_use`를 보내면 나아지는지 재는 평가 (IYEN-362)

같은 스킬과 질문을 고치기 전(`before`)과 고친 뒤(`after`)의 `selectSkills`에 넣고, 같은 검색 모델로 3번씩 돌려 비교합니다. `before`는 커밋 `3903f07`의 `shared/search`를 git에서 꺼내 그대로 부르고, `after`는 지금 저장소의 코드를 부릅니다. 배포와 스킬 등록은 필요 없습니다.

## 묶음 (`set.mjs`)

스킬 20개(12개는 설명이 같은 짝, `when_to_use`는 13개에만 있음)와 질문 36개입니다.

| 묶음 | 수 | 정답 |
| --- | --- | --- |
| `when` | 12 | 설명이 똑같은 짝 가운데 하나. `when_to_use`를 봐야 갈림 |
| `description` | 12 | 설명만으로 고를 수 있는 스킬 |
| `none` | 12 | 맞는 스킬 없음. 아무것도 고르지 않아야 맞음 |

속도 조건(`load`)은 `when_to_use`가 500자인 후보 100개에 질문 10개입니다. 정답 수에는 넣지 않습니다.

첫 실제 실행 뒤에는 `set.mjs`를 고치지 않습니다. 결과를 보고 질문을 바꾸면 비교가 되지 않습니다.

## 실행

Node 22.18 이상과 `3903f07`이 들어 있는 저장소(얕은 복제가 아닌 것)가 필요합니다. `evals/when-to-use`와 `shared/search`에 커밋하지 않은 변경이 있으면 멈춥니다.

```sh
export SKILLAR_SEARCH_BASE_URL=<주소> SKILLAR_SEARCH_MODEL=<모델>
read -rs SKILLAR_SEARCH_API_KEY && export SKILLAR_SEARCH_API_KEY
node evals/when-to-use/run.mjs --out $HOME/when-to-use/rows.jsonl
node evals/when-to-use/summary.mjs $HOME/when-to-use/rows.jsonl
```

모델을 276번(묶음 216번, 속도 60번) 차례로 부릅니다. 어느 쪽을 먼저 부를지는 질문마다 바꿉니다. 멈췄으면 같은 명령을 다시 돌립니다. 남은 것만 돌립니다. `--pilot`은 커밋 없이 돌려 보는 용도이고 판정은 나오지 않습니다.

기록에는 고른 스킬, 시간, 토큰 수, 모델 이름이 남습니다. 키, 제공자 주소, 제공자가 보낸 오류 글은 남기거나 출력하지 않습니다.

## 판정 (`summary.mjs`)

모두 넘어야 "올려도 됨"입니다. 실행이 모자라거나 제공자가 입력 토큰을 알려 주지 않으면 판정하지 않습니다.

- `when` 질문의 1순위 정답 수가 늘어남
- `description`·`none` 질문 가운데 전에 3번 모두 맞던 것이 2번 이상 틀리지 않음
- 검색 시간 중앙값이 두 조건 모두 500ms 넘게 늘지 않음

`worsened`에는 정답 수가 줄어든 질문이 모두 나옵니다. `cost`에는 입력 토큰과 시간 중앙값·p95가 나옵니다. 모델이 읽을 수 없는 답을 냈거나 20초를 넘긴 검색은 오답으로 셉니다. 연결 실패와 HTTP 오류는 세지 않고 다시 돌리며, 횟수는 `transport_errors_rerun`에 남습니다.

## 이 폴더의 시험

```sh
node --test --test-concurrency=2 evals/when-to-use/test/eval.test.mjs
```

정답을 아는 가짜 제공자로 실행기와 판정만 확인합니다. 모델이 잘 고르는지는 알 수 없습니다.
