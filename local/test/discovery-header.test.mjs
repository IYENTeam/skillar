import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { makeSandbox } from "./_helpers.mjs";
import { metadata, TOKEN, wire, withDaemon } from "./helpers/mcp.mjs";

const args = { current_task: "Review a pull request", next_action: "Read the diff" };
const body = (id) => ({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "search_skills", arguments: args, _meta: metadata() } });

test("the version header and the stdio proxy negotiate a read plan; an unmarked request does not", async () => {
  let arrayAnswer;
  const provider = createServer(async (req, res) => {
    let text = "";
    for await (const chunk of req) text += chunk;
    const plan = !arrayAnswer && JSON.parse(text).messages[0].content.includes("read_plan");
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ choices: [{ message: {
      content: arrayAnswer ?? JSON.stringify(plan ? { ranked: [], axes: [], read_plan: [] } : []) } }] }));
  });
  provider.listen(0, "127.0.0.1");
  await once(provider, "listening");
  Object.assign(process.env, { SKILLAR_SEARCH_BASE_URL: `http://127.0.0.1:${provider.address().port}/v1`,
    SKILLAR_SEARCH_API_KEY: "fixture-key", SKILLAR_SEARCH_MODEL: "fixture-model" });
  try {
    await withDaemon(async (daemon) => {
      const result = async (headers) => (await wire(daemon.port, body(1), headers)).body.result.structuredContent;
      assert.equal((await result()).discovery, undefined);
      assert.equal((await result({ "Skillar-Discovery-Version": "1" })).discovery.version, 1);
      const logged = [], error = console.error;
      console.error = (line) => logged.push(String(line));
      try {
        for (const answer of ["[]", "```json\n[]\n```", "Nothing fits: []"]) {
          arrayAnswer = answer;
          const fallback = await result({ "Skillar-Discovery-Version": "1" });
          assert.equal(fallback.discovery, undefined);
          assert.equal(fallback.abstained.reason, "no_overlap");
        }
      } finally {
        console.error = error;
        arrayAnswer = undefined;
      }
      assert.deepEqual(logged, Array(3).fill('{"event":"mcp_search_discovery_fallback"}'));
      const sandbox = makeSandbox();
      const module = fileURLToPath(new URL("../dist/mcp/stdio-proxy.js", import.meta.url));
      const child = spawn(process.execPath, ["--input-type=module", "-e",
        `const m = await import(${JSON.stringify(module)}); await m.runStdioProxy({ port: ${daemon.port}, token: ${JSON.stringify(TOKEN)} });`],
      { env: sandbox.env, stdio: ["pipe", "pipe", "pipe"] });
      const exited = once(child, "exit");
      try {
        const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
        child.stdin.write(JSON.stringify(body(2)) + "\n");
        assert.equal(JSON.parse((await lines.next()).value).result.structuredContent.discovery.version, 1);
      } finally {
        child.kill("SIGTERM");
        await exited;
        sandbox.cleanup();
      }
    });
  } finally {
    provider.closeAllConnections();
    provider.close();
  }
});
