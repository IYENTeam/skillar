import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";

// Run against a local site with Playwright available (or PLAYWRIGHT_MODULE set to its entry path).
const { chromium } = await import(process.env.PLAYWRIGHT_MODULE ? pathToFileURL(process.env.PLAYWRIGHT_MODULE) : "playwright");
const origin = process.env.SITE_ORIGIN ?? "http://127.0.0.1:4188";
assert.equal(new URL(origin).hostname, "127.0.0.1", "Use an isolated local site");
const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_EXECUTABLE });
const connectionId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const skillId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const digest = "a".repeat(64);
const connection = { connectionId, kind: "oauth", name: "Synthetic agent", scopes: ["skills:read"],
  recordActivity: false, createdAt: 1700000000, expiresAt: 4102444800, revokedAt: null };
const skill = { skillId, name: "Synthetic skill", description: "Fixture", head: { digest, revision: 1 }, updatedAt: 1700000000 };
const connections = "/api/mcp/connections", shelf = "/api/mcp/skill-shelf";
const home = `${origin}/connections/?assign=1`;

async function scenario(kind, exit) {
  const context = await browser.newContext({ viewport: exit === "close" ? { width: 390, height: 844 } : { width: 1440, height: 900 } });
  const received = Promise.withResolvers(), release = Promise.withResolvers();
  let applied = false, deletes = 0, reads = 0;
  const rejected = exit === "rejected";
  const stay = exit === "stay";
  const recover = exit === "recover";
  try {
    await context.route(`${origin}/**`, async route => {
      const path = new URL(route.request().url()).pathname;
      const json = (value, status = 200) => route.fulfill({ json: value, status });
      if (path === "/auth/session") return json({user: {sub: "test", email: "test@example.com", name: "Test", picture: "", createdAt: 1, lastLogin: 1}});
      if (path === "/api/dashboard/profiles") return json({ schemaVersion: 1, ingestEnabled: true, devices: [], profiles: [] });
      if (path === "/api/skills") return json({ revision: 1, skills: [skill] });
      if (path === connections) { reads++; return json({ resource: `${origin}/mcp`, connections: [{ ...connection,
        revokedAt: applied && kind === "oauth" ? 1700000002 : null }] }); }
      if (path === shelf) { reads++; return json({ skills: [{ skillId }], assignments: [{ connectionId, skillId,
        digest: applied && kind === "assignment" ? "b".repeat(64) : digest }] }); }
      if (path === `${connections}/${connectionId}` || path === `${shelf}/assignments`) {
        assert.equal(route.request().method(), "DELETE");
        deletes++;
        if (rejected) return json({ error: "rate_limited" }, 429);
        if (recover && deletes === 1) return route.abort("internetdisconnected");
        received.resolve();
        await release.promise;
        try { await json(kind === "oauth" ? { revoked: true } : { ok: true }); } catch { /* The tab may be gone. */ }
        return;
      }
      return route.continue();
    });
    let page = await context.newPage();
    page.setDefaultTimeout(15000);
    const deleteFailures = [];
    page.on("requestfailed", request => {
      if (request.method() === "DELETE") deleteFailures.push(request.failure()?.errorText);
    });
    await page.goto(home);
    if (kind === "oauth") {
      const revoke = page.getByRole("button", { name: "Synthetic agent 연결 해제", exact: true });
      await revoke.click();
      const confirmation = page.getByRole("region", { name: "연결 해제 확인" });
      await confirmation.getByRole("button", { name: "연결 유지" }).click();
      assert.ok(await revoke.evaluate(button => button === document.activeElement));
      assert.equal(deletes, 0);
      await revoke.click();
      await confirmation.getByRole("button", { name: "연결 해제 확인", exact: true }).click();
    } else {
      await page.getByRole("button", { name: "스킬 배정 관리", exact: true }).click();
      await page.getByRole("button", { name: "Synthetic skill 배정 해제" }).click();
    }
    if (recover) {
      const recent = page.getByRole("region", { name: "직전 해제 요청" });
      await recent.getByText(kind === "oauth" ? /현재 상태: 활성/ : /현재 상태: 이 버전이 배정되어 있습니다/).waitFor();
      await page.reload();
    } else if (!rejected) {
      await received.promise; // Hold only DELETE; the navigation and subsequent GET remain unblocked.
      if (exit === "close") {
        await page.close();
        assert.ok(page.isClosed());
        page = await context.newPage();
        page.setDefaultTimeout(15000);
      } else if (!stay) {
        await page.getByRole("navigation", { name: "대시보드", exact: true }).getByRole("link", { name: "스킬", exact: true }).click();
        await page.waitForURL(`${origin}/skills/`);
      }
      if (!stay) await page.goto(home);
    } else {
      await page.getByText(/요청이 끝났지만 해제가 반영되지 않았습니다/).waitFor();
      await page.goto(home);
    }
    const result = page.getByRole("region", { name: "직전 해제 요청" });
    const expected = rejected ? /요청이 끝났지만 해제가 반영되지 않았습니다/ : /해제 결과를 아직 확인하지 못했습니다/;
    const state = kind === "oauth" ? /현재 상태: 활성/ : /현재 상태: 이 버전이 배정되어 있습니다/;
    if (!stay) await result.getByText(state).waitFor();
    await result.getByText(expected).waitFor();
    if (!stay && kind === "oauth") {
      const revoke = page.getByRole("button", { name: "Synthetic agent 연결 해제", exact: true });
      assert.equal(await revoke.isEnabled(), rejected, "Only a confirmed rejection can enable retry");
    }
    const panel = stay ? await page.getByRole("region", { name: "스킬 배정 관리" }).elementHandle() : null;
    for (let check = 0; check < (stay ? 2 : 1); check++) {
      const before = reads;
      await result.getByRole("button", { name: "상태 다시 확인" }).click();
      await result.getByText(state).waitFor();
      await result.getByText(expected).waitFor();
      assert.ok(reads > before);
      assert.equal(deletes, 1);
      if (panel) assert.ok(await panel.evaluate(node => node.isConnected), "Status check remounted the assignment panel");
    }
    const dismiss = result.getByRole("button", { name: "결과 닫기", exact: true });
    if (recover) {
      const reopen = kind === "oauth"
        ? page.getByRole("button", { name: "Synthetic agent 연결 해제", exact: true })
        : page.getByRole("button", { name: "Synthetic skill 배정 해제" });
      await reopen.waitFor();
      assert.equal(await reopen.isEnabled(), false);
      const before = reads;
      await dismiss.click();
      await result.waitFor({ state: "detached" });
      assert.equal(reads, before, "Closing the result does not request server state");
      assert.equal(deletes, 1, "Closing the result does not send another DELETE");
      assert.equal(await reopen.isEnabled(), true);
      await page.reload();
      await reopen.waitFor();
      assert.equal(await result.count(), 0, "The dismissed result does not return on reload");
      assert.equal(await reopen.isEnabled(), true);
      applied = true;
      release.resolve();
      await reopen.click();
      if (kind === "oauth") await page.getByRole("button", { name: "연결 해제 확인", exact: true }).click();
      await result.getByText("직전 결과: 해제 완료").waitFor();
      assert.equal(deletes, 2, "A new DELETE requires explicit user action");
    } else if (stay) {
      assert.equal(await dismiss.count(), 0, "An in-flight request remains tracked even after a successful GET");
      const finished = page.waitForEvent("requestfinished", request => request.method() === "DELETE");
      applied = true;
      release.resolve();
      await Promise.all([
        finished,
        page.getByText("스킬 배정을 해제했습니다.", { exact: false }).waitFor(),
        result.getByText("직전 결과: 해제 완료").waitFor(),
      ]);
      assert.deepEqual(deleteFailures, []);
      assert.equal(deletes, 1);
    } else if (!rejected) {
      applied = true;
      await result.getByRole("button", { name: "상태 다시 확인" }).click();
      await result.getByText("직전 결과: 해제 완료").waitFor();
      assert.equal(deletes, 1);
    }
    console.log(`PASS ${kind} ${exit}: confirmed current state and result; ${deletes} DELETE`);
  } finally { release.resolve(); await context.close(); }
}

try {
  await scenario("assignment", "stay");
  for (const kind of ["oauth", "assignment"]) {
    for (const exit of ["recover", "navigate", "close", "rejected"]) await scenario(kind, exit);
  }
} finally { await browser.close(); }
