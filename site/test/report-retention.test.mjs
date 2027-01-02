import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { reportPressureCopy, retentionCopy } from "../../shared/dist/report-retention.js";
import { loadViews, mount, waitFor } from "./helpers/t10-dom.mjs";
import { snapshotLines } from "../src/dashboard/status.ts";
import { readVersionMetrics } from "../src/skills/version-metrics.ts";

const { VersionMetricsPanel } = await loadViews('export { VersionMetricsPanel } from "./site/src/skills/version-metrics-panel.ts";');
const inputRevision = { sequence: 1, journalThrough: 1, runtimeSequence: 1 };
const status = { schemaVersion: 1, state: "failed", generatedAt: 1, sourceCapturedAt: 1, sourceReceivedAt: 1,
  inputRevision, analysisVersion: 1, stale: false, pending: false, error: "report_expired", result: null };
const profile = deviceId => ({ deviceId, sourceDomain: "x", sourceSequence: 1, journalThrough: 1, runtimeSequence: 1,
  capturedAtMs: 1, receivedAtMs: 1, availability: "ready" });

test("the source status explains an expired report without asking to retry", () => {
  const line = snapshotLines(profile("d"), { ...status, jobId: crypto.randomUUID() }).find(item => item.term === "실패");
  assert.equal(line.detail, retentionCopy.all);
});

test("version metrics keep the live source and say an expired one is left out", async t => {
  const original = globalThis.fetch, bodies = new Map();
  t.after(() => { globalThis.fetch = original; });
  const skill = crypto.randomUUID(), digest = "a".repeat(64);
  globalThis.fetch = async (path, init) => {
    const body = JSON.parse(init.body);
    if (path.endsWith("/result")) return Response.json(bodies.get(body.jobId));
    const jobId = body.requestId;
    if (body.profile.deviceId === "removed") return Response.json({ error: "report_removed" }, { status: 410 });
    if (body.profile.deviceId === "old") return Response.json({ ...status, jobId });
    const payload = body.query.kind === "sessions" ? [{ id: "s", runtime: "codex", startedAt: 1 }] :
      [{ ts: 1, kind: "load", detail: { uri: `skill://private/${skill}/${digest}/SKILL.md` } }];
    const bytes = Buffer.from(JSON.stringify({ generatedAt: 1, inputRevision, analysisVersion: 1, coverage: { complete: true },
      sourceCapturedAt: 1, sourceReceivedAt: 1, pending: false, payload }));
    const hash = createHash("sha256").update(bytes).digest("hex");
    bodies.set(jobId, { index: 0, bytes: bytes.length, hash, body: bytes.toString("base64") });
    return Response.json({ ...status, jobId, state: "complete", error: null, result: { parts: 1, bytes: bytes.length, hash } });
  };
  const read = profiles => readVersionMetrics(profiles, skill, digest, 0, 10, new AbortController().signal);
  const live = await read([profile("live")]);
  assert.deepEqual([live.loadTotal, live.partial, live.gone], [1, false, null]);
  const both = await read([profile("live"), profile("old")]);
  assert.deepEqual([both.loadTotal, both.partial, both.gone], [1, true, null]);
  assert.equal((await read([profile("old")])).gone, "보존 기간이 지나 기록을 볼 수 없습니다");
  // The start request itself answers 410 when every original was deleted.
  assert.equal((await read([profile("removed")])).gone, "원본 기록이 지워져 볼 수 없습니다");
});

test("the metrics panel never shows zero sessions when every source is expired", async t => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  globalThis.fetch = async (path, init) => path.endsWith("/profiles")
    ? Response.json({ schemaVersion: 1, ingestEnabled: true, devices: [], profiles: [profile("old")] })
    : Response.json({ ...status, jobId: JSON.parse(init.body).requestId });
  const { dom, container } = await mount(t, VersionMetricsPanel, {
    detail: { skill: { skillId: crypto.randomUUID() }, versions: [] }, before: "a".repeat(64), after: "b".repeat(64),
    signal: new AbortController().signal, onUnauthorized() {} });
  await waitFor(dom, () => container.textContent.includes(retentionCopy.all), "expired message");
  assert.equal(container.textContent.split(retentionCopy.all).length, 2);
  for (const text of [retentionCopy.partial, "읽은 세션이 없습니다", "다시 시도"]) assert.equal(container.textContent.includes(text), false);
});

test("the metrics panel names a source with too many records and offers no retry", async t => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  globalThis.fetch = async (path, init) => path.endsWith("/profiles")
    ? Response.json({ schemaVersion: 1, ingestEnabled: true, devices: [], profiles: [profile("big")] })
    : Response.json({ ...status, error: "report_pressure", jobId: JSON.parse(init.body).requestId });
  const { dom, container } = await mount(t, VersionMetricsPanel, {
    detail: { skill: { skillId: crypto.randomUUID() }, versions: [] }, before: "a".repeat(64), after: "b".repeat(64),
    signal: new AbortController().signal, onUnauthorized() {} });
  await waitFor(dom, () => container.textContent.includes(reportPressureCopy), "reason");
  assert.equal(container.textContent.includes("다시 시도"), false);
});
