import { createServer } from "node:http";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { tasks } from "../tasks.mjs";
import { trialSkillId } from "../setup.mjs";

/** Answers like the dev trial connection: a candidate list without bodies, unless `state.single`. */
export async function startFakeMcp(token) {
  const state = { single: false, reads: 0, unauthorized: 0 };
  const skills = tasks.map(task => ({ ...task, uri: `skill://private/${trialSkillId(task.skill)}/${"a".repeat(64)}/SKILL.md`,
    text: readFileSync(new URL(`../skills/${task.skill}/SKILL.md`, import.meta.url), "utf8") }));
  const reply = body => ({ content: [{ type: "text", text: JSON.stringify(body) }], structuredContent: body });
  const server = createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    if (req.headers.authorization !== `Bearer ${token}`) { state.unauthorized++; res.writeHead(401).end(); return; }
    if (req.method !== "POST") { res.writeHead(405).end(); return; }
    const { id, method, params } = JSON.parse(text);
    if (id === undefined) { res.writeHead(202).end(); return; }
    let result;
    if (method === "initialize") {
      result = { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fake", version: "1" } };
    } else if (method === "tools/list") {
      result = { tools: [["search_skills", ["current_task", "next_action"]], ["load_skill", ["uri"]]].map(([name, required]) => ({ name,
        description: name, inputSchema: { type: "object", required, properties: Object.fromEntries(required.map(key => [key, { type: "string" }])) } })) };
    } else if (params.name === "search_skills") {
      const at = Math.max(0, skills.findIndex(item => item.prompt === params.arguments.current_task));
      const candidates = [skills[at], skills[(at + 1) % skills.length]].map(({ skill, uri }) => ({ uri, name: skill, description: skill }));
      result = reply(state.single ? { trace_id: "t", recommendation: candidates[0] } : { trace_id: "t", candidates });
    } else if (params.name === "load_skill") {
      state.reads++;
      result = { content: [{ type: "text", text: skills.find(item => item.uri === params.arguments.uri).text }] };
    }
    res.writeHead(200, { "content-type": "text/event-stream" }).end(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", id, result })}\n\n`);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return { state, url: `http://127.0.0.1:${server.address().port}/mcp`,
    stop: () => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }) };
}
