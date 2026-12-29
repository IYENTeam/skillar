// SPDX-License-Identifier: AGPL-3.0-only
import assert from "node:assert/strict";
import test from "node:test";
import { fixture as reportFixture, ingest, publish } from "./helpers/activity-reports.mjs";
import { seed, seedSuffix } from "./helpers/report-scale.mjs";

const PRIVATE = "skillar://private/00000000-0000-4000-8000-000000000001/aaaa/SKILL.md";
const LOCAL = "skill://local/root/release-notes/SKILL.md";
const SESSION = "session", MAX = 8_640_000_000_000_000;

/** Counts every D1 round trip, D1 statement and R2 read of the next request, and can change consent during a read. */
const counting = `
let count={calls:0,queries:0,gets:0,bytes:0},during=null;
fixtureActions.counted=()=>{const last=count;count={calls:0,queries:0,gets:0,bytes:0};return last;};
fixtureActions.duringRead=(_env,_principal,input)=>{during=input.consent;return {armed:true};};
const countEnvironment=fixtureActions.environment;
fixtureActions.environment=(env)=>{
  countEnvironment?.(env);
  const accounts=env.ACCOUNTS;
  const statement=raw=>new Proxy(raw,{get(target,key){
    if(key==="raw_")return target;
    const value=Reflect.get(target,key,target);
    if(key==="bind")return (...args)=>statement(value.apply(target,args));
    if(["first","all","run"].includes(key))return (...args)=>{count.calls++;count.queries++;return value.apply(target,args);};
    return typeof value==="function"?value.bind(target):value;
  }});
  const database=raw=>new Proxy(raw,{get(target,key){
    if(key==="prepare")return sql=>statement(target.prepare(sql));
    if(key==="batch")return list=>{count.calls++;count.queries+=list.length;return target.batch(list.map(item=>item.raw_??item));};
    const value=Reflect.get(target,key,target);
    return typeof value==="function"?value.bind(target):value;
  }});
  env.ACTIVITY=database(env.ACTIVITY);env.ACCOUNTS=database(env.ACCOUNTS);
  env.ACTIVITY_RAW=new Proxy(env.ACTIVITY_RAW,{get(target,key){
    const value=Reflect.get(target,key,target);
    if(key==="get")return async(...args)=>{
      count.calls++;count.gets++;
      if(during!==null){const consent=during;during=null;
        await accounts.prepare("UPDATE device_consents SET consent_json=?").bind(JSON.stringify(consent)).run();}
      const object=await value.apply(target,args);
      count.bytes+=object?.size??0;
      return object;
    };
    return typeof value==="function"?value.bind(target):value;
  }});
};
`;
const fixture = t => reportFixture(t, { suffix: seedSuffix + counting });
const document = rows => ({ schemaVersion: 2, rows });
const event = (id, kind, revision, { ts = 2000, query, uri, skill = null, text = null, session = SESSION } = {}) => ({
  table: "events", key: JSON.stringify([id]), revision, operation: "upsert", sourceOrder: revision,
  values: { id, session_id: session, kind, ts, runtime: "codex", skill_uri: skill, text,
    data_json: JSON.stringify({ ...(query === undefined ? {} : { query }), ...(uri === undefined ? {} : { uri }) }) },
});
const pick = (entityKey, kind = "search", timestampMs = 2000) => ({ entityKey, kind, timestampMs });
const scope = begin => ({ deviceId: begin.deviceId, sourceDomain: begin.sourceDomain, generation: begin.generation,
  consentVersion: begin.consentVersion, projectId: begin.projectId, rootId: begin.rootId, range: begin.range, backfill: begin.backfill });
const ask = (f, begin, events, changes = {}, who) =>
  f.api("/v1/activity/sessions/event-details", { ...scope(begin), sessionId: SESSION, events, ...changes }, who);
/** Events of a first upload are listed only after the backfill. */
const listFirstUpload = async (f, begin) => assert.equal((await f.api("/v1/activity/skill-usage/backfill", scope(begin))).status, 200);
const states = body => Object.fromEntries(body.events.map(item => [item.entityKey, item.state]));
const grant = { scope: { deviceId: "device-a", projectIds: ["device:device-a"], rootIds: [] } };

