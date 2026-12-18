// SPDX-License-Identifier: AGPL-3.0-only
import assert from "node:assert/strict";
import test from "node:test";
import { SearchProviderError, selectSkills } from "../../shared/search/agent.ts";

const completionId = `chatcmpl_${"a".repeat(32)}`;
const candidate = { name: "private-name", description: "private-description", automatic: false };
const options = {
  settings: {
    SKILLAR_SEARCH_BASE_URL: "https://provider.example",
    SKILLAR_SEARCH_API_KEY: "private-key",
    SKILLAR_SEARCH_MODEL: "fixture",
  },
  query: "private-task", mode: "explicit", explain: true, candidates: () => [candidate],
};
const response = (content, id = completionId) => Response.json({ id, choices: [{ message: { content } }] });

for (const [stage, makeResponse, expected] of [
  ["fetch", () => { throw new Error("private-transport-error"); }, {}],
  ["http_status", () => new Response("private-response", { status: 429 }), { httpStatus: 429 }],
  ["response_json", () => new Response("private-response"), { httpStatus: 200 }],
  ["content_type", () => response(null), { httpStatus: 200, completionId }],
  ["content_empty", () => response("  "), { httpStatus: 200, completionId }],
  ["content_json", () => response("private-response", "chatcmpl_private-id"), { httpStatus: 200 }],
  ["content_shape", () => response('{}'), { httpStatus: 200, completionId }],
  ["candidate_ids", () => response('[{"id":1,"reason":"private-reason"}]'), { httpStatus: 200, completionId }],
]) {
  test(`provider failure reports only safe metadata for ${stage}`, async () => {
    const reports = [];
    await assert.rejects(selectSkills({ ...options, fetcher: async () => makeResponse(),
      onProviderDiagnostic: diagnostic => reports.push(diagnostic),
    }), error => error instanceof SearchProviderError &&
      error.message === "Search agent provider request failed" && !error.timedOut);
    assert.equal(reports.length, 1);
    const [{ startedAtMs, elapsedMs, headersElapsedMs, bodyElapsedMs, ...fields }] = reports;
    assert.ok(Number.isSafeInteger(startedAtMs) && startedAtMs > 0);
    assert.ok(Number.isFinite(elapsedMs) && elapsedMs >= 0);
    if (stage === "fetch") assert.equal(headersElapsedMs, undefined);
    else assert.ok(Number.isFinite(headersElapsedMs) && headersElapsedMs <= elapsedMs);
    if (stage === "fetch" || stage === "http_status") assert.equal(bodyElapsedMs, undefined);
    else assert.ok(Number.isFinite(bodyElapsedMs) && bodyElapsedMs >= headersElapsedMs && bodyElapsedMs <= elapsedMs);
    assert.deepEqual(fields, { outcome: "failure", stage, ...expected });
  });
}

test("provider success reports both milestones and does not log candidate or response content", async t => {
  const startedAtMs = 1_790_000_000_000;
  let now = startedAtMs;
  t.mock.method(Date, "now", () => now);
  const reports = [];
  const result = await selectSkills({ ...options, fetcher: async () => {
    now += 300;
    const body = new ReadableStream({ pull(controller) {
      now += 500;
      controller.enqueue(new TextEncoder().encode(JSON.stringify({ id: completionId, choices: [
        { message: { content: '[{"id":0,"reason":"private-reason"}]' } },
      ] })));
      controller.close();
    } }, { highWaterMark: 0 });
    return new Response(body);
  }, onProviderDiagnostic: diagnostic => reports.push(diagnostic) });
  assert.deepEqual(reports, [{ outcome: "success", startedAtMs,
    headersElapsedMs: 300, bodyElapsedMs: 800, elapsedMs: 800, httpStatus: 200, completionId }]);
  assert.deepEqual(result.matches, [candidate]);
  assert.equal(result.reasons.get(candidate), "private-reason");
});

for (const afterHeaders of [false, true]) {
  test(`provider timeout ${afterHeaders ? "after" : "before"} headers omits unobserved milestones`, async t => {
    const startedAtMs = 1_790_000_000_000;
    let now = startedAtMs;
    const controller = new AbortController();
    t.mock.method(Date, "now", () => now);
    const timeout = t.mock.method(AbortSignal, "timeout", () => controller.signal);
    const abort = () => {
      now = startedAtMs + 12_000;
      controller.abort(new DOMException("fixture timeout", "TimeoutError"));
      return controller.signal.reason;
    };
    const reports = [];
    await assert.rejects(selectSkills({ ...options, fetcher: async () => {
      if (!afterHeaders) throw abort();
      now += 100;
      return new Response(new ReadableStream({ pull(stream) { stream.error(abort()); } }, { highWaterMark: 0 }));
    }, onProviderDiagnostic: diagnostic => reports.push(diagnostic) }), error =>
      error instanceof SearchProviderError && error.timedOut);
    assert.equal(timeout.mock.callCount(), 1);
    assert.deepEqual(timeout.mock.calls[0].arguments, [12_000]);
    assert.deepEqual(reports, [{ outcome: "failure", stage: "timeout", startedAtMs, elapsedMs: 12_000,
      ...(afterHeaders ? { headersElapsedMs: 100, httpStatus: 200 } : {}) }]);
  });
}

test("no eligible candidates skips provider diagnostics", async () => {
  const result = await selectSkills({ ...options, candidates: () => [],
    fetcher: () => assert.fail("unexpected fetch"),
    onProviderDiagnostic: () => assert.fail("unexpected diagnostic"),
  });
  assert.deepEqual(result.matches, []);
});
