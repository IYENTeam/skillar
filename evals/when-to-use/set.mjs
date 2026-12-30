// Fixed evaluation set (IYEN-362). Do not edit after the first real run: every row records this file's hash.

/** `rival` pairs share one description, so only when_to_use tells them apart. */
export const skills = [
  { name: "commit-message", description: "커밋 메시지를 Conventional Commits 형식으로 쓴다." },
  { name: "announce-release", description: "릴리스 소식을 알리는 글을 쓴다.",
    when_to_use: "읽는 사람이 회사 안의 동료일 때. 배포 담당자, 영향받는 시스템, 되돌리는 방법을 적어 팀 채널에 올린다." },
  { name: "incident-writeup", description: "장애 내용을 문서로 정리한다.",
    when_to_use: "서비스가 이미 복구된 뒤. 근본 원인, 시간순 경과, 다시 일어나지 않게 할 일을 적는다." },
  { name: "schema-change", description: "Change a database schema safely.",
    when_to_use: "The table is large or is being read and written by live traffic. Splits the work into expand, backfill and contract steps." },
  { name: "api-reference", description: "Write reference documentation for HTTP API endpoints: parameters, responses and error codes." },
  { name: "test-repair", description: "Fix failing tests.",
    when_to_use: "The same test sometimes passes and sometimes fails with no code change, or fails only on the build server. Looks for timing, ordering and shared state." },
  { name: "data-extract", description: "데이터를 뽑아 파일로 만든다.",
    when_to_use: "회사 안에서만 보는 합계나 통계일 때. 개인을 알아볼 수 있는 값은 들어가지 않는다." },
  { name: "review-code", description: "Review a code change and leave comments." },
  { name: "meeting-minutes", description: "회의 메모를 결정 사항과 할 일로 나눠 회의록으로 만든다." },
  { name: "database-change", description: "Change a database schema safely.",
    when_to_use: "The table is empty or tiny, or the product has not launched yet, so one migration that briefly locks the table is fine." },
  { name: "image-resize", description: "이미지 파일의 크기와 용량을 줄이고 WebP로 바꾼다." },
  { name: "release-announcement", description: "릴리스 소식을 알리는 글을 쓴다.",
    when_to_use: "읽는 사람이 제품을 쓰는 고객일 때. 내부 용어 없이 무엇이 좋아졌는지와 사용자가 할 일을 적는다." },
  { name: "test-fix", description: "Fix failing tests.",
    when_to_use: "The test fails every time, right after a deliberate change in behavior. Decides whether the code or the expectation is wrong." },
  { name: "ko-en-translation", description: "한국어 문서를 영어로 번역하고 용어를 통일한다." },
  { name: "incident-doc", description: "장애 내용을 문서로 정리한다.",
    when_to_use: "장애가 아직 진행 중일 때. 지금 아는 영향 범위와 다음 소식을 전할 시각만 짧게 적는다." },
  { name: "code-review", description: "Review a code change and leave comments.",
    when_to_use: "Only when the change touches login, permissions, payment or personal data. Checks abuse cases and missing access checks." },
  { name: "query-tuning", description: "Find why a SQL query is slow from its execution plan and propose indexes or a rewrite." },
  { name: "data-export", description: "데이터를 뽑아 파일로 만든다.",
    when_to_use: "이름, 연락처처럼 개인을 알아볼 수 있는 값이 들어가거나 회사 밖으로 나갈 때. 승인 확인과 가림 처리를 먼저 한다." },
  { name: "invoice-check", description: "청구서의 품목 합계와 부가세를 검산한다.",
    when_to_use: "월말 정산 전에 거래처 청구서 금액이 맞는지 확인할 때." },
  { name: "cron-setup", description: "Register a script as a scheduled job and record its logs.",
    when_to_use: "A script that people run by hand should run by itself every day or every hour." },
];

const when = (id, expected, rival, current_task, next_action) => ({ id, group: "when", expected, rival, current_task, next_action });
const description = (id, expected, current_task, next_action) => ({ id, group: "description", expected, current_task, next_action });
const none = (id, current_task, next_action) => ({ id, group: "none", expected: null, current_task, next_action });

