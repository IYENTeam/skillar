// SPDX-License-Identifier: AGPL-3.0-only
import { Agent, getAgentByName } from "agents";
import { pinnedPackRefs, preparePack, type PackRef } from "./prepare-pack.ts";
import { readPlan, type PlanSkill, type PlanStep } from "./read-plan.ts";
import { privateResourceUnavailable } from "./read-error.ts";

type Env = { SKILLAR_AGENT: DurableObjectNamespace<SkillarAgent>; SKILLAR_TARGET?: "dev" };
type PackRetry = { id: string; packs: PackRef[]; reason: string; traceId?: string };
type SetRetry = { id: string; set: { packs?: unknown; skills: PlanSkill[]; reason?: unknown }; read_plan: PlanStep[]; traceId?: string };

const serverId = "skillar";
const readinessWaitMs = 60_000;
const retryKey = "skillar:pack-retry";
const packError = "No pack members were applied. Check access, connection, pinned versions and member conditions before retrying.";
const setError = "No skills in the set were applied. Check access, connection and pinned versions before retrying.";

function skillarOrigin(env: Env) {
  if (env.SKILLAR_TARGET === "dev") return "https://dev.skillar.sh";
  if (env.SKILLAR_TARGET === undefined) return "https://skillar.sh";
  throw new Error("Unknown Skillar target");
}

function contentSecurityPolicy(targetOrigin?: string) {
  return `default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'${targetOrigin ? ` ${targetOrigin}` : ""}`;
}
const callback = "/oauth/callback";
const cookie = "__Host-skillar-example-v2";
const headers = {
  "cache-control": "no-store",
  "referrer-policy": "same-origin",
  "x-content-type-options": "nosniff",
  "content-security-policy": contentSecurityPolicy(),
};

function json(data: unknown, status = 200) {
  return Response.json(data, { status, headers });
}

function page(ready: boolean, message = "", pending = false) {
  return new Response(`<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Skillar OAuth example</title><main>
<h1>Skillar OAuth example</h1>
<p>${message || (ready ? "Skillar is connected in this browser session." : "Connect your Skillar account to search and read skills.")}</p>
${ready ? `<form method="post" action="/search"><label>Current task <input name="current_task" placeholder="What, why, and relevant code or environment" required maxlength="1024"></label> <label>Next action <input name="next_action" placeholder="Concrete action you will take next" required maxlength="1024"></label> <button>Search skills</button></form>
<form method="post" action="/read"><label>SKILL.md resource URI <input name="uri" required maxlength="2048" size="42"></label> <button>Read skill</button></form>
<form method="post" action="/disconnect"><button>Disconnect this browser</button></form>` :
    pending ? '<p><a href="/">Check connection status again</a>.</p>' :
      '<form method="post" action="/connect"><button>Connect Skillar</button></form>'}
</main></html>`, { headers: { ...headers, "content-type": "text/html; charset=utf-8" } });
}

function back(origin: string, result = "") {
  return new Response(null, { status: 303, headers: { ...headers, location: `${origin}/${result}` } });
}

// Name the Durable Object with a digest so the session value stays in the cookie.
async function agentName(session: string) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(session));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("");
}

export class SkillarAgent extends Agent<Env> {
  static options = { sendIdentityOnConnect: false };

  /** Keeps the pinned references so the user can retry them without searching again. */
  private unavailable(request: Request, kind: "pack" | "set", error: string,
    pending: Omit<PackRetry, "id"> | Omit<SetRetry, "id">) {
    const id = crypto.randomUUID();
    this.ctx.storage.kv.put(retryKey, { id, ...pending });
    if (request.headers.get("accept")?.includes("text/html")) {
      const title = `${kind === "pack" ? "Pack" : "Skill set"} unavailable`;
      return new Response(`<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title><main><h1>${title}</h1><p>${error}</p>
<form method="post" action="/retry-pack"><input type="hidden" name="id" value="${id}"><button>Retry same ${kind}</button></form>
<p><a href="/">Back to search</a></p></main></html>`, {
        status: 502, headers: { ...headers, "content-type": "text/html; charset=utf-8" },
      });
    }
    return json({ error, applied: 0, retry_id: id }, 502);
  }

  private async runPinnedSet(request: Request, pending: Omit<SetRetry, "id">, searchResult?: object) {
    const { set, read_plan, traceId } = pending;
    try {
      const trace = traceId === undefined ? {} : { _meta: { "app.skillar/traceId": traceId } };
      const read = (uri: string) => this.mcp.readResource({ serverId, uri, ...trace });
      const members = set.packs === undefined ? undefined : await preparePack(pinnedPackRefs(set.packs),
        pinned => this.mcp.callTool({ serverId, name: "load_pack", arguments: { packs: pinned } }), uri => read(uri));
      const plan = await readPlan(read_plan, set.skills, read);
      return json({ ...(searchResult ?? { structuredContent: { recommendation: { kind: "set", ...set }, discovery: { read_plan } } }),
        ...(members ? { members } : {}), plan });
    } catch {
      return this.unavailable(request, "set", setError, pending);
    }
  }

