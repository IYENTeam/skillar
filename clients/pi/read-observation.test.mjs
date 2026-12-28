import assert from "node:assert/strict";
import { test } from "node:test";
import { classifyRead } from "./read-observation.mjs";

const ref = { uri: "skill://private/fixture/SKILL.md", digest: "fixture-digest", stepId: "step-1" };
const read = { type: "read", uri: ref.uri, digest: ref.digest, toolCallId: "read-1" };
const delivered = { type: "delivered", toolCallId: "read-1" };
const action = { type: "action", stepId: ref.stepId };
const end = { type: "end", normal: true };

for (const [index, [expected, events]] of [
  ["on_time", [read, delivered, action, end]],
  ["late", [read, action, delivered, end]],
  ["failed", [read, { ...delivered, type: "read_failed" }, action, end]],
  ["unread", [action, end]],
  ["unknown", [read, action, end]],
  ["unknown", [read, delivered, action]],
  ["unknown", [read, delivered, end]],
  ["unknown", [action, { ...end, normal: false }]],
  ["unknown", [read, delivered, { type: "gap" }, action, end]],
].entries()) {
  test(`sequence ${index} is ${expected}`, () => {
    assert.equal(classifyRead(events.map((event, seq) => ({ ...event, seq })), ref), expected);
  });
}
