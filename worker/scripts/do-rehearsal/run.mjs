// SPDX-License-Identifier: AGPL-3.0-only
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";

const [phase, file] = process.argv.slice(2);
if (!file || !["before", "after"].includes(phase)) {
  throw Error("Usage: node scripts/do-rehearsal/run.mjs before|after NEW_PRIVATE_BACKUP_FILE");
}
const origin = phase === "before" ? "http://127.0.0.1:8788" : "http://127.0.0.1:8789";
const objects = ["AccountHub", "PrivateSkillCatalog"].flatMap(kind =>
  ["iyen78-fixture-a", "iyen78-fixture-b"].map(account => ({ account, kind })));
const marker = "rehearsal-after-dump";
const marked = { account: "iyen78-fixture-a", kind: "PrivateSkillCatalog" };
async function command({ account, kind }, op, body) {
  const response = await fetch(`${origin}/${account}/${kind}/${op}`, {
    method: "POST", headers: { "X-Skillar-Rehearsal": "iyen78" },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(30_000), redirect: "error",
  });
  if (!response.ok) throw Error(`${kind}/${account}/${op}: HTTP ${response.status}`);
  return response.json();
}
const dumps = () => Promise.all(objects.map(object => command(object, "dump")));
const digest = rows => createHash("sha256").update(JSON.stringify(rows)).digest("hex");
const expectedWithMarker = baseline => baseline.map(snapshot => {
  if (snapshot.kind !== marked.kind || snapshot.account !== marked.account) return snapshot;
  const kv = [...snapshot.kv, [marker, true]].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  return { ...snapshot, kv };
});

if (phase === "before") {
  const empty = await dumps();
  assert(empty.every(row => row.kv.length === 0 && Object.keys(row.sql).length === 0), "Source is not fresh");
  for (const object of objects) await command(object, "seed");
  const baseline = await dumps();
  assert(baseline.every(row => row.kv.length > 0), "Missing fixture data");
  await writeFile(file, JSON.stringify(baseline), { mode: 0o600, flag: "wx" });
  await command(marked, "marker");
  assert.deepEqual(await dumps(), expectedWithMarker(baseline));
  console.log(JSON.stringify({ phase, objects: baseline.length, baseline: digest(baseline), markerWrites: 1 }));
} else {
  const baseline = JSON.parse(await readFile(file, "utf8"));
  const expected = expectedWithMarker(baseline);
  const transferred = await dumps();
  assert.deepEqual(transferred, expected);
  const start = performance.now();
  // Only one object changed. Other snapshots are verified but not rewritten.
  const snapshot = baseline.find(row => row.kind === marked.kind && row.account === marked.account);
  await command(marked, "restore", snapshot);
  const recovered = await dumps();
  assert.deepEqual(recovered, baseline);
  console.log(JSON.stringify({ phase, objects: baseline.length, beforeTransfer: digest(expected),
    afterTransfer: digest(transferred), baseline: digest(baseline), recovered: digest(recovered),
    restoreAndVerifyMs: Math.round(performance.now() - start), lostFixtureWrites: 1 }));
}
