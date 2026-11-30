import { randomUUID } from "node:crypto";
import { readSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { searchEndpoint } from "../../../shared/dist/search/agent.js";
import { ensureSkillarHome, resolveSkillarHome } from "../config.js";
import { providerConfig, providerFile } from "../search/provider.js";
import type { Io } from "./serve.js";

export async function runSearchProvider(args: string[], io: Io, env: NodeJS.ProcessEnv): Promise<number> {
  try {
    if (args.length === 1 && args[0] === "clear") {
      rmSync(join(resolveSkillarHome(env), providerFile), { force: true });
      io.out("Saved search provider removed. Environment variables, if set, still apply.\n");
      return 0;
    }
    const [action, first, a, second, b] = args;
    if (action !== "set" || args.length !== 5 ||
        !((first === "--base-url" && second === "--model") || (first === "--model" && second === "--base-url")) || process.stdin.isTTY) {
      io.err("Usage: skillar search-provider set --base-url <url> --model <model> (pipe the API key on stdin), or skillar search-provider clear.\n");
      return 2;
    }
    const bytes = Buffer.alloc(4099);
    let length = 0;
    while (length < bytes.length) {
      const count = readSync(0, bytes, length, bytes.length - length, null);
      if (count === 0) break;
      length += count;
    }
    if (length === bytes.length) throw new Error("Key too long");
    const key = bytes.toString("utf8", 0, length);
    const config = providerConfig.parse({ SKILLAR_SEARCH_BASE_URL: first === "--base-url" ? a : b,
      SKILLAR_SEARCH_MODEL: first === "--model" ? a : b, SKILLAR_SEARCH_API_KEY: key.replace(/\r?\n$/, "") });
    searchEndpoint(config.SKILLAR_SEARCH_BASE_URL);
    const dir = ensureSkillarHome(env);
    const temp = join(dir, `.${providerFile}.${randomUUID()}`);
    try {
      writeFileSync(temp, JSON.stringify(config) + "\n", { mode: 0o600, flag: "wx" });
      renameSync(temp, join(dir, providerFile));
    } finally { rmSync(temp, { force: true }); }
    io.out("Local search provider saved. A complete environment configuration takes precedence.\n");
    return 0;
  } catch {
    io.err("Could not update the local search provider. Check the base URL, model, key, and settings directory.\n");
    return 1;
  }
}
