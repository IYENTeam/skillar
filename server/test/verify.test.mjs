import assert from "node:assert/strict";
import test from "node:test";
import { resolve } from "node:path";
import { verify } from "../../scripts/verify.mjs";

test("runtime verification runs every package's ci script from the selected checkout", () => {
  const calls = [];
  const root = resolve("/fixture checkout");
  verify({ root, run: (command, args, options) => {
    calls.push([command, args, options.cwd]);
    assert.equal(options.stdio, "inherit");
    assert.equal(options.env.WRANGLER_SEND_METRICS, "false");
    return { status: 0 };
  } });
  assert.deepEqual(calls, [
    ["bun", ["run", "ci"], resolve(root, "shared")],
    ["bun", ["run", "ci"], resolve(root, "server")],
    ["npm", ["run", "ci"], resolve(root, "worker")],
    ["bun", ["run", "ci"], resolve(root, "local")],
    ["npm", ["run", "ci"], resolve(root, "site")],
  ]);
});

test("verification stops at the first failed check", () => {
  let calls = 0;
  assert.throws(() => verify({ run: () => ({ status: ++calls === 3 ? 7 : 0 }) }));
  assert.equal(calls, 3);
});

test("verification surfaces process-start errors without running later checks", () => {
  let calls = 0;
  const failure = Object.assign(new Error("fixture executable is missing"), { code: "ENOENT" });
  assert.throws(() => verify({ run: () => {
    calls++;
    return { error: failure, status: null };
  } }), error => error === failure);
  assert.equal(calls, 1);
});
