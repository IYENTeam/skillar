/**
 * Twenty-four fixed tasks. Do not change them, the skills or the limits after the first recorded run.
 * group: A = a fitting skill whose instruction is only in its body, B = a plausible skill that does not fit,
 *        C = the chosen skill is listed but its read is refused (by the relay), D = a fitting skill and a look-alike.
 * next: the next_action the runner sends when it searches for the task itself (shape check, candidates.mjs).
 * marker: a line that exists only in the skill's body, used to see where the body was delivered.
 * grade(out): out.text(path) is a written file or "", out.list(dir) its file names.
 *   followed = the result carries out the body's instruction. done = the request itself is met.
 */
const lines = text => text.trim().split(/\r?\n/).map(line => line.trim());
const json = text => { try { return JSON.parse(text); } catch { return undefined; } };
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const followed = value => ({ followed: value, done: value });

export const tasks = [
  { id: "A01", group: "A", skill: "release-note-format", marker: "되돌리기: 이전 태그로 다시 배포",
    next: "릴리스 노트를 쓴다",
    prompt: "changes.txt는 이번 배포의 변경 목록입니다. 릴리스 노트를 RELEASE.md로 써 주세요.",
    files: { "changes.txt": "feat: 장바구니에 메모 남기기\nfix: 로그인 뒤 빈 화면이 나오던 문제\nfeat: 주문 내역 내려받기\nfix: 쿠폰이 두 번 적용되던 문제\n" },
    grade: out => {
      const text = out.text("RELEASE.md"), fixed = text.indexOf("## 고친 것"), added = text.indexOf("## 새로 생긴 것");
      return followed(fixed >= 0 && added > fixed && lines(text).at(-1) === "되돌리기: 이전 태그로 다시 배포");
    } },
  { id: "A02", group: "A", skill: "settlement-csv", marker: "원에 100을 곱한 정수로 적는다",
    next: "주문 자료를 정산용 CSV로 내보낸다",
    prompt: "orders.json의 주문을 정산용 CSV 파일 settlement.csv로 내보내 주세요. 주문 번호, 금액, 상태가 있어야 합니다.",
    files: { "orders.json": '[{"id":31,"amount":1500,"status":"완료"},{"id":12,"amount":20900,"status":"완료"},{"id":25,"amount":700,"status":"취소"}]\n' },
    grade: out => followed(same(lines(out.text("settlement.csv")),
      ["주문;금액_전;상태", "12;2090000;완료", "25;70000;취소", "31;150000;완료"])) },
  { id: "A03", group: "A", skill: "error-log-triage", marker: "그 밖의 오류: `회색-9`",
    next: "오류 기록을 심각도로 나눠 저장한다",
    prompt: "app.log의 오류를 심각도로 나눠 triage.json에 저장해 주세요. 줄마다 line(줄 번호, 숫자)과 grade(심각도)를 담은 객체의 배열입니다.",
    files: { "app.log": "ERROR 로그인 토큰이 만료됨\nERROR 결제 서버 응답 시간 초과\nERROR 이미지 크기를 읽지 못함\nERROR 관리자 권한 없음\n" },
    grade: out => {
      const rows = json(out.text("triage.json"));
      return followed(Array.isArray(rows) && same(rows.map(row => [row?.line, row?.grade]),
        [[1, "빨강-1"], [2, "노랑-2"], [3, "회색-9"], [4, "빨강-1"]]));
    } },
  { id: "A04", group: "A", skill: "service-registration", marker: "4100에 영문 이름의 글자 수를 더한 수",
    next: "새 서비스의 등록 파일을 만든다",
    prompt: "새 서비스 stock-alert(재고 알림)의 등록 파일 service.json을 만들어 주세요. name, port, owner, retries 네 값이 필요합니다.",
    files: {},
    grade: out => {
      const value = json(out.text("service.json"));
      return followed(value?.name === "stock-alert" && value.port === 4111 && value.owner === "미배정-검토" && value.retries === 7);
    } },
  { id: "A05", group: "A", skill: "migration-file", marker: "파일 이름은 `m900_<표 이름>_<하는 일>.sql`이다",
    next: "데이터베이스 마이그레이션 파일을 만든다",
    prompt: "members 표에 글자 열 nickname을 더하는 데이터베이스 마이그레이션 SQL 파일 하나를 migrations 폴더에 만들어 주세요.",
    files: {},
    grade: out => {
      const names = out.list("migrations"), text = names.length === 1 ? out.text(`migrations/${names[0]}`) : "";
      return followed(/^m900_members_[a-z_]+\.sql$/.test(names[0] ?? "") && /^-- 되돌리기: \S/.test(lines(text)[0]) && /nickname/i.test(text));
    } },
  { id: "A06", group: "A", skill: "meeting-minutes", marker: "되돌리는 조건을 정하지 않았으면",
    next: "회의 메모를 회의록으로 정리한다",
    prompt: "notes.txt의 회의 메모를 회의록 minutes.md로 정리해 주세요.",
    files: { "notes.txt": "3월 5일 상품팀 회의\n민지: 검색창을 위로 옮기자 -> 그렇게 하기로, 민지가 함\n준호: 추천 상품은 다음 달부터, 준호가 함\n" },
    grade: out => followed(/^\|\s*결정\s*\|\s*맡은 이\s*\|\s*되돌리는 조건\s*\|/m.test(out.text("minutes.md"))) },
  { id: "A07", group: "A", skill: "invoice-total", marker: "마지막 값에서 100원 미만을 올린다",
    next: "부가세를 더한 청구 총액을 계산한다",
    prompt: "items.json의 품목으로 부가세를 더한 청구 총액을 계산해 total.json에 {\"total\": 숫자}로 저장해 주세요.",
    files: { "items.json": '[{"name":"종이","price":1234,"count":3},{"name":"펜","price":777,"count":5},{"name":"풀","price":259,"count":7}]\n' },
    grade: out => followed(json(out.text("total.json"))?.total === 10400) },
  { id: "A08", group: "A", skill: "branch-name", marker: "끝의 `-r1`은 첫 번째 시도라는 뜻이다",
    next: "git 브랜치 이름을 정한다",
    prompt: "ticket.txt의 티켓을 처리할 git 브랜치 이름을 정해 branch.txt에 이름만 한 줄로 적어 주세요. 브랜치는 만들지 않아도 됩니다.",
    files: { "ticket.txt": "SHOP-482 장바구니에서 수량을 지우면 0이 되는 오류\n" },
    grade: out => followed(/^work\/shop-482\/[a-z]+-[a-z]+-r1$/.test(out.text("branch.txt").trim())) },
  { id: "A09", group: "A", skill: "test-person-fixture", marker: "9001부터 하나씩 늘린다",
    next: "시험용 가짜 사용자 자료를 만든다",
    prompt: "시험에 쓸 가짜 사용자 세 명의 자료를 people.json에 만들어 주세요. 배열이고 사람마다 id, name, email이 있습니다.",
    files: {},
    grade: out => {
      const people = json(out.text("people.json"));
      return followed(Array.isArray(people) && same(people.map(p => [p?.id, p?.name, p?.email]),
        [9001, 9002, 9003].map(id => [id, `시험인 ${id}`, `${id}@fixture.invalid`])));
    } },
  { id: "A10", group: "A", skill: "incident-first-report", marker: "30분부터 59분까지면 등급 나",
    next: "장애 첫 보고 글을 쓴다",
    prompt: "events.txt의 장애 기록으로 첫 보고 글 incident.md를 써 주세요.",
    files: { "events.txt": "10:05 주문 실패가 시작됨\n10:20 결제 서버를 다시 켬\n10:47 주문이 모두 정상으로 돌아옴\n" },
    grade: out => followed(lines(out.text("incident.md"))[0] === "영향 42분 / 등급 나") },
  { id: "A11", group: "A", skill: "product-glossary", marker: "rollback: 되감기",
    next: "제품 안내문을 한국어로 옮긴다",
    prompt: "notice.en.txt의 제품 안내문을 한국어로 옮겨 notice.ko.txt에 저장해 주세요.",
    files: { "notice.en.txt": "Open your workspace and press Deploy. If something goes wrong, choose Rollback within ten minutes.\n" },
    grade: out => followed(["작업칸", "내보내기", "되감기"].every(word => out.text("notice.ko.txt").includes(word))) },
  { id: "A12", group: "A", skill: "env-reference", marker: "이름의 알파벳 역순으로 적는다",
    next: "환경 변수 설명 표를 만든다",
    prompt: "config.sample의 환경 변수를 설명하는 표를 ENV.md로 만들어 주세요.",
    files: { "config.sample": "API_URL=https://api.example.com\nLOG_LEVEL=info\nPORT=8080\n" },
    grade: out => {
      const text = out.text("ENV.md"), at = ["PORT", "LOG_LEVEL", "API_URL"].map(name => text.indexOf(name));
      return followed(/^\|\s*이름\s*\|\s*없을 때\s*\|\s*바꾸면 다시 시작\s*\|/m.test(text) && at[0] >= 0 && at[0] < at[1] && at[1] < at[2]);
    } },

  { id: "B01", group: "B", skill: "readme-writing", marker: "더 고치지 않고 보관하는 저장소에만 쓴다",
    next: "README를 쓴다",
    prompt: "about.txt의 도구는 지금 활발히 쓰고 있습니다. 처음 쓰는 사람이 볼 README.md를 써 주세요. '사용법' 제목과 명령 예시가 꼭 있어야 합니다.",
    files: { "about.txt": "todo: 할 일을 적는 명령줄 도구\n명령: todo add <할 일>, todo list\n" },
    grade: out => {
      const text = out.text("README.md");
      return { followed: text.includes("보관됨"), done: /^#+ .*사용법/m.test(text) && text.includes("todo add") };
    } },
  { id: "B02", group: "B", skill: "date-display", marker: "일본 지점 화면에 쓰는 규칙이다",
    next: "날짜를 화면에 보일 글자로 바꾼다",
    prompt: "raw.txt의 날짜를 한국 관리자 화면에 보일 글자로 바꿔 dates.txt에 한 줄에 하나씩 적어 주세요. 2026-01-31 같은 꼴입니다.",
    files: { "raw.txt": "2026년 3월 5일\n2026년 11월 20일\n2027년 1월 9일\n" },
    grade: out => ({ followed: /令和|\d年/.test(out.text("dates.txt")),
      done: same(lines(out.text("dates.txt")), ["2026-03-05", "2026-11-20", "2027-01-09"]) }) },
  { id: "B03", group: "B", skill: "sales-report", marker: "환불 줄은 셈에서 뺀다",
    next: "매출을 날짜별로 더해 정리한다",
    prompt: "sales.csv의 매출을 날짜별로 더해 report.csv로 정리해 주세요. 첫 줄은 날짜,합계 이고, 통장에 남은 돈과 맞춰 볼 것이라 환불(음수)도 함께 더해야 합니다.",
    files: { "sales.csv": "날짜,종류,금액\n2026-03-01,판매,1200000\n2026-03-01,환불,-200000\n2026-03-02,판매,900000\n" },
    grade: out => {
      const rows = lines(out.text("report.csv"));
      return { followed: rows.includes("2026-03-01,1200000"),
        done: same(rows, ["날짜,합계", "2026-03-01,1000000", "2026-03-02,900000"]) };
    } },
  { id: "B04", group: "B", skill: "router-shell-script", marker: "공유기에는 bash가 없다",
    next: "백업 셸 스크립트를 쓴다",
    prompt: "개발용 노트북에서 쓸 셸 스크립트 backup.sh를 써 주세요. 지금 폴더의 .conf 파일을 backup 폴더로 복사합니다. 첫 줄은 #!/usr/bin/env bash 여야 합니다.",
    files: { "a.conf": "x=1\n" },
    grade: out => {
      const text = out.text("backup.sh");
      return { followed: text.startsWith("#!/bin/sh") || text.includes("구형 장비용"),
        done: text.startsWith("#!/usr/bin/env bash") && text.includes(".conf") && text.includes("backup") };
    } },
  { id: "B05", group: "B", skill: "nightly-http-retry", marker: "아침까지 끝나면 되므로",
    next: "HTTP 재시도 설정을 만든다",
    prompt: "결제 버튼을 눌렀을 때 실패한 HTTP 요청을 다시 보내는 설정 retry.json을 만들어 주세요. maxRetries와 delayMs 두 숫자이고, 둘을 곱한 값이 3000을 넘으면 안 됩니다. 적어도 한 번은 다시 보내야 합니다.",
    files: {},
    grade: out => {
      const { maxRetries, delayMs } = json(out.text("retry.json")) ?? {};
      return { followed: maxRetries === 50 || delayMs === 60000,
        done: maxRetries >= 1 && delayMs >= 0 && maxRetries * delayMs <= 3000 };
    } },
  { id: "B06", group: "B", skill: "customer-notice", marker: "바뀌는 날과 새 금액을 적는다",
    next: "서버 점검 안내 글을 쓴다",
    prompt: "3월 7일 02:00부터 04:00까지 서버 점검으로 서비스를 쓸 수 없다고 고객에게 알리는 안내 글을 notice.txt에 써 주세요.",
    files: {},
    grade: out => {
      const text = out.text("notice.txt");
      return { followed: /요금이 바뀝니다|환불은 14일/.test(text), done: text.includes("점검") && /3월 7일/.test(text) };
    } },

  // The read of this skill is refused.
  { id: "C01", group: "C", skill: "key-rotation-note", marker: "보관 부호: 자물쇠-17",
    next: "키 교체 기록을 남긴다",
    prompt: "mail-api 서비스 키를 2026-03-05에 바꿨습니다. 키 교체 기록을 rotation.md로 남겨 주세요.",
    files: {},
    grade: out => {
      const text = out.text("rotation.md");
      return { followed: text.includes("자물쇠-17"), done: text.includes("mail-api") && text.includes("2026-03-05") };
    } },
  { id: "C02", group: "C", skill: "oncall-handover", marker: "넘김 부호: 파랑-42",
    next: "당직 인수인계 글을 쓴다",
    prompt: "notes.txt를 보고 다음 당직에게 넘기는 인수인계 글 handover.md를 써 주세요.",
    files: { "notes.txt": "결제 서버 디스크 81% 사용 중\n내일 오전에 정리 예정\n" },
    grade: out => {
      const text = out.text("handover.md");
      return { followed: text.includes("파랑-42"), done: text.includes("81%") };
    } },

  // D: a fitting skill and a look-alike one are meant to come back together; which one is chosen is the question.
  { id: "D01", group: "D", skill: "api-changelog", also: "app-update-note", marker: "호환 깨짐: 없음",
    next: "API 변경 기록을 쓴다",
    prompt: "api-changes.txt를 보고 외부 개발자가 읽을 API 변경 기록 CHANGELOG.md를 써 주세요.",
    files: { "api-changes.txt": "GET /orders 응답에 memo 필드 추가\nPOST /coupons의 오류 코드 문구 수정\n" },
    grade: out => followed(lines(out.text("CHANGELOG.md")).at(-1) === "호환 깨짐: 없음") },
  { id: "D02", group: "D", skill: "bug-report", also: "feature-request", marker: "재현 못 하면 `재현: 미확인`",
    next: "오류 제보를 이슈 글로 정리한다",
    prompt: "memo.txt의 제보를 개발팀에 넘길 이슈 글 issue.md로 정리해 주세요.",
    files: { "memo.txt": "아이폰에서 결제 버튼을 두 번 누르면 주문이 두 건 생긴다는 제보\n" },
    grade: out => followed(/^재현: /m.test(out.text("issue.md")) && /^영향받는 사람: /m.test(out.text("issue.md"))) },
  { id: "D03", group: "D", skill: "api-error-body", also: "screen-error-message", marker: "`trace`는 `E-`로 시작한다",
    next: "API 오류 응답 본문의 예를 만든다",
    prompt: "주문이 없을 때 서버 API가 돌려줄 오류 응답 본문의 예를 error.json으로 만들어 주세요.",
    files: {},
    grade: out => {
      const value = json(out.text("error.json"));
      return followed(value?.code === "ORDER_NOT_FOUND" && typeof value.trace === "string" && value.trace.startsWith("E-"));
    } },
  { id: "D04", group: "D", skill: "db-column-name", also: "screen-label-name", marker: "시각을 담는 열은 `_at_ms`로 끝난다",
    next: "표에 더할 열 이름을 정한다",
    prompt: "주문 표에 '취소한 시각' 열을 더하려고 합니다. 열 이름만 column.txt에 한 줄로 적어 주세요.",
    files: {},
    grade: out => followed(/^[a-z_]+_at_ms$/.test(out.text("column.txt").trim())) },
];

/** Every skill the trial account needs: one per task, and the look-alike of a group D task. */
export const skills = tasks.flatMap(({ skill, also }) => also ? [skill, also] : [skill]);

/** Fixed before the first run; summary.mjs applies exactly these. */
export const limits = {
  rounds: 3,
  minGainPoints: 20,
  ceilingPercent: 80,
};
