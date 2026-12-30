import assert from "node:assert/strict";
import test from "node:test";
import { loadViews } from "./helpers/t10-dom.mjs";

const { batchedFetch } = await loadViews('export { batchedFetch } from "./site/src/dashboard/batch.ts";');

test("more sources than one Pages request may serve are split, and every read gets its own answer", async t => {
  const sent = [];
  t.mock.method(globalThis, "fetch", async (path, init) => {
    const body = JSON.parse(init.body);
    sent.push([path, body.bodies?.length ?? 1]);
    return Response.json(body.bodies ? { answers: body.bodies.map(one => ({ status: 200, body: one })) } : body);
  });
  const answers = await Promise.all(Array.from({ length: 61 }, async (_, id) =>
    (await batchedFetch("/api/dashboard/overview", { method: "POST", body: JSON.stringify({ id }) })).json()));
  assert.deepEqual(answers.map(answer => answer.id), Array.from({ length: 61 }, (_, id) => id));
  assert.deepEqual(sent, [["/api/dashboard/batch", 30], ["/api/dashboard/batch", 30], ["/api/dashboard/overview", 1]]);
});
