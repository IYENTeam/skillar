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

test("runtime workflow runs one ci job per runtime package", () => {
  const workflow = parse(readFileSync(new URL("../../.github/workflows/runtime.yml", import.meta.url), "utf8"));
  assert.deepEqual(workflow.on.push.branches, ["main", "dev", "feat/dev-tools-mvp"]);
  for (const trigger of [workflow.on.push, workflow.on.pull_request]) {
    assert.ok(trigger.paths.includes("scripts/**"));
    assert.ok(!trigger.paths.includes("desktop/**"));
  }
  assert.equal(workflow.permissions.contents, "read");
  assert.ok(!("runtime" in workflow.jobs));
  const ci = { shared: "bun run ci", server: "bun run ci", worker: "npm run ci", local: "bun run ci", site: "npm run ci" };
  for (const [name, run] of Object.entries(ci)) {
    const [checkout, setup, step] = workflow.jobs[name].steps;
    assert.equal(checkout.uses, "actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1");
    assert.equal(setup.uses, "./.github/actions/setup");
    assert.equal(step.run, run);
    assert.equal(step["working-directory"], name);
    assert.equal(workflow.jobs[name].steps.length, 3);
  }
  assert.equal(workflow.jobs.worker.steps[1].with["cache-dependency-path"], "worker/package-lock.json");
  assert.equal(workflow.jobs.site.steps[1].with["cache-dependency-path"], "site/package-lock.json");
});

test("desktop validation runs in its own workflow limited to desktop-relevant paths", () => {
  const workflow = parse(readFileSync(new URL("../../.github/workflows/desktop.yml", import.meta.url), "utf8"));
  for (const trigger of [workflow.on.push, workflow.on.pull_request]) assert.ok(trigger.paths.includes("desktop/**"));
  assert.equal(workflow.jobs.desktop["runs-on"], "macos-latest");
});
