import { createServer } from "node:http";
import { once } from "node:events";

/** JSON-RPC messages of a plain or event-stream reply, with the bytes each one took. */
function messages(text, type) {
  const parts = type.includes("text/event-stream")
    ? text.split(/\r?\n/).filter(line => line.startsWith("data:")).map(line => line.slice(5).trim()) : [text];
  return parts.flatMap(part => {
    try { return [JSON.parse(part)].flat().map(message => ({ message, bytes: Buffer.byteLength(part) })); }
    catch { return []; }
  });
}

/**
 * Stands between pi and the MCP server on this machine. It adds the token, so pi's settings and the agent never
 * hold it, and keeps every call and reply of one run in memory. The token is not in what it keeps.
 */
export async function startProxy({ upstream, token }) {
  const calls = [];
  const server = createServer(async (req, res) => {
    const gone = new AbortController();
    res.on("close", () => gone.abort());
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = Buffer.concat(chunks);
      const headers = { authorization: `Bearer ${token}` };
      for (const [name, value] of Object.entries(req.headers)) {
        if (["accept", "content-type"].includes(name) || name.startsWith("mcp-")) headers[name] = value;
      }
      const started = performance.now();
      const reply = await fetch(upstream, { method: req.method, headers, signal: gone.signal, redirect: "error",
        ...(body.length ? { body } : {}) });
      const type = reply.headers.get("content-type") ?? "";
      const out = { "content-type": type };
      const session = reply.headers.get("mcp-session-id");
      if (session) out["mcp-session-id"] = session;
      if (req.method !== "POST") {
        res.writeHead(reply.status, out);
        res.flushHeaders();
        for await (const chunk of reply.body ?? []) res.write(chunk);
        res.end();
        return;
      }
      const text = await reply.text();
      const ms = performance.now() - started;
      let requests = [];
      try { requests = [JSON.parse(body.toString())].flat(); } catch { /* Passed on as it came. */ }
      const found = messages(text, type);
      for (const request of requests.filter(item => item?.id !== undefined && item.method)) {
        const answer = found.find(({ message }) => message.id === request.id);
        calls.push({ method: request.method, params: request.params, ms: Math.round(ms), bytes: answer?.bytes ?? 0,
          result: answer?.message.result, failed: answer?.message.result === undefined || answer.message.result.isError === true });
      }
      res.writeHead(reply.status, out).end(text);
    } catch {
      if (!res.headersSent) res.writeHead(502, { "content-type": "application/json" });
      res.end('{"error":"upstream_unavailable"}');
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return { url: `http://127.0.0.1:${server.address().port}/mcp`, calls,
    stop: () => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }) };
}

const isSearch = call => call.method === "tools/call" && call.params?.name === "search_skills";
const isRead = call => call.method === "resources/read" || (call.method === "tools/call" && call.params?.name === "load_skill");

/** What one run's calls say about the reply size, the time and where the skill's body came from. */
export function describeCalls(calls, marker, hiddenMarkers) {
  const searches = calls.filter(isSearch).map(call => {
    const body = call.result?.structuredContent ?? {}, bodies = body.required_bodies ?? [];
    return { ms: call.ms, bytes: call.bytes, failed: call.failed, shape: body.discovery ? "plan" : "candidates",
      bodies: bodies.length, body_bytes: bodies.reduce((sum, { text }) => sum + Buffer.byteLength(text), 0),
      has_body: bodies.some(({ text }) => text.includes(marker)) };
  });
  const reads = calls.filter(call => isRead(call) && !call.failed);
  const readText = call => [...call.result.content ?? [], ...call.result.contents ?? []]
    .map(item => item.text ?? item.resource?.text ?? "").join("\n");
  const inSearch = searches.some(search => search.has_body);
  const inRead = reads.some(call => readText(call).includes(marker));
  const everything = JSON.stringify(calls.map(call => call.result ?? null));
  return {
    body_path: inSearch && inRead ? "search+read" : inSearch ? "search" : inRead ? "read" : "none",
    search_bytes: searches.length ? Math.max(...searches.map(search => search.bytes)) : null,
    search_ms: searches.length ? Math.max(...searches.map(search => search.ms)) : null,
    searches: searches.map(({ has_body, ...search }) => search),
    // The dashboard records reads of private skills only.
    private_reads: reads.filter(call => !String(call.params.uri ?? call.params.arguments?.uri).startsWith("skill://public/")).length,
    leaks: hiddenMarkers.filter(hidden => everything.includes(hidden)).length,
  };
}