test("fifty events in fifty batches read each batch once with a fixed number of other calls", { timeout: 60000 }, async t => {
  const f = await fixture(t), begin = await publish(f, [document([])]);
  await seed(f, begin, 60, (index, revision) => [event(`e${index}`, "search", revision, { query: `query ${index}` }),
    event(`f${index}`, "load", revision, { skill: LOCAL })]);
  await f.send("counted");
  const reply = await ask(f, begin, Array.from({ length: 50 }, (_, n) => pick(`e${n + 5}`)));
  assert.equal(reply.status, 200, JSON.stringify(reply.body));
  assert.deepEqual(reply.body.events, Array.from({ length: 50 }, (_, n) =>
    ({ entityKey: `e${n + 5}`, state: "ok", detail: { kind: "search", value: `query ${n + 5}` } })));
  const spread = (await f.send("counted")).body;
  console.log("50 events, 50 batches:", JSON.stringify(spread));
  assert.equal(spread.gets, 50);
  assert.equal(spread.calls - spread.gets, 12);
  assert.equal((await ask(f, begin, [pick("e7"), pick("f7", "load")])).status, 200);
  const shared = (await f.send("counted")).body;
  console.log("2 events, 1 batch:", JSON.stringify(shared));
  assert.deepEqual([shared.gets, shared.calls - shared.gets], [1, 12]);
  await f.api("/v1/activity/sessions/event-detail", { ...scope(begin), sessionId: SESSION, ...pick("e7") });
  console.log("single event-detail:", JSON.stringify((await f.send("counted")).body));
});

test("each event answers with its own state", { timeout: 60000 }, async t => {
  const f = await fixture(t), begin = await publish(f, [document([
    event("first-upload", "search", 1, { query: "from the first upload" })])]);
  const rows = [
    revision => [event("search", "search", revision, { query: "한국어 검색" }), event("private", "load", revision, { skill: PRIVATE }),
      event("local", "load", revision, { skill: LOCAL }), event("nameless", "load", revision),
      event("file", "read_file", revision, { skill: LOCAL, uri: "references/a.md" }), event("blank", "search", revision, { query: "" }),
      { ...event("broken", "read_file", revision, { skill: PRIVATE }), values: { ...event("broken", "read_file", revision, { skill: PRIVATE }).values, data_json: "{" } },
      event("elsewhere", "search", revision, { query: "another session", session: "other" })],
    revision => [event("expired", "search", revision, { query: "too old" })],
    revision => [event("purged", "search", revision, { query: "swept" })],
    revision => [event("lost", "search", revision, { query: "object gone" })],
    revision => [event("changed", "search", revision, { query: "object replaced" })],
  ];
  await seed(f, begin, rows.length, (index, revision) => rows[index](revision));
  await listFirstUpload(f, begin);
  const object = async batch => (await f.rows("SELECT object_key FROM content_uploads WHERE batch_id=?", batch))[0].object_key;
  await f.db.prepare("UPDATE content_uploads SET created_at=0 WHERE batch_id='scale-2'").run();
  await f.db.prepare("UPDATE content_uploads SET state='purged' WHERE batch_id='scale-3'").run();
  await f.bucket.delete(await object("scale-4"));
  await f.bucket.put(await object("scale-5"), await (await f.bucket.get(await object("scale-1"))).arrayBuffer());
  const reply = await ask(f, begin, [pick("search"), pick("private", "load"), pick("local", "load"), pick("nameless", "load"),
    pick("file", "read_file"), pick("blank"), pick("broken", "read_file"), pick("elsewhere"), pick("expired"), pick("purged"), pick("lost"), pick("changed"),
    pick("never-recorded"), pick("first-upload")]);
  assert.equal(reply.status, 200, JSON.stringify(reply.body));
  const none = (entityKey, state) => ({ entityKey, state });
  assert.deepEqual(reply.body, { schemaVersion: 1, events: [
    { entityKey: "search", state: "ok", detail: { kind: "search", value: "한국어 검색" } },
    { entityKey: "private", state: "ok", detail: { kind: "load", value: null }, skillUri: PRIVATE },
    { entityKey: "local", state: "ok", detail: { kind: "load", value: null }, skillUri: LOCAL },
    none("nameless", "missing"),
    { entityKey: "file", state: "ok", detail: { kind: "read_file", value: "references/a.md" }, skillUri: LOCAL },
    none("blank", "missing"), none("broken", "missing"), none("elsewhere", "missing"), none("expired", "expired"), none("purged", "expired"),
    none("lost", "missing"), none("changed", "missing"), none("never-recorded", "missing"),
    { entityKey: "first-upload", state: "ok", detail: { kind: "search", value: "from the first upload" } },
  ] });
  assert.deepEqual((await f.api("/v1/activity/sessions/event-detail", { ...scope(begin), sessionId: SESSION, includeSkillId: true,
    ...pick("broken", "read_file") })).body, { detail: null });
  // A search read and found without text says so; one that cannot be read does not.
  const single = async key => (await f.api("/v1/activity/sessions/event-detail", { ...scope(begin), sessionId: SESSION, includeSkillId: true, ...pick(key) })).body;
  assert.deepEqual(await single("blank"), { detail: { kind: "search", value: "" } });
  assert.deepEqual(await single("never-recorded"), { detail: null });
  // A selection that disagrees with the record gets nothing, as in the single route.
  assert.deepEqual(states((await ask(f, begin, [pick("search", "read_file"), pick("private", "load", 2001)])).body),
    { search: "missing", private: "missing" });
  await f.db.prepare("UPDATE content_uploads SET created_at=0 WHERE batch_id NOT LIKE 'scale-%'").run();
  assert.deepEqual(states((await ask(f, begin, [pick("first-upload"), pick("search")])).body), { "first-upload": "expired", search: "ok" });
});

