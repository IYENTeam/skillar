import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { fixtureSearchEnv } from "../../../scripts/test-search-provider.mjs";
import { checkShape, readRows, runRound } from "../run.mjs";
import { trialSetup, trialSkillId } from "../setup.mjs";
import { tasks } from "../tasks.mjs";

process.env.SKILLAR_FIXTURE_ORIGIN = "https://dev.skillar.sh";
const { origin } = await import("../../../worker/test/helpers/private-mcp-auth.mjs");
const { createPrivateMcpNativeFixture } = await import("../../../worker/test/helpers/private-mcp-native.mjs");
delete process.env.SKILLAR_FIXTURE_ORIGIN;
const pi = fileURLToPath(new URL("./fake-pi.mjs", import.meta.url));

test("setup, shape check and runs work against the real Worker code on the dev origin", { timeout: 120_000 }, async t => {
  const offered = [];
  const f = await createPrivateMcpNativeFixture(t, { newSearchAccounts: null, outboundService: async request => {
    const { query, candidates } = JSON.parse((await request.json()).messages[1].content);
    offered.push(candidates.map(({ name }) => name));
    const wanted = tasks.find(task => query.includes(task.prompt)).skill;
    // The old search path, which a candidate list comes from, takes a ranking only.
    const ids = [...candidates].sort((x, y) => (y.name === wanted) - (x.name === wanted)).slice(0, 2).map(({ id }) => id);
    return Response.json({ choices: [{ message: { content: JSON.stringify(ids.map(id => ({ id, reason: "맞는 양식" }))) } }] });
  } });
  assert.equal((await f.api("/search-provider", "POST", fixtureSearchEnv)).status, 200);
  const { token, connection: { connectionId } } = await f.pat(true);
  const { cookie } = (await f.forward("session", origin, { method: "GET" })).body;
  const send = (url, { method, headers, body }) => f.rawForward("web", url, { method, headers, body });
  const setup = trialSetup({ cookie, connectionId, send, log: () => {} });
  await setup.apply();
  await setup.apply();
  const assigned = (await f.rows("SELECT skill_id FROM agent_skill_assignments WHERE connection_id=?", connectionId)).map(row => row.skill_id);
  assert.deepEqual(assigned.sort(), tasks.map(task => trialSkillId(task.skill)).sort());

  const bridge = createServer(async (req, res) => {
    let body = "";
    for await (const chunk of req) body += chunk;
    const { host, connection, "content-length": _length, "transfer-encoding": _encoding, ...headers } = req.headers;
    const reply = await f.rawForward("resource", `${origin}/mcp`, { method: req.method, headers, body });
    res.writeHead(reply.status, { "content-type": reply.headers.get("content-type") ?? "" }).end(await reply.text());
  });
  bridge.listen(0, "127.0.0.1");
  await once(bridge, "listening");
  const dir = await mkdtemp(join(tmpdir(), "guidance-trial-worker-"));
  t.after(async () => { bridge.closeAllConnections(); bridge.close(); await rm(dir, { recursive: true, force: true }); });
  const upstream = `http://127.0.0.1:${bridge.address().port}/mcp`, out = join(dir, "rows.jsonl");
  await checkShape({ upstream, token });
  for (const arm of ["old", "new"]) {
    await runRound({ arm, round: 1, out, upstream, token, pi, agentDir: dir, model: "fake/model", timeoutMs: 20_000,
      only: ["A01", "A02", "B01", "C01"], setup: { model: "fake/model" }, log: () => {} });
  }
  const rows = await readRows(out);
  assert.deepEqual(rows.map(({ task, arm, status, chose, read }) => [task, arm, status, chose, read]), [
    ["A01", "old", "ok", true, true], ["A02", "old", "ok", false, false], ["B01", "old", "ok", true, true], ["C01", "old", "ok", true, false],
    ["A01", "new", "ok", true, true], ["A02", "new", "ok", true, true], ["B01", "new", "ok", true, true], ["C01", "new", "ok", true, false],
  ]);
  assert.ok(rows.every(row => row.searches.every(search => search.shape === "candidates" && search.bodies === 0)));
  // Reads the account records: the separate ones only, never a body carried by a search.
  const events = (await f.forward("observations", "https://activity.internal/")).body.map(row => row.values.kind);
  assert.equal(events.filter(kind => kind === "load").length, rows.reduce((sum, row) => sum + row.private_reads, 0));
  await setup.remove();
  assert.equal((await f.rows("SELECT count(*) AS n FROM agent_skill_assignments"))[0].n, 0);
  // A deleted skill keeps its ID for good, as the README says.
  await assert.rejects(setup.apply(), /409 skill_tombstoned/);
});
