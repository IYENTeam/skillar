import test from "node:test";
import assert from "node:assert/strict";
import { watch } from "node:fs";
import { appendFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { build } from "vite";
import { buildWithPrune } from "../scripts/build-with-prune.mjs";

const source = new URL("../src/dashboard/astryx-source.css", import.meta.url);

for (const failB of [false, true]) {
  test(`overlapping prune builds: second build ${failB ? "fails validation" : "succeeds"}`, async t => {
    const dir = await mkdtemp(join(tmpdir(), "site-prune-test-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const dist = join(dir, "dist");
    await mkdir(dist);
    await writeFile(join(dist, "build-marker"), "previous");
    const original = await readFile(source);
    const writes = [];
    const watcher = watch(source, event => writes.push(event));
    t.after(() => watcher.close());
    const check = async expected => {
      assert.deepEqual(await readFile(source), original);
      assert.equal(await readFile(join(dist, "build-marker"), "utf8"), expected);
    };

    const aReady = Promise.withResolvers();
    const aGo = Promise.withResolvers();
    const bReady = Promise.withResolvers();
    const bGo = Promise.withResolvers();
    const staged = {};
    const start = (label, ready, go) => {
      const finished = buildWithPrune({ outDir: dist, bundle: async config => {
        await build({ ...config, logLevel: "silent" });
        const output = config.build.outDir;
        if (basename(output) !== "pruned") return;
        staged[label] = output;
        await writeFile(join(output, "build-marker"), label);
        if (label === "B" && failB) {
          // Force the real final guard to reject B after both passes emitted.
          const full = await readFile(new URL(import.meta.resolve("@astryxdesign/core/astryx.css")), "utf8");
          const atomic = full.match(/\.(x[0-9a-z]{5,8})\b/)[1];
          const assets = join(output, "assets");
          await appendFile(join(assets, "fail-validation.js"), `/* ${atomic} */`);
          for (const name of await readdir(assets)) {
            if (name.endsWith(".css")) await writeFile(join(assets, name), "");
          }
        }
        ready.resolve();
        await go.promise;
      } });
      finished.catch(ready.reject);
      return finished;
    };

    let a, b;
    try {
      await check("previous");
      a = start("A", aReady, aGo);
      // Recreate the original order: B starts after A emitted pass 2,
      // then finishes only after A publishes.
      await aReady.promise;
      await check("previous");
      b = start("B", bReady, bGo);
      await bReady.promise;
      await check("previous");
      assert.notEqual(staged.A, staged.B);
      assert.equal(await readFile(join(staged.A, "build-marker"), "utf8"), "A");
      assert.equal(await readFile(join(staged.B, "build-marker"), "utf8"), "B");
      aGo.resolve();
      await a;
      await check("A");
      const aAssets = await readdir(join(dist, "assets"));
      const aFiles = await Promise.all(aAssets.map(name => readFile(join(dist, "assets", name))));
      assert.equal(await readFile(join(staged.B, "build-marker"), "utf8"), "B");
      bGo.resolve();
      if (failB) {
        await assert.rejects(b, /final CSS lost referenced classes/);
        await check("A");
        assert.deepEqual(await readdir(join(dist, "assets")), aAssets);
        assert.deepEqual(await Promise.all(aAssets.map(name => readFile(join(dist, "assets", name)))), aFiles);
      } else {
        await b;
        await check("B");
      }
      assert.deepEqual(writes, [], "no writes to the checked-in CSS even during either pass");
      assert.deepEqual(await readdir(dir), ["dist"], "temporary output and lock are cleaned up");
    } finally {
      aGo.resolve();
      bGo.resolve();
      await Promise.allSettled([a, b]);
    }
  });
}
