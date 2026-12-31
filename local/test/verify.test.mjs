import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import { parse } from "yaml";
import { verify } from "../../scripts/verify.mjs";

const expectedChecks = [
  ["shared", "bun", ["run", "ci"]],
  ["server", "bun", ["run", "ci"]],
  ["worker", "npm", ["run", "ci"]],
  ["local", "bun", ["run", "ci"]],
  ["site", "npm", ["run", "ci"]],
];

test("shared verifier runs the CI checks from its supplied root", () => {
  const calls = [];
  assert.equal(verify({
    root: "/checkout",
    run: (command, args, options) => {
      calls.push({ command, args, options });
      return { status: 0 };
    },
  }), expectedChecks.length);
  assert.deepEqual(calls.map(({ command, args }) => [command, args]), expectedChecks.map(([, command, args]) => [command, args]));
  assert.deepEqual(calls.map(({ options }) => options.cwd), expectedChecks.map(([directory]) => resolve("/checkout", directory)));
  for (const { options } of calls) {
    assert.equal(options.stdio, "inherit");
    assert.equal(options.env.WRANGLER_SEND_METRICS, "false");
  }
});

test("shared verifier stops at the first failed check", () => {
  let calls = 0;
  assert.throws(() => verify({
    run: () => {
      calls += 1;
      return { status: calls === 2 ? 9 : 0 };
    },
  }), /bun run ci failed \(9\)/);
  assert.equal(calls, 2);
});

test("shared verifier preserves a process-start error and stops immediately", () => {
  let calls = 0;
  const failure = Object.assign(new Error("missing executable"), { code: "ENOENT" });
  assert.throws(() => verify({ run: () => {
    calls += 1;
    return { error: failure, status: null };
  } }), error => error === failure);
  assert.equal(calls, 1);
});

test("runtime workflow runs its read-only jobs side by side", () => {
  const workflow = parse(readFileSync(new URL("../../.github/workflows/runtime.yml", import.meta.url), "utf8"));
  assert.deepEqual(workflow.on.push.branches, ["main", "dev", "feat/dev-tools-mvp"]);
  for (const trigger of [workflow.on.push, workflow.on.pull_request]) {
    assert.ok(trigger.paths.includes("scripts/**"));
    assert.ok(!trigger.paths.includes("desktop/**"));
  }
  assert.deepEqual(workflow.permissions, { contents: "read" });
  assert.equal(workflow.jobs.quick.needs, undefined);
  for (const name of ["unit", "integration", "worker-test", "sidecars"]) assert.equal(workflow.jobs[name].needs, undefined);
  assert.deepEqual(workflow.jobs["worker-test"].strategy.matrix.shard, [1, 2, 3]);
  assert.equal(workflow.jobs["worker-test"].steps.at(-1).env.TEST_SHARD, "${{ matrix.shard }}/3");
  assert.ok(workflow.jobs.quick.steps.some(step => step.run === "bun scripts/check-env-parity.mjs"));
  assert.ok(workflow.jobs.integration.steps.some(step => step.run?.includes("--env dev --dry-run")));
  for (const job of Object.values(workflow.jobs)) {
    assert.equal(job.if, undefined);
    assert.equal(job.permissions, undefined);
    assert.equal(job.environment, undefined);
    assert.ok(!JSON.stringify(job).includes("secrets."));
  }
});

test("desktop validation runs in its own workflow limited to desktop-relevant paths", () => {
  const workflow = parse(readFileSync(new URL("../../.github/workflows/desktop.yml", import.meta.url), "utf8"));
  for (const trigger of [workflow.on.push, workflow.on.pull_request]) assert.ok(trigger.paths.includes("desktop/**"));
  for (const name of ["desktop", "bundle"]) {
    assert.equal(workflow.jobs[name]["runs-on"], "${{ github.event_name == 'pull_request' && 'macos-15-intel' || 'macos-latest' }}");
    assert.equal(workflow.jobs[name].needs, undefined);
  }
});
