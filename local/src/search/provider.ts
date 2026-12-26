import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { hasSearchProvider, providerSettings, SearchProviderError } from "./agent.js";
import { resolveSkillarHome } from "../config.js";

export const providerFile = "search-provider.json";
export const providerConfig = z.strictObject({
  SKILLAR_SEARCH_BASE_URL: z.string().trim().min(1).max(2048),
  SKILLAR_SEARCH_API_KEY: z.string().regex(/^[\x21-\x7e]{1,4096}$/),
  SKILLAR_SEARCH_MODEL: z.string().trim().min(1).max(256),
});

class UnreadableProviderSettings extends Error {}

export function localSearchProvider(env: NodeJS.ProcessEnv) {
  const fromEnv = providerSettings(env);
  if (hasSearchProvider(fromEnv)) return fromEnv;
  try {
    return providerConfig.safeParse(JSON.parse(readFileSync(join(resolveSkillarHome(env), providerFile), "utf8"))).data;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" || error instanceof SyntaxError) return undefined;
    throw new UnreadableProviderSettings("Cannot read local search provider settings");
  }
}

const settingsHint = "Change it with `skillar search-provider set` or the daemon's SKILLAR_SEARCH_* environment variables (environment variables take precedence).";

/**
 * Tells the caller why a search failed and what to do. Messages are fixed text plus the HTTP status,
 * so keys, URLs, queries and provider responses never reach them. Other errors return undefined.
 */
export function providerFailure(error: unknown): { code: string; message: string } | undefined {
  if (error instanceof UnreadableProviderSettings) {
    return { code: "search_provider_unreadable", message: `Cannot read ${providerFile} in the skillar home. Check the file's permissions.` };
  }
  if (!(error instanceof SearchProviderError)) return undefined;
  if (error.timedOut) {
    return { code: "search_provider_timeout",
      message: `The search provider did not finish answering in time. Try again, or check the model and base URL. ${settingsHint}` };
  }
  if (!error.failure) return undefined;
  const { stage, httpStatus: status } = error.failure;
  let message: string;
  if (stage === "url") {
    message = `The search provider base URL is not allowed. Use https (http only for localhost) without credentials, query or fragment. ${settingsHint}`;
  } else if (stage === "http_status") {
    const returned = `The search provider returned HTTP ${status}.`;
    if (status === 401 || status === 403) message = `${returned} Check the API key. ${settingsHint}`;
    else if (status === 429) message = `${returned} Try again later or check your rate limit and quota.`;
    else if (status === 400 || status === 404) message = `${returned} Check the base URL and model name. ${settingsHint}`;
    else if (status !== undefined && status >= 500) message = `${returned} Check the provider's status and try again.`;
    else message = `${returned} Check your provider account, base URL and model. ${settingsHint}`;
  } else if (stage === "fetch" || stage === "read_body") {
    message = `Could not get a response from the search provider. Check the base URL, API key and network. ${settingsHint}`;
  } else {
    message = `The search provider answered in a format skillar cannot use. Check the model setting. ${settingsHint}`;
  }
  return { code: "search_provider_unavailable", message };
}
