import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { distImport, makeTempDir, removeDir } from "./_helpers.mjs";

const { openDb } = await distImport("store/db.js");
const { createStore } = await distImport("store/index.js");
const { readDirectActivity } = await distImport("sync/direct-activity.js");
const { journalHead } = await distImport("sync/journal.js");

for (const ts of [1, 900_000]) test(`only grant-bound direct observations are selected (clock=${ts})`, () => {
  const db = openDb(":memory:");
  const store = createStore(db);
  try {
    const sessionId = store.upsertSession({ runtime: "codex", runtimeSessionId: "session" }, 1);
    db.prepare("UPDATE sessions SET first_prompt='not for upload' WHERE id=?").run(sessionId);
    const attribution = { sessionId, method: "runtime_id" };
    const event = (id, kind = "search") => ({ id, ts, kind, source: "mcp", ref: { runtime: "codex" }, data: {} });
    store.append(event("before"), attribution, store.directActivityGrant());
    db.exec("INSERT INTO meta(key,value) VALUES ('cloud.directGrant','grant-1')");
    store.append(event("history"), attribution);
    const staleGrant = store.directActivityGrant();
    db.exec("UPDATE meta SET value='grant-2' WHERE key='cloud.directGrant'");
    store.append(event("in-flight"), attribution, staleGrant);
    store.append(event("search"), attribution, store.directActivityGrant());
    store.append(event("read", "load"), attribution, store.directActivityGrant());
    const rows = readDirectActivity(db, "grant-2", 0, journalHead(db).cut);
    assert.deepEqual(rows.filter(row => row.table === "events").map(row => row.values.id), ["search", "read"]);
    assert.ok(rows.every(row => row.table === "events"));
    assert.ok(!JSON.stringify(rows).includes("not for upload"));
  } finally {
    store.close();
  }
});

test("portable export and import never carry direct-activity provenance", () => {
  const dir = makeTempDir(), db = openDb(":memory:"), destination = openDb(":memory:");
  const store = createStore(db), restored = createStore(destination);
  try {
    const sessionId = store.upsertSession({ runtime: "codex" }, 1);
    db.exec("INSERT INTO meta(key,value) VALUES ('cloud.directGrant','grant-1')");
    store.append({ id: "search", ts: 2, kind: "search", source: "mcp", ref: { runtime: "codex" }, data: {} },
      { sessionId, method: "runtime_id" }, store.directActivityGrant());
    store.exportTo(dir, { withHistory: true });
    const artifact = openDb(join(dir, "history.db"));
    try {
      assert.equal(artifact.prepare("SELECT count(*) AS n FROM direct_activity").get().n, 0);
    } finally {
      artifact.close();
    }
    restored.importFrom(dir, { merge: true });
    assert.equal(destination.prepare("SELECT count(*) AS n FROM events").get().n, 1);
    assert.deepEqual(readDirectActivity(destination, "grant-1", 0, journalHead(destination).cut), []);
  } finally {
    store.close();
    restored.close();
    removeDir(dir);
  }
});

test("direct deletion is journaled only for observations made under the selected grant", () => {
  const db = openDb(":memory:");
  const store = createStore(db);
  try {
    const sessionId = store.upsertSession({ runtime: "codex" }, 1);
    db.exec("INSERT INTO meta(key,value) VALUES ('cloud.directGrant','grant-1')");
    const append = (id, grant) => store.append({ id, ts: 2, kind: "search", source: "mcp", ref: { runtime: "codex" }, data: {} },
      { sessionId, method: "runtime_id" }, grant);
    append("direct", store.directActivityGrant());
    append("local-only");
    const before = journalHead(db).cut;
    db.exec("DELETE FROM events");
    const after = journalHead(db).cut;
    const [deleted, ...rest] = readDirectActivity(db, "grant-1", before, after);
    assert.equal(rest.length, 0);
    assert.equal(deleted.operation, "delete");
    assert.equal(deleted.key, '["direct"]');
    assert.equal(deleted.values, null);
    assert.equal(deleted.beforeValues.kind, "search");
    assert.deepEqual(readDirectActivity(db, "other-grant", before, after), []);
    assert.deepEqual(readDirectActivity(db, "grant-1", after, after), []);
  } finally {
    store.close();
  }
});