  private async runPinnedPack(request: Request, { packs, reason, traceId }: Omit<PackRetry, "id">, searchResult?: object) {
    let members;
    try {
      members = await preparePack(packs,
        pinned => this.mcp.callTool({ serverId, name: "load_pack", arguments: { packs: pinned } }),
        uri => this.mcp.readResource({ serverId, uri,
          ...(traceId === undefined ? {} : { _meta: { "app.skillar/traceId": traceId } }) }));
    } catch {
      return this.unavailable(request, "pack", packError, { packs, reason, traceId });
    }
    return json({ ...(searchResult ?? { structuredContent: { recommendation: { kind: "pack", packs, reason } } }), members });
  }

  onStart() {
    this.mcp.configureOAuthCallback({ customHandler: (result) => new Response(null, {
      status: 303,
      headers: { ...headers, location: result.authSuccess ? "/?connection=complete" : "/?connection=failed" },
    }) });
  }

  async onRequest(request: Request): Promise<Response> {
    const { origin, pathname, searchParams } = new URL(request.url);
    const server = this.getMcpServers().servers[serverId];
    if (pathname === "/") {
      // OAuth callbacks and Durable Object startup both queue connection and discovery in the SDK.
      if (server && server.state !== "ready") {
        await this.mcp.waitForConnections({ timeout: readinessWaitMs });
      }
      const state = this.getMcpServers().servers[serverId]?.state;
      if (state === "ready") return page(true);
      if (state === "connecting" || state === "connected" || state === "discovering") {
        return page(false, "Skillar is taking longer than expected to connect.", true);
      }
      const result = searchParams.get("connection");
      return page(false, state === "failed" || result === "failed" || result === "complete"
        ? "Connection did not complete. Try Connect Skillar again." : "");
    }
    // The SDK normally intercepts the registered callback before onRequest.
    if (pathname === callback) return back(origin, "?connection=failed");
    try {
      if (pathname === "/connect") {
        if (server?.state === "ready") return back(origin);
        const targetOrigin = skillarOrigin(this.env);
        const options = { id: serverId, callbackHost: origin, callbackPath: callback };
        const result = server ? await this.reconnectMcpServer(serverId)
          : await this.addMcpServer("Skillar Cloudflare Agents example", `${targetOrigin}/mcp`, options);
        if (result.state === "authenticating") {
          const auth = new URL(result.authUrl);
          if (auth.origin !== targetOrigin || auth.pathname !== "/oauth/authorize") {
            return back(origin, "?connection=failed");
          }
          return new Response(null, { status: 303, headers: { ...headers, location: auth.href } });
        }
        return back(origin);
      }
      if (pathname === "/disconnect") {
        this.ctx.storage.kv.delete(retryKey);
        if (server) await this.removeMcpServer(serverId);
        return new Response(null, { status: 303, headers: {
          ...headers, location: `${origin}/`, "set-cookie": `${cookie}=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0`,
        } });
      }
      // A request that wakes the Durable Object arrives while the SDK is still restoring the connection.
      if (server && server.state !== "ready") {
        await this.mcp.waitForConnections({ timeout: readinessWaitMs });
      }
      if (this.getMcpServers().servers[serverId]?.state !== "ready") return json({ error: "Connect Skillar first." }, 409);
      const form = new URLSearchParams(await request.text());
      if (pathname === "/retry-pack") {
        const pending = this.ctx.storage.kv.get<PackRetry | SetRetry>(retryKey);
        if (!pending || form.get("id") !== pending.id) {
          return json({ error: "This retry is no longer available.", applied: 0 }, 409);
        }
        // Consume before awaiting MCP so duplicate submissions cannot load the pack again.
        this.ctx.storage.kv.delete(retryKey);
        return "set" in pending ? await this.runPinnedSet(request, pending) : await this.runPinnedPack(request, pending);
      }
      if (pathname === "/search") {
        const current_task = form.get("current_task")?.trim();
        const next_action = form.get("next_action")?.trim();
        if (!current_task || current_task.length > 1024 || !next_action || next_action.length > 1024) {
          return json({ error: "Enter a current task and next action (1 to 1024 characters each)." }, 400);
        }
        this.ctx.storage.kv.delete(retryKey);
        const result = await this.mcp.callTool({ serverId, name: "search_skills", arguments: { current_task, next_action },
          _meta: { "sh.skillar/discovery-version": 1 } });
        const body = result.structuredContent as Record<string, unknown> | undefined;
        const recommendation = body?.recommendation;
        if (!result.isError && recommendation && typeof recommendation === "object" &&
            "kind" in recommendation && recommendation.kind === "pack") {
          try {
            if (!("packs" in recommendation) || !("reason" in recommendation) ||
                typeof recommendation.reason !== "string" || !recommendation.reason.trim()) throw new Error("Invalid pack recommendation");
            const traceId = body?.trace_id;
            return await this.runPinnedPack(request, {
              packs: pinnedPackRefs(recommendation.packs), reason: recommendation.reason,
              traceId: typeof traceId === "string" ? traceId : undefined,
            }, result);
          } catch {
            return json({ error: packError, applied: 0 }, 502);
          }
        }
        if (!result.isError && recommendation && typeof recommendation === "object" &&
            "kind" in recommendation && recommendation.kind === "set") {
          const { packs, skills, reason } = recommendation as unknown as SetRetry["set"];
          const read_plan = (body?.discovery as { read_plan?: PlanStep[] } | undefined)?.read_plan;
          if (!Array.isArray(read_plan) || !Array.isArray(skills)) return json({ error: setError, applied: 0 }, 502);
          const traceId = body?.trace_id;
          return await this.runPinnedSet(request, { set: { packs, skills, reason }, read_plan,
            traceId: typeof traceId === "string" ? traceId : undefined }, result);
        }
        if (result.isError || !recommendation || typeof recommendation !== "object" ||
            !("kind" in recommendation) || recommendation.kind !== "skill") return json(result);
        if (!("uri" in recommendation) || typeof recommendation.uri !== "string" ||
            !/^skill:\/\/(public|private)\/.+\/SKILL\.md$/.test(recommendation.uri) ||
            !("reason" in recommendation) || typeof recommendation.reason !== "string" || !recommendation.reason.trim()) {
          return json({ error: "Skillar returned an invalid skill recommendation." }, 502);
        }
        if ("invocation" in recommendation && recommendation.invocation === "explicit") {
          return json({ ...result, note: "This skill requires an explicit request before use." });
        }
        const traceId = body?.trace_id;
        const skill = await this.mcp.readResource({ serverId, uri: recommendation.uri,
          ...(typeof traceId === "string" ? { _meta: { "app.skillar/traceId": traceId } } : {}) });
        return json({ ...result, skill });
      }
      const uri = form.get("uri")?.trim();
      if (!uri || uri.length > 2048 || !/^skill:\/\/(public|private)\/.+\/SKILL\.md$/.test(uri)) {
        return json({ error: "Enter an exact skill:// URI ending in /SKILL.md." }, 400);
      }
      try {
        return json(await this.mcp.readResource({ serverId, uri }));
      } catch (error) {
        if (privateResourceUnavailable(uri, error)) {
          return json({ error: "private_resource_unavailable" }, 404);
        }
        throw error;
      }
    } catch {
      if (pathname === "/connect") return back(origin, "?connection=failed");
      return json({ error: "Skillar did not complete the request. Check your connection and skill assignment." }, 502);
    }
  }
}

