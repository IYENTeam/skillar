import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { build } from "esbuild";
import { importBundle } from "./helpers/import-bundle.mjs";

const bundled = await build({
  stdin: { contents: 'export { readCloudReport } from "./cloud-report.ts";', resolveDir: new URL("../dashboard/", import.meta.url).pathname, loader: "ts" },
  bundle: true, write: false, format: "esm", platform: "browser", target: "es2022",
});
const { readCloudReport } = await importBundle(bundled.outputFiles[0].text);
const digest = value => createHash("sha256").update(value).digest("hex");

/** A report of many small parts; Korean text makes characters cross their borders. */
function report(count) {
  const inputRevision = { sequence: 1, journalThrough: 1, runtimeSequence: 1 }, payload = { text: "보고서".repeat(count * 4) };
  const bytes = Buffer.from(JSON.stringify({ generatedAt: 1, inputRevision, analysisVersion: 1, coverage: {}, sourceCapturedAt: 1,
    sourceReceivedAt: 1, pending: false, payload }));
  const size = Math.ceil(bytes.length / count);
  const parts = Array.from({ length: Math.ceil(bytes.length / size) }, (_, index) => {
    const chunk = bytes.subarray(index * size, (index + 1) * size);
    return { index, bytes: chunk.length, hash: digest(chunk), body: chunk.toString("base64") };
  });
  return { payload, parts, status: { generatedAt: 1, inputRevision, analysisVersion: 1, sourceCapturedAt: 1, sourceReceivedAt: 1,
    result: { parts: parts.length, bytes: bytes.length, hash: digest(bytes) } } };
}
const later = (ms, value) => new Promise(resolve => setTimeout(resolve, ms, value));

test("parts are fetched sixteen at a time and put together in order, whatever order they arrive in", async () => {
  const { payload, parts, status } = report(40);
  let active = 0, most = 0;
  const asked = [];
  const value = await readCloudReport(status, async index => {
    asked.push(index);
    most = Math.max(most, ++active);
    await later((index * 7) % 11);
    active--;
    return parts[index];
  }, new AbortController().signal);
  assert.deepEqual(value, payload);
  assert.equal(most, 16);
  assert.deepEqual(asked.sort((a, b) => a - b), parts.map(part => part.index));
});

test("a refused, wrong, missing or repeated part gives no report and stops the download", async () => {
  const { parts, status } = report(60);
  const forged = { ...parts[3], body: parts[4].body };
  for (const [name, answer] of [
    ["refused", () => { throw new Error("cloud_http_403"); }], ["wrong content", () => forged],
    ["another part", () => parts[4]], ["not a part", () => ({})],
  ]) {
    const asked = [];
    await assert.rejects(readCloudReport(status, async index => {
      asked.push(index);
      await later(2);
      return index === 3 ? answer() : parts[index];
    }, new AbortController().signal), undefined, name);
    await later(30);
    assert.ok(asked.length < parts.length, `${name}: ${asked.length} requests`);
  }
  // Every part is right by itself, the whole is not what the server announced.
  await assert.rejects(readCloudReport({ ...status, result: { ...status.result, parts: parts.length - 1 } },
    async index => parts[index], new AbortController().signal), { code: "cloud_integrity" });
});

test("leaving the page stops the download", async () => {
  const { parts, status } = report(60), controller = new AbortController();
  let asked = 0;
  await assert.rejects(readCloudReport(status, async index => {
    if (++asked === 20) controller.abort();
    await later(1);
    return parts[index];
  }, controller.signal));
  await later(20);
  assert.ok(asked < parts.length);
});
