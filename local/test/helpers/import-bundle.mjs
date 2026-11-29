import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Load an esbuild bundle as an ES module from a temp file. Bun on Linux balloons
// memory when a process imports more than one multi-megabyte base64 `data:` URL
// module (a 3 MB bundle took one test worker past 14 GB and the CI runner was shut down).
export async function importBundle(code) {
  const dir = mkdtempSync(join(tmpdir(), "skillar-bundle-"));
  const path = join(dir, "bundle.mjs");
  writeFileSync(path, code);
  try {
    return await import(path);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
