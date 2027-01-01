import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";

const sql = name => readFile(new URL(`../activity-migrations/${name}`, import.meta.url), "utf8");

test("0014 migrates pre-existing facts rows (client-sent mutations) and keeps the new indexes usable", async () => {
  const db = new DatabaseSync(":memory:");
  db.exec(await sql("0001_activity_ledger.sql"));
  const id = ["a", 1, "d", "x"];
  db.prepare(`INSERT INTO session_facts VALUES (?,?,?,?,?,?,?,?,?,?)`)
    .run(...id, "s1", 1, JSON.stringify({ runtime: "codex", startedMs: 5, endedMs: null, automated: true }), "codex", 5, null);
  db.prepare(`INSERT INTO session_facts VALUES (?,?,?,?,?,?,?,?,?,?)`)
    .run(...id, "s2", 1, JSON.stringify({ runtime: "codex", startedMs: 6, endedMs: null, automated: null }), "codex", 6, null);
  db.prepare(`INSERT INTO event_facts VALUES (?,?,?,?,?,?,?,?,?,?,?)`)
    .run(...id, "e1", 1, JSON.stringify({ sessionId: "s1", kind: "load" }), 7, null, null, "{}");
  db.exec(await sql("0014_session_index.sql", "0015_session_index_batches.sql", "0019_skill_read_events.sql"));
  assert.deepEqual(db.prepare("SELECT entity_key,automated FROM session_facts ORDER BY entity_key").all()
    .map(r => [r.entity_key, r.automated]), [["s1", 1], ["s2", null]]);
  assert.deepEqual(db.prepare("SELECT session_id,kind FROM event_facts").all()
    .map(r => [r.session_id, r.kind]), [["s1", "load"]]);
  const plan = q => db.prepare(`EXPLAIN QUERY PLAN ${q}`).all().map(r => r.detail).join("|");
  assert.match(plan(`SELECT entity_key FROM session_facts WHERE account_id='a' AND generation=1 AND device_id='d'
    AND source_domain='x' AND started_ms>=0 ORDER BY started_ms DESC LIMIT 50`), /session_facts_started/);
  assert.match(plan(`SELECT kind FROM event_facts WHERE account_id='a' AND generation=1 AND device_id='d'
    AND source_domain='x' AND session_id='s1'`), /event_facts_session/);
});

test("0019 rollup follows duplicate, replaced and deleted read events", async () => {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE content_uploads (account_id TEXT, generation INTEGER, device_id TEXT, source_domain TEXT)");
  db.exec(await sql("0019_skill_read_events.sql"));
  const day = Date.parse("2027-01-01T00:00:00+09:00");
  const put = (id, revision, at, bucket) => db.prepare(`INSERT INTO skill_read_events
    (account_id,generation,device_id,source_domain,event_id,session_id,skill_id,revision,timestamp_ms,bucket)
    VALUES ('a',1,'d','x',?,'s','k',?,?,?)
    ON CONFLICT(account_id,generation,device_id,source_domain,event_id)
    DO UPDATE SET revision=excluded.revision,timestamp_ms=excluded.timestamp_ms,bucket=excluded.bucket
    WHERE excluded.revision>skill_read_events.revision`).run(id, revision, at, bucket);
  const rollup = () => db.prepare("SELECT day,bucket,reads,first_read_ms AS first FROM skill_read_rollup ORDER BY day,bucket").all()
    .map(r => [r.day, r.bucket, r.reads, r.first]);
  put("e1", 2, day - 1, 3); put("e2", 2, day, 3); put("e3", 3, day + 5, 3); put("e2", 2, day, 3);
  assert.deepEqual(rollup(), [["2026-12-31", 3, 1, day - 1], ["2027-01-01", 3, 2, day]]);
  put("e2", 4, day + 9, 4);
  assert.deepEqual(rollup(), [["2026-12-31", 3, 1, day - 1], ["2027-01-01", 3, 1, day + 5], ["2027-01-01", 4, 1, day + 9]]);
  db.exec("DELETE FROM skill_read_events WHERE event_id IN ('e1','e3')");
  assert.deepEqual(rollup(), [["2027-01-01", 4, 1, day + 9]]);
});
