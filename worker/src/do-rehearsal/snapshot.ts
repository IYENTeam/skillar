// SPDX-License-Identifier: AGPL-3.0-only
import { z } from "zod";
import { FTS_SCHEMA } from "../../../shared/private-search.ts";

const tables = {
  private_search_entries: `CREATE TABLE IF NOT EXISTS private_search_entries (
    uri TEXT PRIMARY KEY, name TEXT NOT NULL, description TEXT NOT NULL, when_to_use TEXT,
    examples TEXT NOT NULL, aliases_ko TEXT NOT NULL, invocation TEXT NOT NULL,
    body_head TEXT NOT NULL, digest TEXT NOT NULL)`,
  private_search_meta: "CREATE TABLE IF NOT EXISTS private_search_meta (key TEXT PRIMARY KEY, value REAL NOT NULL)",
  private_skill_limits: `CREATE TABLE IF NOT EXISTS private_skill_limits (
    category TEXT NOT NULL, credential TEXT NOT NULL, minute INTEGER NOT NULL, count INTEGER NOT NULL,
    PRIMARY KEY(category,credential,minute))`,
  skills_fts: FTS_SCHEMA,
} as const;
const tableNames = Object.keys(tables) as (keyof typeof tables)[];
const tableName = z.enum(tableNames);
const rows = z.array(z.array(z.union([z.string(), z.number(), z.null()])));
const snapshotSchema = z.strictObject({
  version: z.literal(1), kind: z.enum(["AccountHub", "PrivateSkillCatalog"]),
  account: z.enum(["iyen78-fixture-a", "iyen78-fixture-b"]),
  kv: z.array(z.tuple([z.string(), z.json()])), sql: z.partialRecord(tableName, rows),
});
export type Account = z.infer<typeof snapshotSchema>["account"];
export type Kind = z.infer<typeof snapshotSchema>["kind"];
export type Snapshot = z.infer<typeof snapshotSchema>;

function checkTables(sql: SqlStorage, kind: Kind) {
  for (const { name, type } of sql.exec<{name: string; type: string}>("PRAGMA table_list")) {
    if (type === "shadow" && /^skills_fts_(data|idx|content|docsize|config)$/.test(name)) continue;
    if (name === "sqlite_schema" || name === "sqlite_temp_schema" || name === "_cf_KV") continue;
    if (kind !== "PrivateSkillCatalog" || !tableName.safeParse(name).success ||
        type !== (name === "skills_fts" ? "virtual" : "table")) throw new Error(`unsupported SQL schema: ${name}/${type}`);
  }
}

// Logical format for small synthetic fixtures only. Unknown schemas and non-JSON KV fail closed.
export function dump(storage: DurableObjectStorage, kind: Kind, account: Account): Snapshot {
  return storage.transactionSync(() => {
    checkTables(storage.sql, kind);
    const present = new Set(storage.sql.exec<{name: string}>("SELECT name FROM sqlite_schema").toArray().map(r => r.name));
    const sql: Snapshot["sql"] = {};
    for (const name of tableNames) {
      if (present.has(name)) sql[name] = rows.parse([...storage.sql.exec(`SELECT * FROM ${name} ORDER BY rowid`).raw()]);
    }
    const kv = [...storage.kv.list()].map(([key, value]) => {
      // Reject structured-clone values JSON cannot represent losslessly (e.g. Date, Map, undefined).
      const roundTrip = z.json().parse(value);
      return [key, roundTrip];
    });
    return snapshotSchema.parse({ version: 1, kind, account, kv, sql });
  });
}

export function restore(storage: DurableObjectStorage, kind: Kind, account: Account, input: unknown) {
  const backup = snapshotSchema.parse(input);
  if (backup.kind !== kind || backup.account !== account ||
      (kind === "AccountHub" && Object.keys(backup.sql).length) ||
      new Set(backup.kv.map(([key]) => key)).size !== backup.kv.length) throw new Error("wrong snapshot target");
  storage.transactionSync(() => {
    checkTables(storage.sql, kind);
    if (kind === "PrivateSkillCatalog") {
      for (const name of tableNames) {
        storage.sql.exec(`DROP TABLE IF EXISTS ${name}`);
        const entries = backup.sql[name];
        if (!entries) continue;
        storage.sql.exec(tables[name]);
        for (const row of entries) {
          storage.sql.exec(`INSERT INTO ${name} VALUES (${row.map(() => "?").join(",")})`, ...row);
        }
      }
    }
    for (const [key] of storage.kv.list()) storage.kv.delete(key);
    for (const [key, value] of backup.kv) storage.kv.put(key, value);
  });
}
