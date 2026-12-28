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
  ["content_prose", () => response("private-response", "chatcmpl_private-id"), { httpStatus: 200 }],
  ["content_fence", () => response("```\nprivate-response\n```"), { httpStatus: 200, completionId }],
  ["content_json", () => response('[{"id":0,"reason":"private-reason"},]'), { httpStatus: 200, completionId }],
  ["content_cut", () => response('```json\n[{"id":0,"reason":"private-rea'), { httpStatus: 200, completionId }],
  ["content_multiple", () => response('[{"id":0,"reason":"a"}] or [{"id":0,"reason":"b"}]'), { httpStatus: 200, completionId }],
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
      now = startedAtMs + 20_000;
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
    assert.deepEqual(timeout.mock.calls[0].arguments, [20_000]);
    assert.deepEqual(reports, [{ outcome: "failure", stage: "timeout", startedAtMs, elapsedMs: 20_000,
      ...(afterHeaders ? { headersElapsedMs: 100, httpStatus: 200 } : {}) }]);
  });
}

const selection = '[{"id":1,"reason":"see [0] and \\"{\\""}]';
const candidates = [candidate, { ...candidate, name: "second" }];
const select = async (content, overrides = {}) => {
  const reports = [];
  const result = await selectSkills({ ...options, candidates: () => candidates, ...overrides,
    fetcher: async () => response(content), onProviderDiagnostic: report => reports.push(report) })
    .then(({ matches }) => matches.map(match => candidates.indexOf(match)), error => {
      assert.ok(error instanceof SearchProviderError);
      return "refused";
    });
  return { result, report: reports[0] };
};

for (const [name, content, answer] of [
  ["a json fence", `\`\`\`json\n${selection}\n\`\`\``, "fence"],
  ["a fence with text around it", `Here you are:\n\`\`\`\n${selection}\n\`\`\`\nDone.`, "fence"],
  ["text before", `For [PR 코드 리뷰] and {this task}:\n${selection}`, "prose"],
  ["text after", `${selection}\n\nBoth fit the "next" action.`, "prose"],
  ["an array of another shape beside it", `Tags ["a"] and [3]: ${selection}`, "prose"],
]) {
  test(`an answer with one array inside ${name} is accepted`, async () => {
    const { result, report } = await select(content);
    assert.deepEqual(result, [1]);
    assert.equal(report.outcome, "success");
    assert.equal(report.answer, answer);
    assert.equal(JSON.stringify(report).includes("see"), false);
  });
}

for (const [name, content, stage] of [
  ["two different arrays", `${selection} or [{"id":0,"reason":"x"}]`, "content_multiple"],
  ["an empty array and a selection", `[] or ${selection}`, "content_multiple"],
  ["a selection followed by a cut one", `${selection} or [{"id":0,"rea`, "content_cut"],
  ["an array inside a fenced object", `\`\`\`json\n{"rejected":${selection}}\n\`\`\``, "content_fence"],
  ["an array inside a cut object", `Result: {"rejected":${selection},"sel`, "content_cut"],
  ["an array inside another array", `Result: [${selection}]`, "content_prose"],
  ["bare IDs where reasons were asked for", "Take [1].", "content_prose"],
  ["only unknown IDs", 'Take [{"id":9,"reason":"x"}].', "candidate_ids"],
]) {
  test(`an answer with ${name} is refused`, async () => {
    const { result, report } = await select(content);
    assert.equal(result, "refused");
    assert.equal(report.stage, stage);
  });
}

test("embedded answers without reasons keep the ID checks", async () => {
  const plain = { explain: false };
  assert.deepEqual((await select("```json\n[1, 9, 1, 0]\n```", plain)).result, [1, 0]);
  assert.deepEqual((await select("None match: []", plain)).result, []);
  assert.equal((await select("[1] or [0]", plain)).report.stage, "content_multiple");
});

test("no eligible candidates skips provider diagnostics", async () => {
  const result = await selectSkills({ ...options, candidates: () => [],
    fetcher: () => assert.fail("unexpected fetch"),
    onProviderDiagnostic: () => assert.fail("unexpected diagnostic"),
  });
  assert.deepEqual(result.matches, []);
});

const plan = '{"ranked":[{"id":0,"reason":"private-reason"}],"axes":[],"read_plan":[]}';
for (const [name, answer, content] of [
  ["a code fence", "fence", "```json\n" + plan + "\n```"],
  ["a preface", "prose", "private-preface " + plan],
  ["an epilogue", "prose", plan + " private-epilogue"],
  ["ordinary brackets around it", "prose", "Picked [0] for {this task}: " + plan],
]) {
  test(`a discovery answer with ${name} is accepted`, async () => {
    const reports = [];
    const result = await selectSkills({ ...options, discovery: true, fetcher: async () => response(content),
      onProviderDiagnostic: diagnostic => reports.push(diagnostic) });
    assert.equal(result.matches.length, 1);
    assert.ok(result.plan);
    assert.deepEqual([reports[0].outcome, reports[0].answer], ["success", answer]);
    assert.ok(!JSON.stringify(reports).includes("private-"));
  });
}

for (const [name, detail, stage, content] of [
  ["a cut object", "cut_object", "content_cut", "private-preface " + plan.slice(0, -1)],
  ["two objects", "multiple_objects", "content_multiple", plan + "\n" + plan],
  ["a second unrelated object", "multiple_objects", "content_multiple", plan + ' {"private-note":1}'],
  ["a broken object", "invalid_json", "content_json", plan.replace("[]}", "[],}")],
  ["an object inside an array", "no_object", "content_json", "private-preface [" + plan + "]"],
  ["no axes in a fence", "selection", "content_shape", '```json\n{"ranked":[]}\n```'],
  ["no axes", "selection", "content_shape", '{"ranked":[]}'],
  ["a bad axis", "axis", "content_shape", '{"ranked":[],"axes":[{"id":"Private Axis","candidates":[]}],"read_plan":[]}'],
]) {
  test(`a discovery answer with ${name} is refused with the fixed detail ${detail}`, async () => {
    const reports = [];
    await assert.rejects(selectSkills({ ...options, discovery: true, fetcher: async () => response(content),
      onProviderDiagnostic: diagnostic => reports.push(diagnostic) }), SearchProviderError);
    assert.deepEqual([reports[0].stage, reports[0].detail], [stage, detail]);
    assert.ok(!JSON.stringify(reports).includes("private-"));
  });
}

test("only a discovery request is told to answer with one raw object", async () => {
  const prompts = [];
  for (const discovery of [true, false]) {
    await selectSkills({ ...options, discovery, fetcher: async (_url, init) => {
      prompts.push(JSON.parse(init.body).messages[0].content);
      return response(discovery ? plan : "[0]");
    } });
  }
  assert.ok(prompts[0].includes("one raw JSON object") && prompts[0].includes("no code fence"));
  assert.ok(!prompts[1].includes("one raw JSON object"));
});
