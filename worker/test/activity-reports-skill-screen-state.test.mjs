// 스킬 화면 보고서가 저장해 둔 자료와 그 뒤 배치만 읽고도 원본을 모두 읽은 값과 같은지 본다.
import assert from "node:assert/strict";
import test from "node:test";
import { publish, query, result, runtime } from "./helpers/activity-reports.mjs";
import { answer, ask, both, fixture, upload } from "./helpers/skill-screen-state.mjs";

const DAY = 86_400_000, MINUTE = 60_000;
const document = rows => ({ schemaVersion: 2, rows });
const row = (table, key, values, revision) => ({ table, key: JSON.stringify([key]), revision,
  operation: values === null ? "delete" : "upsert", sourceOrder: revision, values });
const clock = row("recording_clock", 1, { singleton: 1, domain: "original-domain", position: 0 }, 1);
const uri = n => `skill://private/${String(n).repeat(8)}-1111-4111-8111-111111111111/SKILL.md`;
const skill = (n, revision, changes = {}) => row("skills", uri(n), { uri: uri(n), root_id: "root", name: `named-${n}`, description: "private description",
  tags_json: "[]", when_to_use: null, examples_json: "[]", aliases_ko_json: "[]", group_id: null, group_stage: null,
  invocation: "automatic", body_head: "private body", digest: "sha256:skill", manifest_digest: "sha256:skill",
  resources_json: "[]", mtime_ms: 0, removed_at: null, ...changes }, revision);
const session = (id, startedAt, revision, changes = {}) => row("sessions", id, { id, runtime: "codex", runtime_session_id: id,
  conversation_id: null, client_name: null, cwd: "/private/path", started_at: startedAt, ended_at: null, first_prompt: "private question",
  end_orders_json: "{}", ...changes }, revision);
const event = (id, sessionId, ts, kind, revision, data = {}, changes = {}) => row("events", id, { id, ts, kind, source: "mcp",
  session_id: sessionId, attribution_method: "runtime_id", attribution_reason: null, runtime: "codex", trace_id: null, load_id: null,
  skill_uri: null, text: null, text_length: null, text_digest: null, data_json: JSON.stringify(data), tool_use_id: null,
  turn_key: null, call_id: null, span_id: null, source_key: null, recording_orders_json: "{}", ...changes }, revision);
const load = (n, revision, digest) => row("loads", `load-${n}`, { load_id: `load-${n}`, trace_id: null, uri: uri(n % 4),
  manifest_digest: digest, resources_json: "[]", created_at: 0 }, revision);

