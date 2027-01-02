#!/usr/bin/env node
// Criterion 1: one search per task before the first run. Commit the file it writes with the tasks.
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { searchFor } from "./run.mjs";
import { tasks } from "./tasks.mjs";

export async function candidates({ upstream, token, wait = 0 }) {
  const rows = [];
  for (const task of tasks) {
    const result = await searchFor(task, { upstream, token });
    if (result?.isError) throw new Error(`${task.id}: search failed: ${result.content?.[0]?.text}`);
    const names = (result?.structuredContent?.candidates ?? []).map(candidate => candidate.name);
    rows.push({ id: task.id, group: task.group, skill: task.skill, count: names.length, names, has_skill: names.includes(task.skill) });
    await new Promise(done => setTimeout(done, wait));
  }
  return rows;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const file = process.env.SKILLAR_DEV_TOKEN_FILE;
  const token = (process.env.SKILLAR_DEV_TOKEN ?? (file ? await readFile(file, "utf8") : "")).trim();
  if (!token) { console.error("Set SKILLAR_DEV_TOKEN or SKILLAR_DEV_TOKEN_FILE."); process.exitCode = 1; }
  else {
    const rows = await candidates({ upstream: "https://dev.skillar.sh/mcp", token, wait: 2000 });
    await writeFile(new URL("./candidates.json", import.meta.url), `${JSON.stringify(rows, null, 2)}\n`);
    for (const row of rows) console.log(`${row.id} ${row.count} ${row.has_skill ? "" : "(no fitting) "}${row.names.join(", ")}`);
  }
}
