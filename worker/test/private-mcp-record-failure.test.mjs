// SPDX-License-Identifier: AGPL-3.0-only
import assert from "node:assert/strict";
import test from "node:test";
import { fixtureSearchEnv, fixtureSearchResponse } from "../../scripts/test-search-provider.mjs";
import { createPrivateSkillPackage } from "../../shared/dist/private-skill-package.js";
import { origin } from "./helpers/private-mcp-auth.mjs";
import { createPrivateMcpNativeFixture, skillId } from "./helpers/private-mcp-native.mjs";

const packet = () => createPrivateSkillPackage([{ path: "SKILL.md", mediaType: "text/markdown",
  bytes: new TextEncoder().encode("---\nname: quartz\ndescription: Deploy quartz services\n---\nBody.\n") }]);
const wire = value => `skill://private/${skillId}/${value.manifestDigest}/SKILL.md`;
function completed(response) {
  assert.equal(response.status, 200);
  assert.equal(response.body.error, undefined);
  return response.body.result;
}

async function setup(t) {
  const logs = [];
  const f = await createPrivateMcpNativeFixture(t, { outboundService: fixtureSearchResponse,
    handleStructuredLogs: entry => logs.push(entry.message) });
  assert.equal((await f.api("/search-provider", "POST", fixtureSearchEnv)).status, 200);
  const value = await packet();
  await f.publish(value);
  const issued = await f.pat(true);
  await f.assign(issued.connection.connectionId, value.manifestDigest);
  const fault = body => f.forward("fault", origin, { body });
  const calls = {
    search: () => f.mcp(issued.token, "tools/call", { name: "search_skills", arguments: { query: "quartz" } }),
    read: () => f.mcp(issued.token, "resources/read", { uri: wire(value) }),
  };
  const recorded = async () => (await f.forward("observations", origin)).body?.length ?? 0;
  const comparable = (kind, response) => kind === "search" ?
    { ...completed(response).structuredContent, trace_id: "" } : completed(response).contents;
  const timed = async call => { const started = Date.now(); const response = await call();
    return { response, ms: Date.now() - started }; };
  return { f, logs, fault, calls, recorded, comparable, timed };
}
async function until(check, ms = 20_000) {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise(resolve => setTimeout(resolve, 200))) {
    if (await check()) return;
  }
  assert.fail("condition not reached");
}

test("IYEN-339: search and read answer the same when the record fails, hangs or lags", { timeout: 90_000 }, async t => {
  const { logs, fault, calls, recorded, comparable, timed } = await setup(t);
  for (const kind of ["search", "read"]) {
    const normal = comparable(kind, await calls[kind]());
    const missed = () => logs.filter(line => line.includes(`mcp_record_missed ${kind} `));
    await fault({ mode: "unavailable" });
    assert.deepEqual(comparable(kind, await calls[kind]()), normal);
    await until(() => missed().length === 1);
    assert.match(missed()[0], /status_503/);
    assert.doesNotMatch(missed()[0], /quartz|account-a|skill:/);
    await fault({ mode: "hang" });
    const hung = await timed(calls[kind]);
    assert.deepEqual(comparable(kind, hung.response), normal);
    assert.ok(hung.ms < 3_000, `${kind} took ${hung.ms}ms`);
    const before = await recorded();
    await fault({ mode: "slow", delayMs: 10_000 });
    const slow = await timed(calls[kind]);
    assert.deepEqual(comparable(kind, slow.response), normal);
    assert.ok(slow.ms < 3_000, `${kind} took ${slow.ms}ms`);
    await until(async () => await recorded() === before + 1);
    await fault({ mode: "none" });
  }
});

test("IYEN-339: a slow save does not hold the next search, and every queued search is recorded", { timeout: 90_000 }, async t => {
  const { fault, calls, recorded, timed } = await setup(t);
  completed((await calls.search()));
  const before = await recorded();
  await fault({ storeMs: 3_000 });
  for (let i = 0; i < 6; i++) {
    const found = await timed(calls.search);
    completed(found.response);
    assert.ok(found.ms < 3_000, `search took ${found.ms}ms`);
  }
  await until(async () => await recorded() === before + 6, 60_000);
});

