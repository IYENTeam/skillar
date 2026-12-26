// SPDX-License-Identifier: AGPL-3.0-only
import assert from "node:assert/strict";
import test from "node:test";
import { mcpSearchTiming } from "../src/private-skills/search-timing.ts";

const requestId = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const start = 1_790_000_000_000;

test("Activity timing omits unobserved milestones and does not report unactivated searches", t => {
  let now = start + 4;
  t.mock.method(Date, "now", () => now);
  const info = t.mock.method(console, "info", () => {});
  const timing = mcpSearchTiming(`${requestId}:${start}:${start + 1}`, start + 3);
  timing.mark("doEnteredAtMs");
  timing.report();
  assert.equal(info.mock.callCount(), 0);
  timing.activate(false);
  now += 7;
  timing.report();
  assert.deepEqual(info.mock.calls.map(call => call.arguments), [[{
    event: "mcp_search_activity_timing", requestId, discoveryV1: false, activityReceivedAtMs: start,
    doDispatchedAtMs: start + 1, doFetchAtMs: start + 3, doEnteredAtMs: start + 4, doFinishedAtMs: start + 11,
  }]]);
});

test("Activity timing accepts only a random-ID envelope with ordered gateway timestamps", () => {
  for (const value of [null, `private-text:${start}:${start + 1}`, `${requestId}:${start}:${start - 1}`]) {
    assert.equal(mcpSearchTiming(value, start + 2), undefined);
  }
});