/** Repeatable numbers. */
function random(seed) {
  let state = seed;
  const next = () => { state = (state * 1103515245 + 12345) % 2147483648; return state / 2147483648; };
  return { next, int: n => Math.floor(next() * n), pick: list => list[Math.floor(next() * list.length)] };
}
/** Uploads that add, change, move and delete every kind of row this screen reads, and rows it does not. */
function history(seed, total, { now, first = 2, direct = false }) {
  const r = random(seed), documents = [];
  for (let index = 0; index < total; index++) {
    const revision = first + index, at = now - 28 * DAY + Math.floor(index * 27 * DAY / total), rows = new Map();
    const add = item => rows.set(`${item.table}${item.key}`, item);
    for (let n = 0; n < 6; n++) {
      const id = `s${r.int(12)}`, name = `e${r.int(total * 3)}`, n4 = r.int(4), ts = at + r.int(DAY);
      if (direct) {
        // Now and then an event no direct upload makes: its session stays out of the list.
        const kind = r.next() < 0.03 ? "tool_call" : r.pick(["search", "load", "read_file"]);
        add(event(name, r.next() < 0.1 ? "unattributed" : id, ts, kind, revision, kind === "search" ? { candidates: [{ uri: uri(n4), rank: 1 }] } : {},
          { skill_uri: kind === "load" ? uri(n4) : null, runtime: r.pick(["codex", "claude-code", "unknown"]) }));
        continue;
      }
      const roll = r.int(16);
      if (roll < 2) add(session(id, at, revision, { runtime: r.pick(["codex", "claude-code"]), first_prompt: r.pick([null, "private question",
        "[cron:11111111-1111-4111-8111-111111111111 nightly] run", "Generate a concise, single-line task title for this"]) }));
      else if (roll < 3) add(r.next() < 0.2 ? row("sessions", id, null, revision) : skill(n4, revision, { removed_at: r.pick([null, null, at]) }));
      else if (roll < 4) add(load(r.int(6), revision, `sha256:${r.int(9)}`));
      else if (roll < 5) add(row("events", name, null, revision));
      else if (roll < 7) add(event(name, id, ts, r.pick(["tool_call", "llm_call", "session_start"]), revision, { toolName: "private tool" }, { text: "private args" }));
      else if (roll < 9) add(event(name, id, ts, "load", revision, r.pick([{}, { uri: uri(n4) }, { manifestDigest: `sha256:${r.int(9)}` }]),
        { skill_uri: r.pick([null, uri(n4)]), load_id: r.pick([null, `load-${r.int(6)}`]) }));
      else if (roll < 11) add(event(name, id, ts, "search", revision, { traceId: r.pick([undefined, `t${r.int(9)}`]), query: "private query",
        requestId: r.pick([undefined, `r${r.int(30)}`]), candidates: [{ uri: uri(n4), rank: 2, reason: "private reason" }, { uri: uri(r.int(4)), rank: 1 }] }));
      else if (roll < 14) add(event(name, id, ts, "skill_request", revision, { requestId: `r${r.int(30)}`, operation: r.pick(["search", "load"]),
        status: r.pick(["in_progress", "succeeded", "failed", "cancelled"]), uri: r.pick([undefined, uri(n4)]), startedAt: r.pick([undefined, ts - 5]),
        traceId: r.pick([undefined, `t${r.int(9)}`]), total: r.pick([undefined, 0, 2]), firstCandidateUri: r.pick([undefined, uri(n4)]),
        candidates: r.pick([undefined, [{ uri: uri(n4) }, { uri: uri(r.int(4)) }]]), abstained: r.pick([undefined, { reason: "no_overlap" }]) }));
      else if (roll < 15) add(event(name, id, ts, "error", revision, { tool: r.pick(["search_skills", "load_skill", "resources/read"]),
        code: "failed", uri: uri(n4), message: "private message" }, { text: "private error" }));
      else add(event(name, id, ts, r.pick(["prompt", "read_file", "native_skill"]), revision, {}, { text: "private prompt" }));
    }
    documents.push([...rows.values()]);
  }
  return documents;
}
const ages = (total, now) => Array.from({ length: total }, (_, index) => now - 28 * DAY + Math.floor(index * 27 * DAY / total));
const filters = now => [{}, { from: now - 7 * DAY, to: now }, { to: now - 7 * DAY }, { runtime: ["claude-code"] }, { automated: "include" },
  { automated: "only" }, { from: now - 20 * DAY, runtime: ["codex"], automated: "include" }];
async function same(f, begin, list, label) {
  for (const filter of list) {
    const { copy, full } = await both(f, begin, filter);
    assert.deepEqual(answer(copy), answer(full), `${label} ${JSON.stringify(filter)}`);
    assert.ok(copy.read.screen > 0, `${label}: the stored copy was not used`);
  }
}

