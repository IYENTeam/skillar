import assert from "node:assert/strict";
import test from "node:test";
import { act, all, buttonNamed, byTag, input, loadViews, mount, submit, waitFor } from "./helpers/t10-dom.mjs";

const { ConnectionAssignments } = await loadViews('export { ConnectionAssignments } from "./site/src/connection-assignments.ts";');
const connectionId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const skillId = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const oldDigest = "a".repeat(64);
const digest = "b".repeat(64);
const shelfPath = "/api/mcp/skill-shelf";
const skill = { skillId, name: "Test skill", description: "Fixture", head: { digest, revision: 2 }, updatedAt: 1000 };

for (const method of ["PUT", "DELETE"]) {
  test(`${method}: successful assignment change hides the stale list and retries only the read`, async t => {
    const refresh = Promise.withResolvers();
    const changes = [];
    let reads = 0;
    t.mock.method(globalThis, "fetch", async (path, init) => {
      switch (path) {
        case shelfPath: {
          assert.equal(init.method, "GET");
          reads += 1;
          if (reads === 2) return refresh.promise;
          const assignments = reads === 1 ? [{ connectionId, skillId, digest: oldDigest }]
            : method === "PUT" ? [{ connectionId, skillId, digest }] : [];
          return Response.json({ skills: [{ skillId }], assignments });
        }
        case `${shelfPath}/assignments`:
          changes.push([init.method, JSON.parse(init.body)]);
          return Response.json({ ok: true });
        case "/api/skills": return Response.json({ revision: 2, skills: [skill] });
        case `/api/skills/${skillId}`: return Response.json({ skill, versions: [{ digest, createdAt: 1000, pinned: false }] });
        default: assert.fail(`Unexpected request: ${path}`);
      }
    });
    const { container, dom } = await mount(t, ConnectionAssignments, {
      connection: { connectionId, name: "Claude Code", expiresAt: 4102444800 },
      onUnauthorized: () => assert.fail("Unexpected sign-out"), onExpired: () => assert.fail("Unexpected expiry"),
    });
    const hasDigest = value => byTag(container, "code").some(node => node.textContent === value);
    await waitFor(dom, () => hasDigest(oldDigest), "initial assignment");
    if (method === "PUT") {
      await input(byTag(container, "select")[0], skillId, "change");
      await waitFor(dom, () => byTag(container, "select").length === 2, "version picker");
      await input(byTag(container, "select")[1], digest, "change");
      await submit(byTag(container, "form")[0]);
    } else {
      await act(() => buttonNamed(container, "배정 해제")[0].click());
    }
    const notice = method === "PUT" ? "선택한 스킬 버전을 배정했습니다." : "스킬 배정을 해제했습니다.";
    assert.ok(container.textContent.includes(notice));
    assert.equal(hasDigest(oldDigest), false, "hide the old list while refreshing");
    await act(() => refresh.resolve(new Response(null, { status: 503 })));
    assert.ok(container.textContent.includes(notice));
    assert.match(all(container, node => node.getAttribute("role") === "alert")[0].textContent, /최신 배정 목록을 불러오지 못했습니다/);
    assert.equal(hasDigest(oldDigest), false, "do not restore the old list on failure");
    await act(() => buttonNamed(container, "다시 불러오기")[0].click());
    assert.equal(all(container, node => node.getAttribute("role") === "alert").length, 0);
    assert.equal(reads, 3);
    assert.deepEqual(changes, [[method, { connectionId, skillId, ...(method === "PUT" ? { digest } : {}) }]]);
    if (method === "PUT") assert.ok(hasDigest(digest));
    else assert.match(container.textContent, /배정된 스킬 없음/);
  });
}
