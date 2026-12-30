import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import config from "../vite.config.js";

const guard = config.plugins.find(plugin => plugin?.name === "boot-guard");

for (const page of ["dashboard", "connections", "sessions"]) {
  test(`${page} carries the could-not-load notice ahead of the styles it must not wait for`, async () => {
    const html = guard.transformIndexHtml(await readFile(new URL(`../${page}/index.html`, import.meta.url), "utf8"));
    const script = html.indexOf("화면을 불러오지 못했습니다");
    assert.ok(script > 0 && script < html.indexOf('rel="stylesheet"'));
  });
}
