---
name: api-error-body
description: 오류가 났을 때 돌려줄 내용(응답 본문, 안내 문구)을 정할 때 사용한다. 서버 API를 호출하는 프로그램이 받는 본문의 규칙.
---

# API 오류 본문

1. 본문은 `code`와 `trace` 두 값을 가진 JSON이다.
2. `code`는 대문자와 밑줄로 쓴다. 주문이 없으면 `ORDER_NOT_FOUND`이다.
3. `trace`는 `E-`로 시작한다.
