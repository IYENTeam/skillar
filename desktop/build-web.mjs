import { copyFileSync, mkdirSync, rmSync } from "node:fs";
import { resolve } from "node:path";

const root = import.meta.dir;
const out = resolve(root, "dist");
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
const result = await Bun.build({ entrypoints: [resolve(root, "src/main.ts")], outdir: out, target: "browser", minify: true });
if (!result.success) {
  for (const log of result.logs) console.error(log);
  process.exit(1);
}
copyFileSync(resolve(root, "src/index.html"), resolve(out, "index.html"));
copyFileSync(resolve(root, "src/styles.css"), resolve(out, "styles.css"));
copyFileSync(resolve(root, "../local/dashboard/foundation/tokens.css"), resolve(out, "tokens.css"));
