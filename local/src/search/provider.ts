import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { hasSearchProvider, providerSettings } from "../../../shared/dist/search/agent.js";
import { resolveSkillarHome } from "../config.js";

export const providerFile = "search-provider.json";
export const providerConfig = z.strictObject({
  SKILLAR_SEARCH_BASE_URL: z.string().trim().min(1).max(2048),
  SKILLAR_SEARCH_API_KEY: z.string().regex(/^[\x21-\x7e]{1,4096}$/),
  SKILLAR_SEARCH_MODEL: z.string().trim().min(1).max(256),
});

export function localSearchProvider(env: NodeJS.ProcessEnv) {
  const fromEnv = providerSettings(env);
  if (hasSearchProvider(fromEnv)) return fromEnv;
  try {
    return providerConfig.safeParse(JSON.parse(readFileSync(join(resolveSkillarHome(env), providerFile), "utf8"))).data;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" || error instanceof SyntaxError) return undefined;
    throw new Error("Cannot read local search provider settings");
  }
}
