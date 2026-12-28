import assert from "node:assert/strict";
import test from "node:test";
import { readPlan } from "../src/read-plan.ts";

const ref = (name) => ({ uri: `skill://private/${name}/v/SKILL.md`, digest: `sha256:${name}` });
const step = (name) => ({ step_id: name, before_action: `use ${name}`, required: [ref(name)] });
const skills = [{ ...ref("a"), invocation: "automatic" }, { ...ref("b"), invocation: "automatic" }, { ...ref("x"), invocation: "explicit" }];

test("reads a set in read-plan order and leaves explicit skills unread", async () => {
  const reads = [];
  const plan = await readPlan([step("b"), step("x"), step("a")], skills, async uri => { reads.push(uri); return uri; });
  assert.deepEqual(reads, [ref("b").uri, ref("a").uri]);
  assert.deepEqual(plan[1].needs_explicit_request, [ref("x").uri]);
});

test("applies nothing when a later read fails or a step is outside the set", async () => {
  await assert.rejects(readPlan([step("a"), step("b")], skills, async uri => { if (uri === ref("b").uri) throw new Error("gone"); }));
  await assert.rejects(readPlan([step("z")], skills, async () => {}));
});
