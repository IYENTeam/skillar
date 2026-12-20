import test from "node:test";
import assert from "node:assert/strict";
import { watch } from "node:fs";
import { mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "vite";
import { buildWithPrune } from "../scripts/build-with-prune.mjs";

// The dashboard CSS is served from an immutable, content-hashed /assets/ URL.
// Pruning must change the hash: an immutable URL whose bytes change between
// deploys keeps serving the stale (superset) CSS from browser and edge caches.
// This test builds once with the full stylesheet and once through the two-pass
// pruned build, and requires different filenames plus a smaller pruned output.

const root = fileURLToPath(new URL("..", import.meta.url));
const source = new URL("../src/dashboard/astryx-source.css", import.meta.url);

<<<<<<< HEAD
// The dashboard's prunable bundle contains Astryx's base layer; other site
// bundles may be larger than the pruned output.
async function dashboardCss() {
=======
// The prunable stylesheet follows the entry that embeds the local dashboard
// views (원문82: /skills/?tab=evidence), so pick the largest CSS asset.
async function dashboardCss(outDir) {
  const assets = join(outDir, "assets");
>>>>>>> cbf2b06 (fix(site): isolate concurrent Astryx pruning builds)
  const names = (await readdir(assets)).filter(name => name.endsWith(".css"));
  assert.ok(names.length > 0, "at least one CSS asset");
  let best = null;
  for (const name of names) {
    const path = join(assets, name);
    const info = { name, size: (await stat(path)).size, text: await readFile(path, "utf8") };
    if (info.text.includes("@layer astryx-base") && (best === null || info.size > best.size)) best = info;
  }
  assert.ok(best, "dashboard Astryx CSS asset");
  return best;
}

test("pruned build emits the dashboard CSS under a different content hash", async t => {
  const dir = await mkdtemp(join(tmpdir(), "site-prune-hash-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const fullOut = join(dir, "full");
  const prunedOut = join(dir, "pruned");
  await build({ root, configLoader: "native", cacheDir: join(dir, "vite-cache"), logLevel: "silent", build: { outDir: fullOut } });
  const unpruned = await dashboardCss(fullOut);

  const original = await readFile(source);
  const writes = [];
  const watcher = watch(source, event => writes.push(event));
  t.after(() => watcher.close());
  await buildWithPrune({ outDir: prunedOut, bundle: config => build({ ...config, logLevel: "silent" }) });
  const pruned = await dashboardCss(prunedOut);
  assert.deepEqual(await readFile(source), original);
  assert.deepEqual(writes, [], "no writes to the tracked CSS during the build");

  assert.notEqual(pruned.name, unpruned.name,
    `immutable filename must change when bytes change (${unpruned.name})`);
  assert.ok(pruned.size < unpruned.size * 0.7,
    `pruned output should be much smaller (${unpruned.size} -> ${pruned.size})`);
  assert.ok(pruned.text.includes(":root"), "theme carrier rules preserved");
  assert.ok(pruned.text.includes("--color-accent"), "accent tokens preserved");
});
