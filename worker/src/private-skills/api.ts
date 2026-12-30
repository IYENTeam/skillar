import { PRIVATE_SKILL_SERVICE_PREFIX } from "../../../shared/private-skills.ts";
import { requestPrincipal, requireAuthority } from "./authority.ts";
import { PrivateSkillError } from "./contracts.ts";
import type { PrivateSkillsEnv } from "./contracts.ts";
import { privateFailure } from "./http.ts";
import { mcpSearchTimingHeader } from "./search-timing.ts";

/** HTTP gateway stays independent of the Durable Object class entrypoint. */
export async function privateSkillsRequest(request: Request, env: PrivateSkillsEnv,
  activityReceivedAtMs?: number): Promise<Response | null> {
  const prefix = PRIVATE_SKILL_SERVICE_PREFIX, path = new URL(request.url).pathname;
  if (path !== prefix && !path.startsWith(`${prefix}/`)) return null;
  try {
    if (env.PRIVATE_SKILLS_ENABLED !== "true" || env.PRIVATE_SKILL_CATALOG === undefined) {
      throw new PrivateSkillError(404, "not_found");
    }
    const principal = requestPrincipal(request, env);
    const read = request.method === "GET" ||
      [`${prefix}/search`, `${prefix}/mcp/search`, `${prefix}/resources/read`,
        `${prefix}/resources/skill-files`].includes(path);
    await requireAuthority(env, principal, read ? "skills:read" : "skills:write");
    const catalog = env.PRIVATE_SKILL_CATALOG.get(env.PRIVATE_SKILL_CATALOG.idFromName(principal.accountId));
    if (activityReceivedAtMs !== undefined && principal.kind === "mcp" &&
        request.method === "POST" && path === `${prefix}/mcp/search`) {
      // Replace rather than trust an inbound diagnostic header.
      const headers = new Headers(request.headers);
      headers.set(mcpSearchTimingHeader, `${crypto.randomUUID()}:${activityReceivedAtMs}:${Date.now()}`);
      request = new Request(request, { headers, signal: request.signal });
    }
    return await catalog.fetch(request);
  } catch (error) { return privateFailure(error); }
}
