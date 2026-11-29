import { describe, expect, test } from "bun:test";
import { agentsFromDoctor, daemonChecks, filterSessions, filterSkills, parseDeepLink, type Session, type Skill } from "../src/lib/model.ts";

describe("parseDeepLink", () => {
  test("install link with commit ref", () => {
    expect(parseDeepLink("skillar://install/gh/changeroa/skills/deep-research?ref=3a84c4c")).toEqual({
      kind: "install", owner: "changeroa", repo: "skills", skill: "deep-research", ref: "3a84c4c",
    });
  });
  test("install link without ref", () => {
    expect(parseDeepLink("skillar://install/gh/a/b/c")).toEqual({ kind: "install", owner: "a", repo: "b", skill: "c", ref: null });
  });
  test("open skill, private storage URI, connected", () => {
    expect(parseDeepLink("skillar://open/skill/sk_123")).toEqual({ kind: "open-skill", id: "sk_123" });
    expect(parseDeepLink("skillar://private/sk_1/abcdef0123/SKILL.md")).toEqual({ kind: "private", id: "sk_1", digest: "abcdef0123", path: "SKILL.md" });
    expect(parseDeepLink("skillar://connected")).toEqual({ kind: "connected" });
  });
  test.each([
    ["https://install/gh/a/b/c"],
    ["skillar://install/gh/a/b"],
    ["skillar://install/gh/a/b/c/d"],
    ["skillar://install/npm/a/b/c"],
    ["skillar://install/gh/a/b/c?ref=main"],
    ["skillar://install/gh/a/b/c?ref=3a84c4c&token=x"],
    ["skillar://install/gh/a/%2E%2E/c"],
    ["skillar://install/gh/a/b%2Fx/c"],
    ["skillar://open/skill/x?token=secret"],
    ["skillar://open/flow/x"],
    ["skillar://private/sk_1/abcdef0123"],
    ["skillar://private/sk_1/abc/SKILL.md"],
    ["skillar://connected/extra"],
    ["skillar://install/gh/a/%E0%A4%A/c"],
    ["not a url"],
  ])("rejects %s", (raw) => {
    expect(parseDeepLink(raw)).toBeNull();
  });
});

describe("agentsFromDoctor", () => {
  test("one row per runtime, failing checks become problems", () => {
    const rows = agentsFromDoctor({
      ok: false, version: "0.4.0",
      checks: [
        { name: "daemon", status: "ok" },
        { name: "codex: codex MCP entry present", status: "ok" },
        { name: "claude-code: claude-code hooks present", status: "fail" },
        { name: "claude-code: claude-code settings.json parses", status: "ok" },
      ],
    });
    expect(rows.map((r) => r.runtime)).toEqual(["claude-code", "codex", "gemini", "cursor", "omo", "gajae", "openclaw"]);
    expect(rows[0]).toEqual({ runtime: "claude-code", status: "needs_attention", problems: ["hooks present"] });
    expect(rows[1]!.status).toBe("connected");
    expect(rows[2]!.status).toBe("not_detected");
  });
  test("daemonChecks drops agent checks", () => {
    const checks = daemonChecks({ ok: true, version: "x", checks: [{ name: "daemon", status: "ok" }, { name: "omo: x", status: "ok" }] });
    expect(checks.map((c) => c.name)).toEqual(["daemon"]);
  });
});

describe("filters", () => {
  const skill = (name: string, description = "", tags: string[] = []): Skill => ({ uri: `skill://local/x/${name}/SKILL.md`, rootId: "x", dir: name, name, description, tags });
  test("filterSkills matches name, description, tag and sorts", () => {
    const list = [skill("zeta", "browser"), skill("alpha"), skill("mid", "", ["Browser"])];
    expect(filterSkills(list, "").map((s) => s.name)).toEqual(["alpha", "mid", "zeta"]);
    expect(filterSkills(list, " BROWSER ").map((s) => s.name)).toEqual(["mid", "zeta"]);
  });
  const session = (id: string, runtime: string, startedAt: number, skills: string[] = []): Session =>
    ({ id, runtime, startedAt, skills, exposed: [], state: "used" });
  test("filterSessions by runtime, skill and window, newest first", () => {
    const list = [session("a", "omo", 100), session("b", "codex", 300, ["u"]), session("c", "omo", 200, ["u"])];
    expect(filterSessions(list, {}).map((s) => s.id)).toEqual(["b", "c", "a"]);
    expect(filterSessions(list, { runtime: "omo" }).map((s) => s.id)).toEqual(["c", "a"]);
    expect(filterSessions(list, { skill: "u" }).map((s) => s.id)).toEqual(["b", "c"]);
    expect(filterSessions(list, { sinceMs: 150, now: 400 }).map((s) => s.id)).toEqual(["b"]);
  });
});