test("a batch outside the current grant is not read, and the others still answer", { timeout: 60000 }, async t => {
  const f = await fixture(t), begin = await publish(f, [document([event("snapshot", "search", 1, { query: "before" })])]);
  await listFirstUpload(f, begin);
  const later = { ...begin, range: { fromMs: 5000, toMs: MAX }, backfill: null };
  await seed(f, begin, 1, (_, revision) => [event("before", "search", revision, { query: "before the new grant" })]);
  const { deviceId, sourceDomain, generation, consentVersion, projectId, rootId, range, backfill } = later;
  const seeded = await f.send("seedBatches", { scope: { deviceId, sourceDomain, generation, consentVersion, projectId, rootId, range, backfill },
    sequence: 2, cut: begin.cut + 1, documents: [[event("after", "search", begin.cut + 2, { ts: 6000, query: "after the new grant" })]],
    createdAt: [Date.now()] });
  assert.equal(seeded.status, 200, JSON.stringify(seeded.body));
  await f.consent(begin, { ...grant, grantedAtMs: 5000, backfill: undefined });
  await f.send("counted");
  const reply = await ask(f, later, [pick("before"), pick("after", "search", 6000), pick("snapshot")]);
  assert.equal(reply.status, 200, JSON.stringify(reply.body));
  assert.deepEqual(states(reply.body), { before: "not_allowed", after: "ok", snapshot: "not_allowed" });
  assert.equal((await f.send("counted")).body.gets, 1);
});

test("a first upload of eight pages is read once for all its events", { timeout: 60000 }, async t => {
  const f = await fixture(t), pages = n => Array.from({ length: n }, (_, page) =>
    document([event(`p${page}`, "search", 1, { query: `page ${page}` })]));
  const begin = await publish(f, pages(8));
  await listFirstUpload(f, begin);
  await f.send("counted");
  const reply = await ask(f, begin, Array.from({ length: 8 }, (_, page) => pick(`p${page}`)));
  assert.deepEqual(reply.body.events.map(item => item.detail?.value), Array.from({ length: 8 }, (_, page) => `page ${page}`));
  const used = (await f.send("counted")).body;
  console.log("8 events, first upload of 8 pages:", JSON.stringify(used));
  assert.equal(used.gets, 8);
  assert.ok(used.calls <= 250, JSON.stringify(used));
});

