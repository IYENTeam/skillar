import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { retentionCopy } from "../../shared/dist/report-retention.js";
import { snapshotLines } from "../src/dashboard/status.ts";
import { readVersionMetrics } from "../src/skills/version-metrics.ts";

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
  assert.deepEqual([live.loadTotal, live.partial], [1, false]);
  const both = await read([profile("live"), profile("old")]);
  assert.deepEqual([both.loadTotal, both.partial], [1, true]);
});
