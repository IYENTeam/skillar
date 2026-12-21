import assert from "node:assert/strict";
import test from "node:test";
import { currentDeviceConsent, readDeviceConsent, setDeviceConsent } from "../../site/lib/activity-consent.ts";
import { buildConsent, reactivationDraft } from "../../site/src/dashboard/consent.ts";
import { distImport } from "./_helpers.mjs";
import { fixture, grant } from "./helpers/sync-cloud.mjs";

const { runCloudStep } = await distImport("sync/cloud.js");
const { createStore } = await distImport("store/index.js");
const { journalHead } = await distImport("sync/journal.js");

test("turning upload off sends neither queued nor new search metadata", async t => {
  const f = await fixture(t);
  await f.setConsent(grant(null, { contentKinds: ["query"] }));
  const step = () => runCloudStep(f.home, f.source, { fetcher: f.fetcher });
  let phase;
  for (let turn = 0; turn < 10 && phase !== "caught-up"; turn++) phase = (await step()).phase;
  assert.equal(phase, "caught-up");

  const store = createStore(f.db);
  const now = Date.now();
  const sessionId = store.upsertSession({ runtime: "codex", runtimeSessionId: "disabled-upload" }, now);
  const search = id => assert.equal(store.append({ id, ts: now, kind: "search", source: "mcp",
    ref: { runtime: "codex" }, data: { query: id } },
  { sessionId, method: "runtime_id" }, store.directActivityGrant()), true);
  assert.ok(store.directActivityGrant());
  search("queued-search");
  const manifestsBefore = await f.remote.rows("SELECT batch_id FROM content_manifests");
  await f.setConsent({ mode: "local-only" });
  const callStart = f.calls.length;
  assert.equal((await step()).phase, "local-only");
  search("disabled-search");
  assert.equal((await step()).phase, "local-only");
  assert.deepEqual(f.calls.slice(callStart).map(call => call.path), ["/v1/devices/self", "/v1/devices/self"]);
  assert.deepEqual(await f.remote.rows("SELECT batch_id FROM content_manifests"), manifestsBefore);
  assert.deepEqual(await f.remote.rows("SELECT entity_key FROM event_facts"), []);
  assert.deepEqual(f.db.prepare("SELECT id FROM events ORDER BY id").all().map(row => row.id),
    ["disabled-search", "queued-search"]);
});

test("turning upload off and explicitly saving the previous selection resumes only new activity", async t => {
  const f = await fixture(t);
  const { deviceId, accountId, generation } = f.connection;
  const sessionId = "browser-session";
  const principal = { accountId, generation, sessionId };
  const env = { ACCOUNTS: f.remote.accounts };
  let now = Date.now();
  const realNow = Date.now;
  t.after(() => { Date.now = realNow; });
  Date.now = () => now;
  await env.ACCOUNTS.prepare("INSERT INTO sessions VALUES (?, ?, ?)")
    .bind(sessionId, accountId, Math.floor(now / 1000) + 3600).run();
  const save = async (baseVersion, consent) => {
    const response = await setDeviceConsent(principal, deviceId, { baseVersion, consent }, env);
    assert.equal(response.status, 200);
    return response.json();
  };
  const fetcher = async (url, init) => {
    if (new URL(url).pathname !== "/v1/devices/self") return f.fetcher(url, init);
    return Response.json({ accountId, deviceId, generation, shardId: "activity-00",
      scopes: ["activity:read", "activity:ingest"], ingestEnabled: true,
      ...await currentDeviceConsent(env, { accountId, deviceId, generation }) });
  };
  const step = () => runCloudStep(f.home, f.source, { fetcher });
  const catchUp = async () => {
    for (let turn = 0; turn < 10; turn++) if ((await step()).phase === "caught-up") return;
    assert.fail("sync did not catch up");
  };

  await save(0, grant(null, { contentKinds: ["query"] }));
  await catchUp();
  const store = createStore(f.db);
  const localSession = store.upsertSession({ runtime: "codex", runtimeSessionId: "reactivation" }, now);
  const search = id => assert.equal(store.append({ id, ts: now, kind: "search", source: "mcp",
    ref: { runtime: "codex" }, data: { query: id } },
  { sessionId: localSession, method: "runtime_id" }, store.directActivityGrant()), true);

  await save(1, { mode: "local-only" });
  assert.equal((await step()).phase, "local-only");
  now++;
  search("while-off");
  const state = await (await readDeviceConsent(principal, deviceId, env)).json();
  const draft = reactivationDraft(state.previousContentKinds, state.previousRetention);
  assert.deepEqual(draft.kinds, ["query"]);
  assert.equal(state.version, 2);
  assert.equal((await step()).phase, "local-only");
  const built = buildConsent(draft, deviceId, state.version, now);
  assert.equal(built.ok, true);
  const saved = await save(state.version, built.consent);
  assert.deepEqual(saved.consent.contentKinds, ["query"]);
  assert.equal(saved.consent.backfill, undefined);
  now++;
  search("before-daemon-confirmation");

  now += 30_000;
  await catchUp();
  search("after-confirmation");
  await catchUp();
  await catchUp();
  assert.deepEqual(f.db.prepare("SELECT id FROM events ORDER BY id").all().map(row => row.id),
    ["after-confirmation", "before-daemon-confirmation", "while-off"]);
  const storedRows = [];
  for (const receipt of await f.remote.rows("SELECT batch_id FROM content_manifests")) {
    const stored = await f.remote.send("readCdc", { sourceDomain: journalHead(f.db).sourceDomain,
      batchId: receipt.batch_id });
    assert.equal(stored.status, 200);
    storedRows.push(...stored.body.rows);
  }
  assert.deepEqual(storedRows.map(row => [row.table, row.values.ts]), [["events", now]]);
  assert.equal(storedRows[0].values.data_json, undefined);
  // The existing partial-consent payload is stored but is not eligible for aggregation.
  assert.deepEqual(await f.remote.rows("SELECT entity_key FROM event_facts"), []);
});
