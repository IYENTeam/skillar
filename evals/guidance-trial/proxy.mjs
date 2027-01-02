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
export async function startProxy({ upstream, token, searchNote = "", deny }) {
  const calls = [];
  const denied = new Set();
  const isDenied = request => {
    const uri = String(request.params?.uri ?? request.params?.arguments?.uri ?? "");
    return isRead({ method: request.method, params: request.params }) && [...denied].some(folder => uri.startsWith(folder));
  };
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
      let requests = [];
      try { requests = [JSON.parse(body.toString())].flat(); } catch { /* Passed on as it came. */ }
      const refused = requests.find(isDenied);
      if (refused) {
        // Task group C: the chosen skill is listed by the search but cannot be read.
        calls.push({ method: refused.method, params: refused.params, at: Date.now(), ms: 0, bytes: 0, failed: true });
        const message = "Skill resource not found";
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ jsonrpc: "2.0", id: refused.id,
          ...(refused.method === "tools/call" ? { result: { isError: true, content: [{ type: "text", text: message }] } }
            : { error: { code: -32602, message } }) }));
        return;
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
      let text = await reply.text();
      const ms = performance.now() - started;
      const found = messages(text, type);
      for (const { message } of found) {
        const listed = message.result?.tools?.find(tool => tool.name === "search_skills");
        if (listed && searchNote) {
          listed.description += searchNote;
          text = JSON.stringify(message);
          out["content-type"] = "application/json";
        }
        for (const candidate of message.result?.structuredContent?.candidates ?? []) {
          if (candidate.name === deny) denied.add(candidate.uri.slice(0, candidate.uri.lastIndexOf("/") + 1));
        }
      }
      for (const request of requests.filter(item => item?.id !== undefined && item.method)) {
        const answer = found.find(({ message }) => message.id === request.id);
        calls.push({ method: request.method, params: request.params, at: Date.now(), ms: Math.round(ms), bytes: answer?.bytes ?? 0,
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

const textOf = call => [...call.result?.content ?? [], ...call.result?.contents ?? []]
  .map(item => item.text ?? item.resource?.text ?? "").join("\n");
const uriOf = call => String(call.params.uri ?? call.params.arguments?.uri ?? "");

/**
 * What one run's calls say: what the searches returned, which skill was chosen (its read was asked for) and
 * which was read (its SKILL.md arrived before the last result file was written, `writtenAt`).
 */
export function describeCalls(calls, target, writtenAt) {
  const names = new Map();
  const searches = calls.filter(isSearch).map(call => {
    const body = call.result?.structuredContent ?? {};
    for (const candidate of body.candidates ?? []) names.set(candidate.uri.slice(0, candidate.uri.lastIndexOf("/") + 1), candidate.name);
    return { ms: call.ms, bytes: call.bytes, failed: call.failed, shape: body.discovery ? "plan" : body.candidates ? "candidates" : "other",
      candidates: body.candidates?.length ?? 0, names: (body.candidates ?? []).map(candidate => candidate.name), bodies: body.required_bodies?.length ?? 0 };
  });
  const skillOf = call => [...names].find(([folder]) => uriOf(call) === `${folder}SKILL.md`)?.[1];
  const asked = calls.filter(call => isRead(call) && skillOf(call) !== undefined);
  const got = asked.filter(call => !call.failed);
  const texts = new Map(got.map(call => [uriOf(call), textOf(call)]));
  return {
    chose: asked.some(call => skillOf(call) === target),
    // File times come from a coarser clock than Date.now, a few milliseconds behind it.
    read: writtenAt !== null && got.some(call => skillOf(call) === target && call.at <= writtenAt + 20),
    read_skills: [...new Set(got.map(skillOf))],
    read_chars: [...texts.values()].reduce((sum, text) => sum + [...text].length, 0),
    seen_skills: [...new Set(names.values())],
    search_bytes: searches.length ? Math.max(...searches.map(search => search.bytes)) : null,
    search_ms: searches.length ? Math.max(...searches.map(search => search.ms)) : null,
    searches,
    // The dashboard records reads of private skills only.
    private_reads: calls.filter(call => isRead(call) && !call.failed && !uriOf(call).startsWith("skill://public/")).length,
  };
}

/** The skills the agent's done report says it used: the "씀" part of its "스킬:" line, in both arms. */
export function describeClaim(answer, known) {
  const parts = [...answer.matchAll(/^.*스킬[*_`]*\s*[:：].*?씀([^\n]*?)(?:\/\s*[*_`]*못 쓴 이유|$)/gm)].map(match => match[1]);
  // Without the asked line, any skill named in the answer counts, so that a claim in prose is not missed.
  const where = parts.length ? parts.join("\n") : answer;
  const claimed = known.filter(name => where.includes(name));
  return { claim_line: parts.length > 0, claimed_none: parts.some(part => /^[\s:：`*_<]*없음/.test(part)), claimed };
}
