import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import test from "node:test";

const page = (path) => readFileSync(fileURLToPath(new URL(`../${path}`, import.meta.url)), "utf8");

// 프로필 메뉴 안에서 테마 3개를 바로 고른다. 선택 표시는 shell.ts가 모든 로그인 화면에서 맞춘다.
test("every signed-in page offers the three themes and loads the script that applies them", () => {
  for (const path of ["skills/index.html", "connections/index.html", "dashboard/index.html", "sessions/index.html"]) {
    const html = page(path);
    for (const theme of ["system", "light", "dark"]) assert.ok(html.includes(`data-theme-value="${theme}"`), `${path}: ${theme}`);
    assert.ok(html.includes('src="/src/shell.ts"'), `${path}: shell.ts`);
    assert.ok(html.includes('action="/auth/logout"'), `${path}: 로그아웃`);
  }
  assert.ok(page("src/shell.ts").includes("skillar-theme"));
});
