import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { loadViews, waitFor } from "./helpers/t10-dom.mjs";
import { installFakeDom } from "./helpers/fake-dom.mjs";

test("the token form opens only from its button and closes on returning to this computer", async t => {
  // Given the real connections page.
  const dom = installFakeDom();
  dom.documentElement.innerHTML = await readFile(new URL("../connections/index.html", import.meta.url), "utf8");
  globalThis.addEventListener ??= dom.defaultView.addEventListener.bind(dom.defaultView);
  t.mock.method(globalThis, "fetch", () => new Promise(() => {}));
  await loadViews('import "./site/src/mcp-connections.ts";');
  const form = dom.querySelector("#pat-disclosure"), open = dom.querySelector("#open-pat-form");
  await waitFor(dom, () => { if (form.hidden) open.click(); return !form.hidden; }, "page handlers");
  const choose = value => dom.querySelector(`#execution-location input[value=${value}]`).click();
  const state = () => [form.hidden, open.getAttribute("aria-expanded")];
  choose("remote");
  choose("local");
  assert.deepEqual(state(), [true, "false"]);
  // When the remote environment is only selected, the form stays closed.
  choose("remote");
  assert.deepEqual(state(), [true, "false"]);
  // Then its button opens it, and the local choice closes it again.
  open.click();
  assert.deepEqual(state(), [false, "true"]);
  choose("local");
  assert.deepEqual(state(), [true, "false"]);
});