test("consent, device, account and account state refuse the whole request", { timeout: 60000 }, async t => {
  const f = await fixture(t), begin = await publish(f, [document([])]);
  await seed(f, begin, 1, (_, revision) => [event("search", "search", revision, { query: "secret" }), event("file", "read_file", revision, { uri: "a.md" })]);
  const who = changes => ({ kind: "device", accountId: "account-a", deviceId: "device-a", generation: 1, shardId: "activity-00",
    scopes: ["activity:read"], issuer: "https://skillar.sh", sessionId: null, ...changes });
  const refused = async (status, error, changes, principal, events = [pick("search")]) => {
    await f.send("counted");
    assert.deepEqual(await ask(f, begin, events, changes, principal), { status, body: { error } });
    assert.equal((await f.send("counted")).body.gets, 0);
  };
  assert.equal((await ask(f, begin, [pick("search")], {}, who({}))).status, 200);
  await refused(403, "forbidden", { deviceId: "device-b" });
  await refused(403, "forbidden", {}, who({ deviceId: "device-b" }));
  await refused(403, "forbidden", {}, who({ generation: 2 }));
  await refused(403, "forbidden", {}, who({ scopes: ["activity:ingest"] }));
  await refused(403, "tenant_fenced", {}, who({ accountId: "account-b" }));
  await refused(403, "consent_required", { consentVersion: 2 });
  await f.consent(begin, { ...grant, contentKinds: ["query"] });
  await refused(403, "content_not_allowed");
  await f.consent(begin, { ...grant, contentKinds: ["prompt", "args", "error", "path", "span-attributes", "private-skills"] });
  await refused(403, "content_not_allowed", {}, undefined, [pick("search"), pick("file", "read_file")]);
  await f.accounts.prepare("UPDATE device_consents SET consent_json=?").bind(JSON.stringify({ mode: "local-only" })).run();
  await refused(403, "consent_required");
  await f.consent(begin, grant);
  await f.accounts.prepare("UPDATE devices SET revoked_at=1").run();
  await refused(403, "consent_required");
  await f.accounts.prepare("UPDATE devices SET revoked_at=NULL").run();
  await f.db.prepare("UPDATE tenant_fences SET state='closed'").run();
  await refused(403, "tenant_fenced");
  await f.db.prepare("UPDATE tenant_fences SET state='active'").run();
  // Withdrawn while the batch is being read: the text is already in memory and must stay there.
  await f.send("duringRead", { consent: { mode: "local-only" } });
  assert.deepEqual(await ask(f, begin, [pick("search")]), { status: 403, body: { error: "consent_required" } });
  assert.equal((await f.send("counted")).body.gets, 1);
});

test("the request is strict and holds at most fifty different events", { timeout: 60000 }, async t => {
  const f = await fixture(t), begin = await publish(f, [document([])]);
  const many = length => Array.from({ length }, (_, n) => pick(`e${n}`));
  assert.equal((await ask(f, begin, many(50))).status, 200);
  await f.send("counted");
  for (const [events, changes] of [[many(51)], [[]], [[pick("a"), pick("a")]], [[pick("a", "prompt")]], [[pick("")]],
    [[{ ...pick("a"), sessionId: SESSION }]], [[pick("a")], { extra: 1 }], [[pick("a")], { sessionId: "" }]]) {
    assert.deepEqual(await ask(f, begin, events, changes), { status: 400, body: { error: "invalid_request" } });
  }
  assert.equal((await f.send("counted")).body.calls, 0);
});

test("batches over the read budget are deferred, and asking again finishes them", { timeout: 60000 }, async t => {
  const f = await fixture(t), begin = await publish(f, [document([])]);
  for (const n of [0, 1, 2]) {
    await ingest(f, begin, [event(`big${n}`, "search", begin.cut + n + 1, { query: `big ${n}`, text: "x".repeat(5 * 1024 * 1024) })],
      { from: begin.cut + n, through: begin.cut + n + 1, sequence: n + 1 });
  }
  await f.send("counted");
  let wanted = ["big0", "big1", "big2"], rounds = 0;
  while (wanted.length > 0) {
    const { body } = await ask(f, begin, wanted.map(key => pick(key)));
    const used = (await f.send("counted")).body;
    console.log("5 MiB batches:", JSON.stringify(used));
    assert.ok(used.gets <= 128 && used.calls <= 140, JSON.stringify(used));
    assert.equal(states(body)[wanted[0]], "ok");
    wanted = body.events.filter(item => item.state === "deferred").map(item => item.entityKey);
    assert.ok(++rounds <= 3);
  }
  assert.equal(rounds, 3);
});
