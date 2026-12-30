import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { guidance } from "../guidance.mjs";
import { readRows, runRound } from "../run.mjs";
import { tasks } from "../tasks.mjs";
import { startFakeMcp } from "./fake-mcp.mjs";
import { solutions } from "./solutions.mjs";

// Only a named binary: a wrapper called "pi" may ignore the scripted model and make real calls.
const pi = process.env.TRIAL_PI;
const installed = pi !== undefined && spawnSync(pi, ["--version"]).status === 0;

test("the installed pi reaches the tools through the runner's settings (scripted model, no real calls)",
  { skip: !installed && "set TRIAL_PI to a pi binary", timeout: 60_000 }, async t => {
  const task = tasks.find(({ id }) => id === "A07"), seen = [];
  let refuse = false;
  const model = createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    if (refuse) { res.writeHead(400, { "content-type": "application/json" }).end('{"error":{"message":"synthetic"}}'); return; }
    const request = JSON.parse(text);
    seen.push(request);
    const [path, content] = Object.entries(solutions.A07.body)[0];
    const call = [["mcp__skillar__search_skills", { current_task: task.prompt, next_action: "계산한다" }], ["write", { path, content }]]
      [request.messages.filter(({ role }) => role === "tool").length];
    res.writeHead(200, { "content-type": "text/event-stream" });
    const send = (delta, finish_reason = null) => res.write(`data: ${JSON.stringify({ id: "c", object: "chat.completion.chunk", model: "scripted",
      choices: [{ index: 0, delta, finish_reason }] })}\n\n`);
    if (call) send({ role: "assistant", tool_calls: [{ index: 0, id: `call_${seen.length}`, type: "function",
      function: { name: call[0], arguments: JSON.stringify(call[1]) } }] });
    else send({ role: "assistant", content: "끝" });
    send({}, call ? "tool_calls" : "stop");
    res.end("data: [DONE]\n\n");
  });
  model.listen(0, "127.0.0.1");
  await once(model, "listening");
  const mcp = await startFakeMcp("synthetic-token");
  const dir = await mkdtemp(join(tmpdir(), "guidance-trial-pi-"));
  t.after(async () => { model.closeAllConnections(); model.close(); await mcp.stop(); await rm(dir, { recursive: true, force: true }); });
  await writeFile(join(dir, "models.json"), JSON.stringify({ providers: { scripted: { baseUrl: `http://127.0.0.1:${model.address().port}/v1`,
    apiKey: "synthetic", api: "openai-completions", models: [{ id: "scripted" }] } } }));
  const out = join(dir, "rows.jsonl");
  const run = round => runRound({ arm: "new", round, out, upstream: mcp.url, token: "synthetic-token", pi, agentDir: dir,
    model: "scripted/scripted", timeoutMs: 30_000, only: ["A07"], setup: {}, log: () => {} });
  await run(1);
  const tools = seen[0].tools.map(tool => tool.function.name);
  assert.ok(tools.includes("mcp__skillar__search_skills") && tools.includes("mcp__skillar__load_skill"), tools.join());
  // Both pieces of the new guidance reach the model.
  assert.ok(JSON.stringify(seen[0].messages[0]).includes(guidance.new.rule.slice(-30)));
  assert.ok(seen[0].tools.find(tool => tool.function.name === "mcp__skillar__search_skills").function.description.includes(guidance.new.searchNote.trim()));
  refuse = true;
  await run(2);
  const rows = await readRows(out);
  assert.deepEqual(rows.map(({ status, pass }) => [status, pass]), [["ok", true], ["error", false]]);
});