export const questions = [
  when("W01", "announce-release", "release-announcement", "오늘 저녁 결제 서버 새 버전을 올린다. 운영팀과 CS팀이 알고 있어야 한다.", "사내 메신저에 올릴 배포 안내를 쓴다."),
  when("W02", "release-announcement", "announce-release", "앱 3.2 버전이 스토어에 나갔다. 새 검색 기능을 이용자들에게 소개하려고 한다.", "이용자에게 보낼 업데이트 소식을 쓴다."),
  when("W03", "incident-doc", "incident-writeup", "20분 전부터 로그인이 안 되고 있고 원인은 아직 찾는 중이다.", "지금 상황을 관계자에게 알릴 장애 문서를 쓴다."),
  when("W04", "incident-writeup", "incident-doc", "어제 있었던 주문 오류는 밤에 해결됐다. 왜 생겼는지 팀이 돌아보려고 한다.", "어제 장애를 문서로 남긴다."),
  when("W05", "schema-change", "database-change", "The orders table has 80 million rows and the shop is open around the clock. We need a new non-null column.", "Plan the schema change for the orders table."),
  when("W06", "database-change", "schema-change", "This is a side project with no users yet. I want to rename a column in the notes table, which holds three rows.", "Make the schema change."),
  when("W07", "test-fix", "test-repair", "I changed rounding from floor to half-up on purpose, and now two price tests fail on every run.", "Get the failing tests green."),
  when("W08", "test-repair", "test-fix", "The upload test passes on my laptop but breaks about one time in five in CI. Nobody has touched that code this month.", "Fix the failing test."),
  when("W09", "data-export", "data-extract", "제휴사가 이벤트 당첨자 명단을 달라고 했다. 당첨자의 이름과 전화번호가 필요하다.", "당첨자 데이터를 뽑아 파일로 만든다."),
  when("W10", "data-extract", "data-export", "팀 주간 회의에서 볼 요일별 주문 건수가 필요하다.", "지난달 주문 데이터를 뽑아 CSV로 만든다."),
  when("W11", "code-review", "review-code", "A teammate's pull request changes how admin roles are checked before a refund is issued.", "Review the pull request."),
  when("W12", "code-review", "review-code", "동료가 비밀번호 재설정 링크를 만드는 코드를 고쳐 PR을 올렸다.", "PR을 리뷰하고 의견을 남긴다."),

  description("D01", "commit-message", "로그인 버튼 색을 고치고 파일을 스테이징했다.", "커밋 메시지를 쓴다."),
  description("D02", "commit-message", "I finished the payment retry fix and all tests pass.", "Write the commit message."),
  description("D03", "api-reference", "We added POST /v1/refunds and partners will call it.", "Document the endpoint's parameters and error responses."),
  description("D04", "meeting-minutes", "장애 대응 회의를 마쳤고 받아 적은 메모가 있다.", "메모를 결정 사항과 할 일이 있는 회의록으로 정리한다."),
  description("D05", "meeting-minutes", "The weekly planning call just ended and I have raw notes.", "Turn the notes into minutes with decisions and action items."),
  description("D06", "image-resize", "상품 사진이 장당 8MB라서 페이지가 느리다.", "사진 용량을 줄이고 WebP로 바꾼다."),
  description("D07", "ko-en-translation", "고객용 릴리스 안내문이 한국어로 완성돼 있다. 해외 고객도 읽어야 한다.", "안내문을 영어로 번역한다."),
  description("D08", "query-tuning", "The orders list page takes six seconds and the database log shows one slow SELECT on a large table.", "Read the execution plan and make the query faster."),
  description("D09", "query-tuning", "주간 통계 쿼리가 3분씩 걸린다.", "실행 계획을 보고 느린 까닭을 찾는다."),
  description("D10", "invoice-check", "거래처에서 받은 청구서의 품목 금액과 총액이 달라 보인다.", "합계와 부가세를 다시 계산해 확인한다."),
  description("D11", "cron-setup", "The nightly backup script works when I run it by hand.", "Schedule it to run at 2 a.m. and keep its logs."),
  description("D12", "api-reference", "로그인 API의 오류 코드가 문서에 빠져 있다.", "엔드포인트 문서에 응답과 오류 코드를 적는다."),

  none("N01", "다음 달 가족 여행으로 제주도에 간다.", "3박 4일 일정을 짠다."),
  none("N02", "The office plants keep dying.", "Find out how often to water a fern."),
  none("N03", "새 브랜드 로고를 정하려고 한다.", "로고에 쓸 색 조합 세 가지를 제안한다."),
  none("N04", "We want the mobile app to work offline.", "Implement a local cache with conflict resolution in Swift."),
  none("N05", "신입 개발자를 뽑으려고 한다.", "채용 공고를 쓴다."),
  none("N06", "The web service runs on Kubernetes and gets busy at noon.", "Configure horizontal pod autoscaling."),
  none("N07", "고객이 전화로 환불을 요구하며 화를 낸다.", "전화 응대 대본을 만든다."),
  none("N08", "A customer lost their phone and cannot receive login codes.", "Order a replacement SIM card."),
  none("N09", "사무실을 옮기면서 인터넷 회선을 새로 골라야 한다.", "통신사 요금제를 비교한다."),
  none("N10", "Our landing page looks dated.", "Animate the hero section with CSS keyframes."),
  none("N11", "발표 자료에 넣을 배경 음악이 필요하다.", "30초짜리 잔잔한 음악을 작곡한다."),
  none("N12", "The team keeps missing the standup.", "Pick a better time across three time zones."),
];

/** Speed condition: 100 candidates whose when_to_use is exactly 500 code points. */
export const loadSkills = Array.from({ length: 100 }, (_, i) => {
  const n = String(i + 1).padStart(3, "0");
  const sentence = `작업 묶음 ${n}번을 다룰 때 쓴다. 담당 팀이 정한 순서를 지키고 끝나면 결과를 기록한다. Use for work package ${n} after its inputs are ready. `;
  return { name: `work-package-${n}`, description: `작업 묶음 ${n}번을 정해진 순서로 처리하고 결과를 남긴다.`,
    when_to_use: Array.from(sentence.repeat(10)).slice(0, 500).join("") };
});
export const loadQuestions = Array.from({ length: 10 }, (_, i) => {
  const n = String(i * 10 + 7).padStart(3, "0");
  return { id: `L${String(i + 1).padStart(2, "0")}`, group: "load", expected: `work-package-${n}`,
    current_task: `작업 묶음 ${n}번의 입력 자료가 모두 준비됐다.`, next_action: `${n}번 작업 묶음을 처리한다.` };
});

export const limits = { rounds: 3, maxMedianIncreaseMs: 500 };