test("the stored copy gives the numbers of a full read for every filter while records change", { timeout: 240000 }, async t => {
  const f = await fixture(t), now = Date.now(), total = 90;
  const begin = await publish(f, [document([clock, skill(0, 1), skill(1, 1), session("s0", now - 29 * DAY, 1), session("old", now - 29 * DAY, 1)]),
    document([event("e0", "s0", now - 29 * DAY, "load", 1, {}, { skill_uri: uri(0) }),
      event("old-load", "old", now - 29 * DAY, "load", 1, {}, { skill_uri: uri(1) })])]);
  const documents = history(7, total, { now }), created = ages(total, now);
  let at = await upload(f, begin, { sequence: 1, cut: begin.cut }, documents.slice(0, 60), created.slice(0, 60));
  await runtime(f, { ...begin, cut: at.cut }, { activeRequests: ["r1", "r2"] });

  // A budget too small for everything: what is there so far is not enough, and the report says so by reading the source.
  await f.fill({ reads: 20 });
  assert.equal((await f.state()).sequence < 60, true);
  await same(f, { ...begin, cut: at.cut }, [{}], "partly built");
  await f.fill({ runs: 6, reads: 20 });
  assert.deepEqual([(await f.state()).ready, (await f.state()).due], [1, 0]);
  await same(f, begin, filters(now), "built");

  // New activity is in the next report without another fill.
  at = await upload(f, begin, at, documents.slice(60), created.slice(60));
  await runtime(f, { ...begin, cut: at.cut }, { activeRequests: ["r3"] }, 2);
  const before = await f.state();
  await same(f, begin, filters(now), "with a tail");
  assert.equal((await f.state()).sequence, before.sequence);
  const tail = await ask(f, begin, {}, { tz: "Etc/GMT+1" });
  // The batches since the copy and the runtime context, nothing older.
  assert.equal(tail.read.source, total - before.sequence + 1);
  await f.fill({ tail: 5 });
  assert.equal((await f.state()).sequence, total);
  await same(f, begin, filters(now), "folded again");
});

test("a skill screen asked for together with another report answers from its copy and both end", { timeout: 60000 }, async t => {
  const f = await fixture(t), now = Date.now(), total = 20;
  const begin = await publish(f, [document([clock])]);
  const at = await upload(f, begin, { sequence: 1, cut: begin.cut }, history(7, total, { now }), ages(total, now));
  await runtime(f, { ...begin, cut: at.cut }, {});
  await f.fill();
  const alone = await ask(f, begin, {});
  assert.deepEqual([alone.read.screen > 0, alone.read.source], [true, 1]);
  const requests = [query(begin, { kind: "sessions", filter: {} }), query(begin, { kind: "skill-screen", filter: {} }, { tz: "Etc/GMT+1" })];
  const ended = requests.map(request => f.finished(request.requestId));
  await Promise.all(requests.map(request => f.api("/v1/activity/query", request)));
  assert.deepEqual((await Promise.all(ended)).map(item => item.state), ["complete", "complete"]);
  const [list, screen] = await Promise.all(requests.map(request => result(f, request)));
  assert.equal(list.value.payload.length, alone.value.payload.sessions);
  assert.deepEqual(screen.value.payload, alone.value.payload);
});

test("a source of events only gives the same numbers and sessions", { timeout: 180000 }, async t => {
  const f = await fixture(t), now = Date.now(), total = 60;
  const begin = await publish(f, [document([])], { backfill: null });
  const documents = history(11, total, { now, direct: true }), created = ages(total, now);
  const at = await upload(f, begin, { sequence: 1, cut: begin.cut }, documents.slice(0, 40), created.slice(0, 40));
  await runtime(f, { ...begin, cut: at.cut }, {});
  await f.fill();
  await same(f, begin, filters(now), "events only");
  const end = await upload(f, begin, at, documents.slice(40), created.slice(40));
  await runtime(f, { ...begin, cut: end.cut }, {}, 2);
  await same(f, begin, filters(now), "events only with a tail");
  assert.ok((await both(f, begin, {})).copy.value.payload.sessions > 0);
});

