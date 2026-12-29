import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { iconMarkup } from "../../shared/dist/icons.js";

const page = (path) => readFileSync(fileURLToPath(new URL(`../${path}`, import.meta.url)), "utf8");
// 정적 HTML의 인라인 아이콘은 공통 아이콘 맵(shared/icons.ts)과 항상 같아야 한다.
// 같은 뜻=같은 아이콘 약속이 파일 하나에서 나오는지 고정하는 회귀 테스트다.
const expectIcon = (html, name, context) => {
  assert.ok(html.includes(iconMarkup(name)), `${context}: ${name} 아이콘이 공통 맵의 마크업과 달라졌습니다`);
};

test("connections page static icons come from the shared icon map", () => {
  const html = page("connections/index.html");
  expectIcon(html.match(/<button id="app-jump"[\s\S]*?<\/button>/)?.[0] ?? "", "search", "검색 버튼");
  expectIcon(html.match(/<button[^>]+data-copy-command="[^"]+"[\s\S]*?<\/button>/)?.[0] ?? "", "copy", "명령 복사");
  // The approved design draws sign-out as text only.
  assert.ok(!(html.match(/<form[^>]+action="\/auth\/logout"[\s\S]*?<\/form>/)?.[0] ?? "").includes("<svg"));
  expectIcon(html.match(/<summary><svg class="disclosure"[\s\S]*?<\/summary>/)?.[0] ?? "", "chevron-right", "OAuth 안내 화살표");
  for (const [theme, icon] of [["system", "monitor"], ["light", "sun"], ["dark", "moon"]]) {
    const button = html.match(new RegExp(`<button[^>]+data-theme-value="${theme}"[\\s\\S]*?</button>`))?.[0] ?? "";
    expectIcon(button, icon, `테마 ${theme}`);
  }
});

test("icon-only controls keep an accessible name and matching tooltip", () => {
  const html = page("connections/index.html");
  for (const match of html.matchAll(/<button[^>]*class="[^"]*icon-button[^"]*"[^>]*>/g)) {
    const tag = match[0];
    const label = /aria-label="([^"]+)"/.exec(tag)?.[1];
    const title = /title="([^"]+)"/.exec(tag)?.[1];
    assert.ok(label, `아이콘만 남은 버튼에 aria-label이 없습니다: ${tag}`);
    assert.equal(title, label, `툴팁이 aria-label과 다릅니다: ${tag}`);
  }
  const jump = /(<button id="app-jump"[^>]*>)/.exec(html)?.[1] ?? "";
  assert.match(jump, /aria-label="검색"/);
  assert.match(jump, /title="검색"/);
});

test("login and 404 static icons come from the shared icon map", () => {
  const login = page("login/index.html");
  expectIcon(login, "arrow-left", "skillar로 돌아가기");
  expectIcon(login, "arrow-up-right", "문서 링크");
  expectIcon(login, "arrow-up-right", "로그인 문제 문의 링크");
  assert.ok(!login.includes("문의 ↗"), "로그인 문제 문의 링크에 문자 화살표가 남아 있습니다");
  // The approved design draws this disclosure as one text line with "›".
  assert.match(login, /<summary>계정 정보와 기록 범위<\/summary>/);
  expectIcon(login, "arrow-right", "Google로 계속하기");
  expectIcon(page("404.html"), "house", "홈으로");
});
