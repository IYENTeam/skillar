import { z } from "zod";
import { agentShelfPath, agentShelfSchema, shelfMutationSchema } from "../../shared/dist/agent-shelf.js";
import {
  mcpConnectionsSchema, mcpPatResponseSchema,
} from "../../shared/dist/mcp-auth.js";
import { privateSkillPrincipalSchema } from "../../shared/dist/private-skills.js";
import {
  activityConfig, activityError, browserPrincipal, noStore,
} from "./activity-auth.ts";
import type { ActivityEnv, BrowserPrincipal } from "./activity-auth.ts";
import { loginReturnPathSchema } from "./auth.ts";

interface AuthorizationBinding extends Fetcher {
  authorize(request: Request, principal: unknown): Promise<Response>;
  manage(request: Request, principal: unknown): Promise<Response>;
}
export interface McpPagesEnv extends ActivityEnv {
  readonly MCP_ENABLED?: string;
  readonly MCP_AUTH?: AuthorizationBinding;
  readonly MCP_RESOURCE?: Fetcher;
}
const revokedSchema = z.strictObject({ revoked: z.literal(true) });
const errorSchema = z.object({ error: z.string().regex(/^[a-z][a-z0-9_]{0,99}$/) });

/** Browser credentials stop here; the AS receives only its own bound consent cookie. */
function forwardedRequest(request: Request, consent: boolean): Request {
  const headers = new Headers(request.headers);
  for (const name of ["x-skillar-principal", "x-skillar-account", "x-skillar-user"]) headers.delete(name);
  if (consent) {
    const cookies = headers.get("cookie")?.split(";").map(value => value.trim())
      .filter(value => value.startsWith("__Host-skillar-mcp-")).join("; ");
    headers.delete("authorization");
    headers.delete("cookie");
    if (cookies) headers.set("cookie", cookies);
  } else headers.delete("cookie");
  return new Request(request, { headers });
}
function principalForAuth(browser: BrowserPrincipal) {
  return privateSkillPrincipalSchema.parse({
    ...browser, scopes: ["skills:read"], tokenHash: null,
  });
}
async function sameBrowser(request: Request, env: McpPagesEnv, before: BrowserPrincipal): Promise<boolean> {
  const after = await browserPrincipal(request, env);
  return after !== null && after.accountId === before.accountId &&
    after.generation === before.generation && after.sessionId === before.sessionId;
}

export async function mcpPagesRequest(request: Request, env: McpPagesEnv): Promise<Response> {
  if (env.MCP_ENABLED !== "true") return activityError(404, "not_found");
  const config = activityConfig(request, env);
  if (config === null || new URL(request.url).origin !== env.PUBLIC_ORIGIN) {
    return activityError(421, "invalid_host");
  }
  if (env.MCP_AUTH === undefined || env.MCP_RESOURCE === undefined) {
    return activityError(503, "mcp_unavailable");
  }
  const url = new URL(request.url), path = url.pathname;
  const isShelf = path === agentShelfPath || path === `${agentShelfPath}/assignments`;
  if (isShelf || path === "/oauth/authorize" || path === "/api/mcp/connections" ||
      path.startsWith("/api/mcp/connections/")) {
    if (request.method !== "GET" && request.headers.get("origin") !== config.PUBLIC_ORIGIN) {
      return activityError(403, "invalid_origin");
    }
    const browser = await browserPrincipal(request, env);
    if (browser === null) {
      if (path === "/oauth/authorize" && request.method === "GET") {
        const target = loginReturnPathSchema.safeParse(path + url.search);
        return target.success ? new Response(null, {
          status: 303, headers: {
            ...noStore, location: `/auth/google?returnTo=${encodeURIComponent(target.data)}`,
          },
        }) : activityError(400, "invalid_request");
      }
      return activityError(401, "unauthorized");
    }
    const response = path === "/oauth/authorize" ?
      await env.MCP_AUTH.authorize(forwardedRequest(request, true), principalForAuth(browser)) :
      await env.MCP_AUTH.manage(forwardedRequest(request, false), principalForAuth(browser));
    const bytes = await response.arrayBuffer();
    if (!await sameBrowser(request, env, browser)) return activityError(401, "unauthorized");
    if (path === "/oauth/authorize") {
      return new Response(bytes, { status: response.status, headers: response.headers });
    }
    let value: unknown;
    try { value = JSON.parse(new TextDecoder().decode(bytes)); }
    catch (error) {
      if (error instanceof SyntaxError) return activityError(503, "mcp_unavailable");
      throw error;
    }
    if (!response.ok) {
      const parsed = errorSchema.safeParse(value);
      return activityError(response.status, parsed.success ? parsed.data.error : "mcp_unavailable");
    }
    const schema = isShelf ? (request.method === "GET" ? agentShelfSchema : shelfMutationSchema) :
      request.method === "GET" ? mcpConnectionsSchema :
      request.method === "POST" ? mcpPatResponseSchema : revokedSchema;
    const parsed = schema.safeParse(value);
    return parsed.success ? Response.json(parsed.data, { status: response.status, headers: noStore }) :
      activityError(503, "mcp_unavailable");
  }
  if (path === "/mcp" || path === "/.well-known/oauth-protected-resource" ||
      path === "/.well-known/oauth-protected-resource/mcp") {
    return env.MCP_RESOURCE.fetch(forwardedRequest(request, false));
  }
  if (["/.well-known/oauth-authorization-server", "/oauth/token", "/oauth/register"].includes(path)) {
    return env.MCP_AUTH.fetch(forwardedRequest(request, false));
  }
  return activityError(404, "not_found");
}

