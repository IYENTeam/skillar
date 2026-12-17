// SPDX-License-Identifier: AGPL-3.0-only
import assert from "node:assert/strict";
import { test } from "node:test";
import { build } from "esbuild";
import { Miniflare } from "miniflare";

const configs = { ACCOUNT_HUB: "AccountHub", PRIVATE_SKILL_CATALOG: "PrivateSkillCatalog" };
const a = "iyen78-fixture-a", b = "iyen78-fixture-b";
const catalog = configs.PRIVATE_SKILL_CATALOG, hub = configs.ACCOUNT_HUB;

async function runtime(t, enabled = true) {
  const { outputFiles: [script] } = await build({
    absWorkingDir: new URL("../", import.meta.url).pathname, entryPoints: ["src/do-rehearsal/index.ts"],
    bundle: true, format: "esm", external: ["cloudflare:workers"], write: false,
  });
  const name = "do-rehearsal-fixture";
  const mf = new Miniflare({ telemetry: { enabled: false }, workers: [{ config: {
    type: "worker", name, compatibilityDate: "2026-09-03",
    manifest: { mainModule: "index.js", modules: { "index.js": { type: "esm", contents: script.text } } },
    env: {
      ...(enabled ? { REHEARSAL: { type: "text", value: "iyen78-isolated-fixtures-v1" } } : {}),
      ...Object.fromEntries(Object.entries(configs).map(([key, exportName]) =>
        [key, { type: "durable-object", worker: name, exportName }])),
    },
    exports: Object.fromEntries(Object.values(configs).map(kind => [kind, { type: "durable-object", storage: "sqlite" }])),
  } }] });
  t.after(() => mf.dispose());
  return mf;
}

const request = (mf, kind, account, op, body, origin = "https://do-rehearsal.internal") =>
  mf.dispatchFetch(`${origin}/${account}/${kind}/${op}`, { method: "POST", body: JSON.stringify(body) });
async function command(mf, kind, account, op, body) {
  const res = await request(mf, kind, account, op, body);
  assert.equal(res.status, 200, await res.clone().text());
  return res.json();
}

test("both fixture accounts in both SQLite DO classes round-trip; exactly one later write disappears", async t => {
  const mf = await runtime(t);
  const before = [];
  for (const kind of [hub, catalog]) for (const account of [a, b]) {
    await command(mf, kind, account, "seed");
    before.push(await command(mf, kind, account, "dump"));
  }
  const backup = before.find(row => row.kind === catalog && row.account === a);
  assert.equal(backup.sql.private_search_entries.length, 1);
  assert.equal(backup.sql.skills_fts.length, 1);
  await command(mf, catalog, a, "marker");
  assert.deepEqual((await command(mf, catalog, a, "dump")).kv.find(([key]) => key === "rehearsal-after-dump"),
    ["rehearsal-after-dump", true]);
  for (const row of before) await command(mf, row.kind, row.account, "restore", row);
  for (const row of before) assert.deepEqual(await command(mf, row.kind, row.account, "dump"), row);
});

test("wrong target and malformed SQL restore cannot partially overwrite existing storage", async t => {
  const mf = await runtime(t);
  await command(mf, catalog, a, "seed");
  const backup = await command(mf, catalog, a, "dump");
  for (const invalid of [{ ...backup, account: b }, { ...backup, sql: { ...backup.sql, skills_fts: [["bad"]] } }]) {
    assert.equal((await request(mf, catalog, a, "restore", invalid)).status, 409);
    assert.deepEqual(await command(mf, catalog, a, "dump"), backup);
  }
});

test("rehearsal flag, fixture account and internal route are required", async t => {
  const disabled = await runtime(t, false), enabled = await runtime(t);
  assert.equal((await request(disabled, hub, a, "dump")).status, 404);
  assert.equal((await request(enabled, catalog, "real-user", "dump")).status, 404);
  assert.equal((await request(enabled, hub, a, "dump", undefined, "https://dev.skillar.sh")).status, 404);
});