const formPaths = new Set(["/search", "/read", "/retry-pack"]);
const postPaths = new Set(["/connect", "/disconnect", ...formPaths]);

export default {
  async fetch(request, env): Promise<Response> {
    const { origin, pathname, protocol } = new URL(request.url);
    if (protocol !== "https:") return json({ error: "HTTPS is required." }, 400);
    if (postPaths.has(pathname)) {
      if (request.method !== "POST") return json({ error: "POST required." }, 405);
      if (request.headers.get("origin") !== origin) return json({ error: "Origin not allowed." }, 403);
      if (formPaths.has(pathname)) {
        if (request.headers.get("content-type")?.split(";")[0] !== "application/x-www-form-urlencoded") {
          return json({ error: "URL-encoded form required." }, 415);
        }
        const length = Number(request.headers.get("content-length"));
        if (!request.headers.has("content-length") || !Number.isSafeInteger(length) || length > 24576) {
          return json({ error: "Form is too large or has no declared length." }, 413);
        }
      }
    } else if (request.method !== "GET" || (pathname !== "/" && pathname !== callback)) {
      return json({ error: "Not found." }, 404);
    }
    const policy = contentSecurityPolicy(skillarOrigin(env));
    // The browser cookie is the only routing key, including on the callback.
    const session = request.headers.get("cookie")?.match(new RegExp(`(?:^|;\\s*)${cookie}=([a-f0-9]{64})(?:;|$)`))?.[1];
    if (!session) {
      if (pathname !== "/") return json({ error: "Open the example in the same browser that started the connection." }, 403);
      const id = crypto.randomUUID().replaceAll("-", "") + crypto.randomUUID().replaceAll("-", "");
      const response = page(false);
      response.headers.set("content-security-policy", policy);
      response.headers.set("set-cookie", `${cookie}=${id}; Path=/; Secure; HttpOnly; SameSite=Lax`);
      return response;
    }
    const stub = await getAgentByName<Env, SkillarAgent>(env.SKILLAR_AGENT, await agentName(session));
    const response = await stub.fetch(request);
    const secured = new Response(response.body, response);
    for (const [name, value] of Object.entries(headers)) secured.headers.set(name, value);
    secured.headers.set("content-security-policy", policy);
    if (pathname === callback) secured.headers.set("referrer-policy", "no-referrer");
    return secured;
  },
} satisfies ExportedHandler<Env>;
