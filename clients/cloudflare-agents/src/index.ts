// SPDX-License-Identifier: AGPL-3.0-only
import { Agent, getAgentByName } from "agents";
import { preparePack } from "./prepare-pack.ts";
import { privateResourceUnavailable } from "./read-error.ts";

type Env = { SKILLAR_AGENT: DurableObjectNamespace<SkillarAgent> };

const serverId = "skillar";
const readinessWaitMs = 60_000;
const mcpUrl = "https://skillar.sh/mcp";
const callback = "/oauth/callback";
const cookie = "__Host-skillar-example";
const headers = {
  "cache-control": "no-store",
  "referrer-policy": "same-origin",
  "x-content-type-options": "nosniff",
  "content-security-policy": "default-src 'none'; frame-ancestors 'none'; base-uri 'none'; form-action 'self' https://skillar.sh",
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

export class SkillarAgent extends Agent<Env> {
  static options = { sendIdentityOnConnect: false };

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
        const options = { id: serverId, callbackHost: origin, callbackPath: callback };
        const result = server ? await this.reconnectMcpServer(serverId)
          : await this.addMcpServer("Skillar Cloudflare Agents example", mcpUrl, options);
        if (result.state === "authenticating") {
          const auth = new URL(result.authUrl);
          if (auth.origin !== "https://skillar.sh" || auth.pathname !== "/oauth/authorize") {
            return back(origin, "?connection=failed");
          }
          return new Response(null, { status: 303, headers: { ...headers, location: auth.href } });
        }
        return back(origin);
      }
      if (pathname === "/disconnect") {
        if (server) await this.removeMcpServer(serverId);
        return new Response(null, { status: 303, headers: {
          ...headers, location: `${origin}/`, "set-cookie": `${cookie}=; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=0`,
        } });
      }
      if (server?.state !== "ready") return json({ error: "Connect Skillar first." }, 409);
      const form = new URLSearchParams(await request.text());
      if (pathname === "/search") {
        const current_task = form.get("current_task")?.trim();
        const next_action = form.get("next_action")?.trim();
        if (!current_task || current_task.length > 1024 || !next_action || next_action.length > 1024) {
          return json({ error: "Enter a current task and next action (1 to 1024 characters each)." }, 400);
        }
        const result = await this.mcp.callTool({ serverId, name: "search_skills", arguments: { current_task, next_action } });
        const body = result.structuredContent as Record<string, unknown> | undefined;
        const recommendation = body?.recommendation;
        if (!result.isError && recommendation && typeof recommendation === "object" &&
            "kind" in recommendation && recommendation.kind === "pack") {
          try {
            if (!("packs" in recommendation) || !("reason" in recommendation) ||
                typeof recommendation.reason !== "string" || !recommendation.reason.trim()) throw new Error("Invalid pack recommendation");
            const traceId = body?.trace_id;
            const members = await preparePack(recommendation.packs,
              packs => this.mcp.callTool({ serverId, name: "load_pack", arguments: { packs } }),
              uri => this.mcp.readResource({ serverId, uri,
                ...(typeof traceId === "string" ? { _meta: { "app.skillar/traceId": traceId } } : {}) }));
            return json({ ...result, members });
          } catch {
            return json({ error: "No pack members were applied. Check access, connection, pinned versions and member conditions before retrying.", applied: 0 }, 502);
          }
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

const postPaths = new Set(["/connect", "/search", "/read", "/disconnect"]);

export default {
  async fetch(request, env): Promise<Response> {
    const { origin, pathname, protocol } = new URL(request.url);
    if (protocol !== "https:") return json({ error: "HTTPS is required." }, 400);
    if (postPaths.has(pathname)) {
      if (request.method !== "POST") return json({ error: "POST required." }, 405);
      if (request.headers.get("origin") !== origin) return json({ error: "Origin not allowed." }, 403);
      if (pathname === "/search" || pathname === "/read") {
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
    // The browser cookie is the only routing key, including on the callback.
    const session = request.headers.get("cookie")?.match(/(?:^|;\s*)__Host-skillar-example=([a-f0-9]{64})(?:;|$)/)?.[1];
    if (!session) {
      if (pathname !== "/") return json({ error: "Open the example in the same browser that started the connection." }, 403);
      const id = crypto.randomUUID().replaceAll("-", "") + crypto.randomUUID().replaceAll("-", "");
      const response = page(false);
      response.headers.set("set-cookie", `${cookie}=${id}; Path=/; Secure; HttpOnly; SameSite=Lax`);
      return response;
    }
    const stub = await getAgentByName<Env, SkillarAgent>(env.SKILLAR_AGENT, session);
    const response = await stub.fetch(request);
    const secured = new Response(response.body, response);
    for (const [name, value] of Object.entries(headers)) secured.headers.set(name, value);
    if (pathname === callback) secured.headers.set("referrer-policy", "no-referrer");
    return secured;
  },
} satisfies ExportedHandler<Env>;