test("expired and purged records leave the numbers at once and the stored copy soon after", { timeout: 240000 }, async t => {
  const f = await fixture(t), now = Date.now(), total = 60;
  const begin = await publish(f, [document([clock, session("first", now - 29 * DAY, 1),
    event("first-load", "first", now - 29 * DAY, "load", 1, {}, { skill_uri: uri(0) })])]);
  const documents = history(23, total + 1, { now }), created = ages(total, now);
  let at = await upload(f, begin, { sequence: 1, cut: begin.cut }, documents.slice(0, total), created);
  await runtime(f, { ...begin, cut: at.cut }, {});
  await f.fill();
  await same(f, begin, [{}], "before");

  // Purged although its grant would still keep it: a terminal upload is never read again.
  await f.db.prepare("UPDATE content_uploads SET state='purged' WHERE batch_id='scale-3'").run();
  await same(f, begin, filters(now), "purged, copy not rewritten");
  assert.equal((await both(f, begin, {})).copy.value.coverage.expired, true);
  await f.fill();
  assert.deepEqual([(await f.state()).dropped_through, (await f.state()).due], [3, 0]);
  await same(f, begin, filters(now), "purged, copy rewritten");

  // Fifteen days later about half of the uploads are past retention. One more keeps the source alive.
  await f.action("moveClock", { ms: 15 * DAY });
  at = await upload(f, begin, at, documents.slice(total), [now + 15 * DAY]);
  await runtime(f, { ...begin, cut: at.cut }, { capturedAtMs: now + 15 * DAY }, 2);
  await same(f, begin, filters(now), "expired, copy not rewritten");
  const held = await f.state();
  await f.fill();
  const state = await f.state();
  assert.ok(state.dropped_through > 20 && state.state_id !== held.state_id, JSON.stringify(state));
  await same(f, begin, filters(now), "expired, copy rewritten");
  // The copy that held the expired records is deleted once no report can be reading it.
  await f.action("sweepScreens", { laterMs: 31 * MINUTE });
  assert.deepEqual([...new Set((await f.objects()).map(item => item.state_id))], [state.state_id]);
  const stored = (await f.bucket.list({ prefix: "activity/account-a/1/skill-screen/" })).objects.map(item => item.key).sort();
  assert.deepEqual(stored, (await f.objects()).map(item => item.object_key).sort());

  // A longer grant brings back records the copy no longer has, so the source is read until the copy is made again.
  await f.accounts.prepare("UPDATE device_consents SET consent_json=json_set(consent_json,'$.retention',json('{\"contentDays\":90,\"projectionDays\":90}'))").run();
  const { copy, full } = await both(f, begin, {});
  assert.deepEqual(answer(copy), answer(full));
});

test("an expired first snapshot is left out as a full read leaves it out", { timeout: 120000 }, async t => {
  const f = await fixture(t), now = Date.now(), total = 20;
  const begin = await publish(f, [document([clock, session("first", now - 29 * DAY, 1),
    event("first-load", "first", now - 29 * DAY, "load", 1, {}, { skill_uri: uri(0) })])]);
  const at = await upload(f, begin, { sequence: 1, cut: begin.cut }, history(5, total, { now }), Array.from({ length: total }, () => now));
  await runtime(f, { ...begin, cut: at.cut }, {});
  await f.fill();
  const whole = (await both(f, begin, {})).copy.value;
  assert.equal("expired" in whole.coverage, false);
  await f.db.prepare("UPDATE content_uploads SET state='purged' WHERE batch_id LIKE '%-page-0'").run();
  await same(f, begin, filters(now), "snapshot purged");
  await f.fill();
  assert.equal((await f.state()).dropped_through, 0);
  await same(f, begin, filters(now), "copy rewritten");
  const later = (await both(f, begin, {})).copy.value;
  assert.deepEqual([later.coverage.expired, later.coverage.complete], [true, false]);
});