test("IYEN-339: a save that outlasts the reply still lands, and a late failure is counted once", { timeout: 90_000 }, async t => {
  const { logs, fault, calls, recorded } = await setup(t);
  completed(await calls.search());
  const missed = () => logs.filter(line => line.includes("mcp_record_missed "));
  const before = await recorded();
  await fault({ storeMs: 3_000 });
  completed(await calls.search());
  await until(async () => await recorded() === before + 1, 40_000);
  assert.deepEqual(missed(), []);
  await fault({ storeMs: 3_000, storeFails: true });
  completed(await calls.search());
  await until(() => missed().length === 1);
  assert.match(missed()[0], /mcp_record_missed search /);
  await new Promise(resolve => setTimeout(resolve, 2_000));
  assert.equal(missed().length, 1);
});

test("IYEN-339: an account is purged while a save is running", { timeout: 60_000 }, async t => {
  const { f, fault, calls } = await setup(t);
  completed(await calls.search());
  await fault({ storeMs: 3_000 });
  completed(await calls.search());
  const purged = await f.forward("purge", origin);
  assert.equal(purged.status, 200, JSON.stringify(purged.body));
});

test("IYEN-339: an accepted save lost with its instance is counted once", { timeout: 120_000 }, async t => {
  const { f, logs, fault, calls } = await setup(t);
  completed(await calls.search());
  await fault({ storeMs: 60_000 });
  completed(await calls.search());
  await f.forward("reset", origin);
  const missed = () => logs.filter(line => line.includes("mcp_record_missed "));
  await until(() => missed().length === 1, 60_000);
  assert.match(missed()[0], /search interrupted/);
});

for (const kind of ["search", "read"]) test(`IYEN-339: a connection revoked while the ${kind} is recorded is still refused`, async t => {
  const { fault, calls } = await setup(t);
  await fault({ mode: "revoke" });
  const response = await calls[kind]();
  assert.match(JSON.stringify(response.body), /authorization expired/);
  assert.doesNotMatch(JSON.stringify(response.body), /trace_id|"contents"/);
});

// A turn's time limit must start when its save starts, not when it joins the queue.
test("IYEN-339: queued saves that each take 30s are all recorded, one at a time", { timeout: 300_000 }, async t => {
  const { f, logs, fault, calls, recorded } = await setup(t);
  completed(await calls.search());
  const before = await recorded();
  await fault({ storeMs: 10_000 }); // a save writes to R2 three times
  const answered = [];
  for (let i = 0; i < 6; i++) {
    completed(await (i < 5 ? calls.search() : calls.read()));
    answered.push(Date.now());
    await new Promise(resolve => setTimeout(resolve, 3_000));
  }
  await until(async () => await recorded() === before + 6, 230_000);
  // Each carries when it was asked for, not when its turn to be saved came, about 30s later per save ahead.
  const rows = (await f.forward("rows", origin)).body;
  const stamped = (table, column) => rows.filter(row => row.table === table).map(row => row.values[column]);
  const times = stamped("events", "ts").slice(before);
  assert.equal(times.length, 6);
  times.forEach((time, i) => assert.ok(time <= answered[i] && time > answered[i] - 5_000, `save ${i}: ${answered[i] - time}ms`));
  assert.deepEqual(stamped("loads", "created_at"), [times[5]]);
  assert.deepEqual(logs.filter(line => line.includes("mcp_record_missed ")), []);
});

test("IYEN-339: a session starts when its first search was asked for", { timeout: 120_000 }, async t => {
  const { f, fault, calls, recorded } = await setup(t);
  await fault({ storeMs: 5_000 });
  completed(await calls.search());
  const answered = Date.now();
  await until(async () => await recorded() === 1, 60_000);
  const rows = (await f.forward("rows", origin)).body;
  const [session] = rows.filter(row => row.table === "sessions"), [event] = rows.filter(row => row.table === "events");
  assert.equal(session.values.started_at, event.values.ts);
  assert.ok(event.values.ts <= answered && event.values.ts > answered - 5_000);
});
