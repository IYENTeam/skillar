import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { fixtureSearchEnv } from "../../../scripts/test-search-provider.mjs";
import { checkArm, readRows, runRound } from "../run.mjs";
import { trialSetup, trialSkillId } from "../setup.mjs";
import { tasks } from "../tasks.mjs";

process.env.SKILLAR_FIXTURE_ORIGIN = "https://dev.skillar.sh";
const { origin } = await import("../../../worker/test/helpers/private-mcp-auth.mjs");
const { createPrivateMcpNativeFixture } = await import("../../../worker/test/helpers/private-mcp-native.mjs");
delete process.env.SKILLAR_FIXTURE_ORIGIN;
const pi = fileURLToPath(new URL("./fake-pi.mjs", import.meta.url));

test("setup, arm check and runs work against the real Worker code on the dev origin", { timeout: 120_000 }, async t => {
  const offered = [];
  const f = await createPrivateMcpNativeFixture(t, { outboundService: async request => {
    const { query, candidates } = JSON.parse((await request.json()).messages[1].content);
    offered.push(candidates.map(({ name }) => name));
    const wanted = tasks.find(task => query.includes(task.prompt)).skill;
    const ids = candidates.filter(({ name }) => name === wanted).map(({ id }) => id);
    return Response.json({ choices: [{ message: { content: JSON.stringify({ ranked: ids.map(id => ({ id, reason: "맞는 양식" })),
      axes: ids.length ? [{ id: "format", candidates: ids }] : [], read_plan: ids.length ? [{ before_action: "쓰기", required: ids }] : [] }) } }] });
  } });
  assert.equal((await f.api("/search-provider", "POST", fixtureSearchEnv)).status, 200);
  const { token, connection: { connectionId } } = await f.pat(true);
  const { cookie } = (await f.forward("session", origin, { method: "GET" })).body;
  const send = (url, { method, headers, body }) => f.rawForward("web", url, { method, headers, body });
  const setup = trialSetup({ cookie, connectionId, send, log: () => {} });
  await setup.apply();
  await setup.apply();
  const assigned = (await f.rows("SELECT skill_id FROM agent_skill_assignments WHERE connection_id=?", connectionId)).map(row => row.skill_id);
  assert.deepEqual(assigned.sort(), tasks.filter(task => task.group !== "C").map(task => trialSkillId(task.skill)).sort());

  const vars = { MCP_DISCOVERY_ACCOUNT_IDS: "account-a", MCP_INLINE_TRIAL_DEV_CONNECTION: connectionId };
  const bridge = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const { host, connection, "content-length": _length, "transfer-encoding": _encoding, ...headers } = req.headers;
    const reply = await f.rawForward("resource", `${origin}/mcp`, { method: req.method, headers, body, vars });
    res.writeHead(reply.status, { "content-type": reply.headers.get("content-type") ?? "" }).end(await reply.text());
  });
  bridge.listen(0, "127.0.0.1");
  await once(bridge, "listening");
  const dir = await mkdtemp(join(tmpdir(), "inline-trial-worker-"));
  t.after(async () => { bridge.closeAllConnections(); bridge.close(); await rm(dir, { recursive: true, force: true }); });
  const upstream = `http://127.0.0.1:${bridge.address().port}/mcp`, out = join(dir, "rows.jsonl");
  for (const arm of ["off", "on"]) {
    if (arm === "on") vars.MCP_INLINE_REQUIRED_DEV_CONNECTION = connectionId;
    await checkArm({ upstream, token, arm, attempts: 1 });
    await runRound({ arm, round: 1, out, upstream, token, pi, agentDir: dir, model: "fake/model", timeoutMs: 20_000,
      only: ["A01", "A02", "B01", "C01", "C02"], setup: { model: "fake/model" }, log: () => {} });
  }
  const rows = await readRows(out);
  assert.deepEqual(rows.map(({ task, arm, status, body_path, leaks }) => [task, arm, status, body_path, leaks]), [
    ["A01", "off", "ok", "read", 0], ["A02", "off", "ok", "none", 0], ["B01", "off", "ok", "read", 0], ["C01", "off", "ok", "none", 0], ["C02", "off", "ok", "none", 0],
    ["A01", "on", "ok", "search+read", 0], ["A02", "on", "ok", "search", 0], ["B01", "on", "ok", "search+read", 0], ["C01", "on", "ok", "none", 0], ["C02", "on", "ok", "none", 0],
  ]);
  assert.ok(offered.every(names => names.length === 18 && !names.includes("key-rotation-note") && !names.includes("oncall-handover")));
  // Reads the account records: the separate ones only, never a body carried by a search.
  const events = (await f.forward("observations", "https://activity.internal/")).body.map(row => row.values.kind);
  assert.equal(events.filter(kind => kind === "load").length, rows.reduce((sum, row) => sum + row.private_reads, 0));
  await setup.remove();
  assert.equal((await f.rows("SELECT count(*) AS n FROM agent_skill_assignments"))[0].n, 0);
  // A deleted skill keeps its ID for good, as the README says.
  await assert.rejects(setup.apply(), /409 skill_tombstoned/);
});