test("what a report reads does not grow with the source", { timeout: 300000 }, async t => {
  const f = await fixture(t), now = Date.now();
  const begin = await publish(f, [document([clock, skill(0, 1)])]);
  const sessions = 10, raw = "x".repeat(2000);
  // The screen's own records come first; what follows is the long part of a real source.
  const batch = (index, revision) => index < sessions ? [session(`s${index}`, now - DAY, revision),
    event(`load-${index}`, `s${index}`, now - DAY, "load", revision, {}, { skill_uri: uri(0) })] :
    [event(`tool-${index}`, `s${index % sessions}`, now - DAY + index, "tool_call", revision, { toolName: raw }, { text: raw })];
  const reads = [];
  let at = { sequence: 1, cut: begin.cut };
  for (const [round, size] of [200, 600].entries()) {
    at = await upload(f, begin, at, Array.from({ length: size }, (_, n) => batch(at.sequence - 1 + n, at.cut + n + 1)),
      Array.from({ length: size }, () => now));
    await runtime(f, { ...begin, cut: at.cut }, {}, round + 1);
    await f.fill();
    const { copy, full } = await both(f, begin, {});
    assert.deepEqual(answer(copy), answer(full));
    assert.equal(copy.value.payload.loads, sessions);
    reads.push({ copy: copy.read, full: full.read });
  }
  const [small, large] = reads;
  t.diagnostic(JSON.stringify(reads));
  assert.ok(large.full.source > 3.5 * small.full.source);
  // Only the runtime context comes from the source, and the stored copy is as small as before.
  assert.deepEqual([small.copy.source, large.copy.source, small.copy.screen, large.copy.screen], [1, 1, 2, 2]);
  assert.ok(large.copy.screenBytes < 1.5 * small.copy.screenBytes, JSON.stringify(reads));
  assert.ok(large.copy.rows < small.copy.rows + 100, JSON.stringify(reads));
});

test("a copy that is missing, damaged or of another version is never shown as the answer", { timeout: 120000 }, async t => {
  const f = await fixture(t), now = Date.now(), total = 20;
  const begin = await publish(f, [document([clock])]);
  const at = await upload(f, begin, { sequence: 1, cut: begin.cut }, history(3, total, { now }), ages(total, now));
  await runtime(f, { ...begin, cut: at.cut }, {});
  const truth = answer(await ask(f, begin, {}, { tz: "Etc/GMT+1" }));
  assert.ok(truth.payload.sessions > 0);
  await f.fill();
  const damage = [
    async () => f.bucket.delete((await f.objects()).at(-1).object_key),
    async () => f.bucket.put((await f.objects()).at(-1).object_key, "{}"),
    // The object of another part under this key: the key is bound into the encryption.
    async () => {
      const [first, last] = [(await f.objects()).at(-2), (await f.objects()).at(-1)];
      await f.bucket.put(last.object_key, await (await f.bucket.get(first.object_key)).text());
    },
    async () => f.db.prepare("UPDATE skill_screen_states SET version='0'").run(),
    async () => f.db.prepare("UPDATE skill_screen_states SET parts=parts+1").run(),
  ];
  for (const [index, harm] of damage.entries()) {
    await harm();
    const report = await ask(f, begin, {}, { tz: `Etc/GMT+${index + 2}` });
    assert.deepEqual(answer(report), truth, `damage ${index}`);
    assert.equal(report.read.source, total + 2);
    const bad = (await f.state()).state_id;
    await f.fill();
    await f.action("sweepScreens", { laterMs: 31 * MINUTE });
    assert.notEqual((await f.state()).state_id, bad);
    await same(f, begin, [{}], `repaired ${index}`);
  }
});

test("a fill that fails leaves the report to the source and is tried again later", { timeout: 120000 }, async t => {
  const f = await fixture(t), now = Date.now(), total = 12;
  const begin = await publish(f, [document([clock])]);
  const at = await upload(f, begin, { sequence: 1, cut: begin.cut }, history(9, total, { now }), ages(total, now));
  await runtime(f, { ...begin, cut: at.cut }, {});
  const [{ object_key }] = await f.rows("SELECT object_key FROM content_uploads WHERE batch_id='scale-5'");
  const original = await (await f.bucket.get(object_key)).text();
  await f.bucket.delete(object_key);
  await f.fill();
  const failed = await f.state();
  assert.deepEqual([failed.state_id, failed.ready, failed.failures], [null, 0, 1]);
  await f.bucket.put(object_key, original);
  const { read, value } = await ask(f, begin, { automated: "include" });
  assert.deepEqual([read.screen, read.source], [0, total + 2]);
  assert.ok(value.payload.sessions > 0);
  await f.fill({ runs: 3 });
  assert.equal((await f.state()).ready, 1);
  await same(f, begin, filters(now), "after the repair");
});

