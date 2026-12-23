import { randomUUID } from "node:crypto";
import type { Db } from "../store/db.js";

/** Stable for a device and journal lineage, without exposing local session IDs. */
export function activitySessionRef(db: Db, deviceId: string, sourceDomain: string, sessionId: string): string {
  const key = `cloud.activitySessionRef:${JSON.stringify([deviceId, sourceDomain, sessionId])}`;
  db.prepare("INSERT OR IGNORE INTO meta(key,value) VALUES (?,?)").run(key, randomUUID());
  const row = db.prepare<{ value: string }, [string]>("SELECT value FROM meta WHERE key=?").get(key);
  if (row === null) throw new Error("activity session reference was not persisted");
  return row.value;
}
