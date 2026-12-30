// SPDX-License-Identifier: AGPL-3.0-only
import type { ConsentDescription } from "@cloudflare/workers-oauth-provider-v1";
import { mcpNoStore } from "./contracts.ts";

const escape = (text: string): string => text.replace(/[&<>"']/g, character => {
  switch (character) {
    case "&": return "&amp;";
    case "<": return "&lt;";
    case ">": return "&gt;";
    case '"': return "&quot;";
    case "'": return "&#39;";
    default: return character;
  }
});

export function consentPage(
  details: ConsentDescription, handle: string, headers: Headers,
): Response {
  const domain = details.clientDomain === undefined ?
    "<p class=\"self\">도구가 스스로 알린 이름이에요. skillar가 확인하지 않았어요.</p>" :
    `<p class="self">확인된 도메인: <strong>${escape(details.clientDomain)}</strong></p>`;
  const loopback = details.redirectIsLoopback ?
    "<p class=\"warning\">이 컴퓨터의 프로그램으로 돌아가요. 어떤 프로그램이든 받을 수 있으니, 방금 직접 시작한 연결일 때만 계속하세요.</p>" : "";
  for (const [name, value] of Object.entries(mcpNoStore)) headers.set(name, value);
  headers.set("content-type", "text/html; charset=utf-8");
  headers.set("x-frame-options", "DENY");
  headers.set("content-security-policy", [
    "default-src 'none'; style-src 'self'; img-src 'self'; font-src 'self';",
    `form-action 'self' ${new URL(details.redirectUri).origin}; base-uri 'none'; frame-ancestors 'none'`,
  ].join(" "));
  return new Response(`<!doctype html><html lang="ko"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow"><meta name="description" content="비공개 skillar MCP 연결을 확인해요.">
<title>MCP 연결 허용 - skillar</title>
<link rel="icon" href="/favicon.svg" type="image/svg+xml"><link rel="stylesheet" href="/mcp-consent.css?v=9d17541dbb7a">
</head><body><a class="skip" href="#main">본문으로 건너뛰기</a>
<header><a class="wordmark" href="/login/" aria-label="skillar 계정">skillar<i>.</i></a>
<a href="/connections/">연결 목록</a></header>
<main id="main"><p class="eyebrow">비공개 MCP 연결</p>
<h1>이 도구가 내 스킬을<br>읽게 할까요?</h1>
<section aria-labelledby="client"><h2 id="client">${escape(details.clientName)}</h2>${domain}
<dl><div><dt>돌아갈 곳</dt><dd><code>${escape(new URL(details.redirectUri).host)}</code></dd></div>
<div><dt>할 수 있는 것</dt><dd>내가 게시한 비공개 스킬의 목록 보기, 검색, 읽기</dd></div>
<div><dt>할 수 없는 것</dt><dd>내 컴퓨터 파일 올리기, 스킬 고치기, 계정 관리</dd></div></dl>
${loopback}</section>
<form method="post" action="/oauth/authorize">
<input type="hidden" name="handle" value="${escape(handle)}">
<label class="choice"><input type="checkbox" name="recordActivity" value="yes">
<span><strong>이 연결의 활동도 기록하기</strong>
<small>검색어와 읽은 자료 기록을 내 대시보드에 남겨요. 서버에서 읽을 수 있고 기본 30일 보관하며, 기기에서 올리는 기록과는 따로예요.</small></span></label>
<p class="note">지금 로그인한 계정으로 허용해요. 연결은 나중에 해제할 수 있고, 해제하면 올라간 기록은 지워지지 않지만 개요 집계에서는 빠져요.</p>
<div class="actions"><button class="primary" type="submit" name="decision" value="approve">비공개 스킬 읽기 허용</button>
<button class="secondary" type="submit" name="decision" value="deny">연결 취소</button></div>
</form></main><footer><a href="/skills/">내 스킬</a><a href="/login/">계정</a></footer>
</body></html>`, { headers });
}
