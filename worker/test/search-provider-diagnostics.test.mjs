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
      onProviderFailure: failure => reports.push(failure),
    }), error => error instanceof SearchProviderError &&
      error.message === "Search agent provider request failed" && !error.timedOut);
    assert.equal(reports.length, 1);
    const [{ elapsedMs, ...fields }] = reports;
    assert.ok(Number.isFinite(elapsedMs) && elapsedMs >= 0);
    assert.deepEqual(fields, { stage, ...expected });
  });
}

test("valid choices and no-match responses do not emit provider failure diagnostics", async () => {
  for (const [content, matches] of [['[{"id":0,"reason":"valid"}]', [candidate]], ["[]", []]]) {
    const result = await selectSkills({ ...options, fetcher: async () => response(content),
      onProviderFailure: () => assert.fail("unexpected failure diagnostic"),
    });
    assert.deepEqual(result.matches, matches);
  }
});
