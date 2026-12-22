// Build with the full Astryx CSS to collect class references, then rebuild
// with the pruned CSS so the immutable asset URL hashes the bytes served.
import { renameSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, rmdir, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build, normalizePath } from "vite";
import { pruneAstryxCss } from "../../local/dashboard/design/astryx-vendor/prune.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const wrapper = normalizePath(join(root, "src/dashboard/astryx-source.css"));
const fullCss = fileURLToPath(import.meta.resolve("@astryxdesign/core/astryx.css"));
const FULL_IMPORT = '@import "@astryxdesign/core/astryx.css";\n';

async function collectHtml(dir) {
  const out = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const child = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...await collectHtml(child));
    else if (entry.name.endsWith(".html")) out.push(child);
  }
  return out;
}

async function corpusPaths(dist) {
  const assets = join(dist, "assets");
  const names = await readdir(assets);
  const jsPaths = names.filter(name => name.endsWith(".js")).map(name => join(assets, name));
  if (!jsPaths.length) throw new Error("build-with-prune: no JS assets found - vite build emitted nothing");
  return [...jsPaths, ...await collectHtml(dist)];
}

async function verify(dist) {
  const assets = join(dist, "assets");
  // Guard: no atomic class referenced by the final JS may lose its last rule.
  const full = await readFile(fullCss, "utf8");
  let finalJs = "";
  for (const path of await corpusPaths(dist)) finalJs += await readFile(path, "utf8");
  let finalCss = "";
  for (const name of await readdir(assets)) if (name.endsWith(".css")) finalCss += await readFile(join(assets, name), "utf8");
  const missing = [...new Set([...finalJs.matchAll(/x[0-9a-z]{5,8}/g)].map(match => match[0]))]
    .filter(name => new RegExp(`\\.${name}\\b`).test(full) && !new RegExp(`\\.${name}\\b`).test(finalCss));
  if (missing.length) throw new Error(`build-with-prune: final CSS lost referenced classes: ${missing.slice(0, 5).join(", ")}`);
}

async function acquirePublishLock(lock) {
  const deadline = Date.now() + 10_000;
  for (;;) {
    try {
      await mkdir(lock);
      return;
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      if (Date.now() >= deadline) throw new Error(`build-with-prune: publish lock busy: ${lock}`);
      await delay(50);
    }
  }
}

export async function buildWithPrune({ outDir = join(root, "dist"), bundle = build } = {}) {
  // Stage next to the destination so publication can use directory renames.
  const work = await mkdtemp(join(dirname(outDir), ".build-prune-"));
  const css = join(work, "astryx-source.css");
  const full = join(work, "full");
  const pruned = join(work, "pruned");
  const previous = join(work, "previous");
  const lock = join(dirname(outDir), `.build-prune-${basename(outDir)}.lock`);
  let preserveBackup = false;
  const viteBuild = (target) => bundle({
    root,
    configLoader: "native",
    cacheDir: join(work, "vite-cache"),
    build: { outDir: target, emptyOutDir: true },
    plugins: [{
      name: "astryx-build-source",
      enforce: "pre",
      // Preserve the original module ID and CSS resolution without writing to it.
      load(id) { if (id === wrapper) return readFile(css, "utf8"); },
    }],
  });

  try {
    await writeFile(css, FULL_IMPORT);
    await viteBuild(full);
    const stats = await pruneAstryxCss(fullCss, await corpusPaths(full), css);
    console.log(`pruned astryx source: ${stats.rawBefore} -> ${stats.rawAfter} bytes (${stats.kept} kept, ${stats.dropped} dropped, ${stats.rescued ?? 0} var rescues)`);
    await viteBuild(pruned);
    await verify(pruned);

    // Serialize only publication, with rollback if the second rename fails.
    await acquirePublishLock(lock);
    try {
      try {
        renameSync(outDir, previous);
        preserveBackup = true;
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
      try {
        renameSync(pruned, outDir);
      } catch (error) {
        if (preserveBackup) {
          try { renameSync(previous, outDir); }
          catch (restoreError) {
            throw new AggregateError([error, restoreError], `build-with-prune: previous output retained at ${previous}`);
          }
        }
        throw error;
      }
      preserveBackup = false;
    } finally {
      await rmdir(lock);
    }
    console.log("two-pass prune verified: all referenced atomic classes present in hashed output");
  } finally {
    if (!preserveBackup) await rm(work, { recursive: true, force: true });
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await buildWithPrune();
}
