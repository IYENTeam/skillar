import { chmodSync, copyFileSync, existsSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";

const triples = {
  "darwin-arm64": "aarch64-apple-darwin",
  "darwin-x64": "x86_64-apple-darwin",
  "linux-x64": "x86_64-unknown-linux-gnu",
  "linux-arm64": "aarch64-unknown-linux-gnu",
};
const target = process.argv[2] ?? `${process.platform}-${process.arch}`;
const triple = triples[target];
if (!triple) throw new Error(`Unsupported desktop target: ${target}`);
const local = resolve(import.meta.dir, "../local");
const built = resolve(local, "dist/sidecars", target, "skillar");
if (!existsSync(built)) {
  const code = await Bun.spawn([process.execPath, "build-sidecars.mjs", target], { cwd: local, stdout: "inherit", stderr: "inherit" }).exited;
  if (code !== 0) process.exit(code);
}
const dir = resolve(import.meta.dir, "src-tauri/binaries");
mkdirSync(dir, { recursive: true });
const dest = resolve(dir, `skillar-${triple}`);
copyFileSync(built, dest);
chmodSync(dest, 0o755);
console.log(`staged ${built} -> ${dest}`);
