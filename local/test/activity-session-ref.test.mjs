import assert from "node:assert/strict";
import { test } from "bun:test";
import { Database } from "bun:sqlite";
import { activitySessionRef } from "../src/sync/activity-session-ref.ts";

test("session aliases are stable within a device and source and isolated across both", () => {
  const db = new Database(":memory:");
  try {
    db.exec("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    const resolve = (device, source, session = "local-session") => activitySessionRef(db, device, source, session);
    const alias = resolve("device-a", "source-a");
    assert.match(alias, /^[\da-f-]{36}$/);
    assert.equal(resolve("device-a", "source-a"), alias);
    assert.notEqual(resolve("device-b", "source-a"), alias);
    assert.notEqual(resolve("device-a", "source-b"), alias);
    assert.notEqual(resolve("device-a", "source-a", "another-session"), alias);
  } finally {
    db.close();
  }
});