test("the stored copy is encrypted, holds no texts and stays with its own account", { timeout: 120000 }, async t => {
  const f = await fixture(t), now = Date.now(), total = 30;
  const begin = await publish(f, [document([clock, skill(0, 1)])]);
  const at = await upload(f, begin, { sequence: 1, cut: begin.cut }, [...history(31, total - 1, { now }), [skill(0, begin.cut + total)]], ages(total, now));
  await runtime(f, { ...begin, cut: at.cut }, {});
  await f.fill();
  const objects = await f.objects();
  assert.ok(objects.length >= 2);
  for (const { object_key: key } of objects) {
    assert.match(key, /^activity\/account-a\/1\/skill-screen\//);
    const text = await (await f.bucket.get(key)).text(), envelope = JSON.parse(text);
    assert.deepEqual(Object.keys(envelope).sort(), ["algorithm", "ciphertext", "keyId", "nonce", "version"]);
    assert.equal(envelope.algorithm, "A256GCM");
  }
  // Nothing of the content is in the new tables either.
  const plain = JSON.stringify([await f.rows("SELECT * FROM skill_screen_states"), objects]);
  for (const word of ["private", "named-", "skill://", "sha256:", "r1\"", "codex"]) assert.equal(plain.includes(word), false, word);
  const inside = (await f.action("openScreens", {})).text;
  assert.ok(inside.includes("skill://private/") && inside.includes("named-0"));
  for (const word of ["private question", "private query", "private reason", "private args", "private tool", "private prompt", "private message",
    "private error", "private body", "private description", "/private/path"]) assert.equal(inside.includes(word), false, word);

  // Another account with the same device, source and session names.
  await f.accounts.batch([
    f.accounts.prepare("INSERT INTO users VALUES ('account-b','b@example.com','','',0,0)"),
    f.accounts.prepare("INSERT INTO accounts(account_id,user_sub) VALUES ('account-b','account-b')"),
    f.accounts.prepare("INSERT INTO devices(account_id,device_id,created_at,revoked_at) VALUES ('account-b','device-a',0,NULL)"),
    f.accounts.prepare("INSERT INTO device_consents SELECT 'account-b',device_id,generation,version,consent_json,0 FROM device_consents WHERE account_id='account-a'"),
  ]);
  await f.db.prepare("INSERT INTO tenant_fences VALUES ('account-b',1,'active')").run();
  const who = { kind: "device", accountId: "account-b", deviceId: "device-a", generation: 1, shardId: "activity-00",
    scopes: ["activity:ingest", "activity:read"], issuer: "https://skillar.sh", sessionId: null };
  const { issuer: _issuer, sessionId: _session, ...internal } = who;
  // Its helper calls carry the other principal; its consent is already there.
  const b = { ...f, consent: async () => undefined, api: (path, input) => f.api(path, input, who), send: (name, input) => f.send(name, input, internal),
    action: async (name, input) => { const reply = await f.send(name, input, internal); assert.equal(reply.status, 200, JSON.stringify(reply.body)); return reply.body; } };
  const other = await publish(b, [document([clock, session("s0", now - DAY, 1), event("only", "s0", now - DAY, "load", 1, {}, { skill_uri: uri(3) })])],
    { snapshotId: begin.snapshotId });
  await runtime(b, { ...other, cut: 1 }, {});
  await f.fill();
  const states = await f.rows("SELECT account_id,state_id FROM skill_screen_states ORDER BY account_id");
  assert.deepEqual(states.map(item => item.account_id), ["account-a", "account-b"]);
  const theirs = await ask(b, other, {});
  assert.ok(theirs.read.screen > 0);
  assert.deepEqual([theirs.value.payload.sessions, theirs.value.payload.loads, theirs.value.payload.skills.map(item => item.uri)], [1, 1, [uri(3)]]);
  await same(f, begin, [{}], "the first account");
  // A copy put under the other account's name does not open there.
  await f.db.prepare("UPDATE skill_screen_objects SET state_id='stolen',part=part+100 WHERE account_id='account-b'").run();
  await f.db.prepare(`INSERT INTO skill_screen_objects SELECT 'account-b',generation,device_id,source_domain,?,part,object_key||'#',key_version,created_at,NULL
    FROM skill_screen_objects WHERE account_id='account-a' AND state_id=?`).bind(states[1].state_id, states[0].state_id).run();
  for (const item of await f.rows("SELECT object_key FROM skill_screen_objects WHERE account_id='account-b' AND object_key LIKE '%#'")) {
    await f.bucket.put(item.object_key, await (await f.bucket.get(item.object_key.slice(0, -1))).text());
  }
  const again = await ask(b, other, {}, { tz: "Etc/GMT+3" });
  assert.deepEqual(answer(again), answer(theirs));
  assert.ok(again.read.source > 1);
});

for (const [name, withdraw] of [
  ["a disconnected device", f => f.accounts.prepare("UPDATE devices SET revoked_at=1").run()],
  ["a withdrawn grant", f => f.accounts.prepare("INSERT INTO device_consents VALUES ('account-a','device-a',1,2,'{\"mode\":\"local-only\"}',0)").run()],
]) {
  test(`${name} leaves no stored copy behind`, { timeout: 60000 }, async t => {
    const f = await fixture(t), now = Date.now(), total = 12;
    const begin = await publish(f, [document([clock])]);
    const at = await upload(f, begin, { sequence: 1, cut: begin.cut }, history(13, total, { now }), ages(total, now));
    await runtime(f, { ...begin, cut: at.cut }, {});
    await f.fill();
    assert.ok((await f.objects()).length > 0);
    await withdraw(f);
    await f.fill({ runs: 2 });
    const state = await f.state();
    assert.deepEqual([state.state_id, state.ready, state.parts], [null, 0, 0]);
    assert.deepEqual(await f.objects(), []);
    assert.deepEqual((await f.bucket.list({ prefix: "activity/account-a/1/skill-screen/" })).objects, []);
  });
}

test("a run that lost the source to another run, or to a purge, does not replace its copy", { timeout: 60000 }, async t => {
  const f = await fixture(t), now = Date.now(), total = 12;
  const begin = await publish(f, [document([clock])]);
  const documents = history(17, 2 * total, { now }), created = ages(2 * total, now);
  const at = await upload(f, begin, { sequence: 1, cut: begin.cut }, documents.slice(0, total), created.slice(0, total));
  await runtime(f, { ...begin, cut: at.cut }, {});
  await f.fill();
  const first = await f.state();
  const end = await upload(f, begin, at, documents.slice(total), created.slice(total));
  await runtime(f, { ...begin, cut: end.cut }, {}, 2);
  // A record of the copy is purged while the fill adds later batches: what it writes would still hold that record.
  await f.action("duringFill", { sql: "UPDATE content_uploads SET state='purged' WHERE batch_id='scale-2'" });
  await f.fill({ tail: 5 });
  assert.deepEqual([(await f.state()).state_id, (await f.state()).due], [first.state_id, 1]);
  await same(f, begin, [{}], "between the purge and the next run");
  await f.fill({ tail: 5 });
  assert.equal((await f.state()).dropped_through, 2);
  await same(f, begin, filters(now), "after the purge");
  const current = (await f.state()).state_id;
  await f.db.prepare("UPDATE skill_screen_states SET due=1,version='0'").run();
  await f.action("duringFill", { sql: "UPDATE skill_screen_states SET state_id='other-run'" });
  await f.fill();
  assert.equal((await f.state()).state_id, "other-run");
  assert.ok((await f.objects()).every(item => item.retired_at !== null));
  assert.notEqual(current, "other-run");
});