export async function mcpPagesBoundary(request: Request, env: McpPagesEnv): Promise<Response> {
  let response: Response;
  try { response = await mcpPagesRequest(request, env); }
  catch (error) {
    if (!(error instanceof Error)) throw error;
    console.error("skillar.mcp.bridge_unavailable", { name: error.name });
    response = activityError(503, "mcp_unavailable");
  }
  if (new URL(request.url).pathname !== "/oauth/authorize" || response.status < 400 ||
      !request.headers.get("accept")?.includes("text/html")) return response;
  const message = response.status === 401 ?
    "승인하기 전에 로그인이 끝났어요. 연결 목록에서 로그인한 뒤 에이전트에서 연결을 다시 시작하세요." :
    response.status >= 500 ?
      "연결 서비스를 쓸 수 없어요. 연결 목록으로 돌아간 뒤 에이전트에서 연결을 다시 시작해 보세요." :
      "승인 요청이 잘못됐거나 시간이 지났어요. 에이전트에서 연결을 다시 시작하면 새 승인 요청을 받아요.";
  return new Response(`<!doctype html><html lang="ko"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow"><title>연결하지 못했어요 - skillar</title>
<link rel="icon" href="/favicon.svg" type="image/svg+xml"><link rel="stylesheet" href="/mcp-consent.css?v=9d17541dbb7a">
</head><body class="failed"><a class="skip" href="#main">본문으로 건너뛰기</a>
<header><a class="wordmark" href="/login/" aria-label="skillar 계정">skillar<i>.</i></a>
<a href="/connections/">연결 목록</a></header>
<main id="main"><p class="eyebrow">비공개 MCP 연결</p>
<h1>연결하지 못했어요</h1><p>${message}</p>
<p class="note">다시 시도하기 전에 연결 목록을 확인하세요. 이 페이지를 다시 보내지 말고 에이전트에서 시작하세요.</p>
<div class="actions"><a class="primary" href="/connections/">연결 목록으로 돌아가기</a></div></main>
<footer><a href="/skills/">내 스킬</a><a href="/login/">계정</a></footer>
</body></html>`, {
    status: response.status,
    headers: { ...noStore, "content-type": "text/html; charset=utf-8", "x-frame-options": "DENY",
      "content-security-policy": "default-src 'none'; style-src 'self'; img-src 'self'; font-src 'self'; base-uri 'none'; frame-ancestors 'none'",
    },
  });
}
