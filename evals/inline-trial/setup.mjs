#!/usr/bin/env node
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createPrivateSkillPackage } from "../../shared/dist/private-skill-package.js";
import { tasks } from "./tasks.mjs";

const origin = "https://dev.skillar.sh";

/** The same ID on every run, so repeating the setup never makes a second copy. */
export function trialSkillId(name) {
  const h = createHash("sha256").update(`iyen-358:${name}`).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/** Uses the site's own API as the signed-in dev test account. */
export function trialSetup({ cookie, connectionId, send = fetch, log = console.log }) {
  const call = async (method, path, body, allowed = []) => {
    const response = await send(`${origin}${path}`, { method, redirect: "error",
      headers: { cookie, origin, accept: "application/json", ...(body ? { "content-type": "application/json" } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}) });
    if (response.status === 429) {
      // Skill writes are limited per clock minute.
      log("waiting for the next minute (write limit)");
      await new Promise(done => setTimeout(done, 60_500 - Date.now() % 60_000));
      return call(method, path, body, allowed);
    }
    const value = await response.json().catch(() => null);
    if (!response.ok && !allowed.includes(response.status)) throw new Error(`${method} ${path}: ${response.status} ${value?.error ?? ""}`);
    return response.ok ? value : undefined;
  };
  const shelf = "/api/mcp/skill-shelf";
  const unassign = skillId => call("DELETE", `${shelf}/assignments`, { skillId, connectionId }, [404]);
  return {
    async apply() {
      const { connections } = await call("GET", "/api/mcp/connections");
      if (!connections.some(connection => connection.connectionId === connectionId)) throw new Error("This account has no such connection.");
      for (const { skill, access } of tasks) {
        const skillId = trialSkillId(skill);
        const pack = await createPrivateSkillPackage([{ path: "SKILL.md", mediaType: "text/markdown",
          bytes: await readFile(new URL(`./skills/${skill}/SKILL.md`, import.meta.url)) }]);
        const known = await call("GET", `/api/skills/${skillId}`, undefined, [404]);
        if (known?.skill.head.digest !== pack.manifestDigest) {
          await call("POST", `/api/skills/${skillId}/versions`, { acknowledgePrivateUpload: true, base: known?.skill.head ?? null, package: pack });
        }
        await call("PUT", shelf, { skillId });
        if (access === "never") await unassign(skillId);
        else await call("PUT", `${shelf}/assignments`, { skillId, connectionId, digest: pack.manifestDigest });
        if (access === "removed") await unassign(skillId);
        log(`${skill}: ${access === undefined ? "assigned" : access === "never" ? "published, never assigned" : "assigned, then removed"}`);
      }
    },
    async remove() {
      for (const { skill } of tasks) {
        const skillId = trialSkillId(skill);
        const known = await call("GET", `/api/skills/${skillId}`, undefined, [404]);
        if (known) await call("DELETE", `/api/skills/${skillId}`, { base: known.skill.head });
        log(`${skill}: ${known ? "deleted" : "not there"}`);
      }
    },
  };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const action = process.argv[2], file = process.env.SKILLAR_DEV_COOKIE_FILE, connectionId = process.env.SKILLAR_DEV_CONNECTION;
  if (!["apply", "remove"].includes(action) || !file || !connectionId) {
    console.error("Usage: SKILLAR_DEV_COOKIE_FILE=... SKILLAR_DEV_CONNECTION=... setup.mjs apply|remove");
    process.exitCode = 1;
  } else {
    await trialSetup({ cookie: (await readFile(file, "utf8")).trim(), connectionId })[action]()
      .catch(error => { console.error(error.message); process.exitCode = 1; });
  }
}
