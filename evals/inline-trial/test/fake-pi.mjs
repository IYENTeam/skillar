#!/usr/bin/env node
// Stands in for pi: searches, sometimes reads, and writes the reference answer for what it was given.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { tasks } from "../tasks.mjs";
import { solutions } from "./solutions.mjs";

if (process.argv.includes("--version")) { console.log("0.0.0-fake"); process.exit(0); }
if (process.env.FAKE_PI_CRASH) process.exit(1);
if (Object.keys(process.env).some(name => name.startsWith("SKILLAR_"))) throw new Error("the agent can see a secret");
const prompt = process.argv.at(-1), index = tasks.findIndex(task => task.prompt === prompt), task = tasks[index];
const { url } = JSON.parse(readFileSync(".pi/mcp.json", "utf8")).mcpServers.skillar;
let id = 0;
const rpc = async (method, params) => {
  const reply = await fetch(url, { method: "POST", headers: { "content-type": "application/json",
    accept: "application/json, text/event-stream", "mcp-protocol-version": "2025-06-18" },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) });
  const text = await reply.text();
  return JSON.parse(text.split("\n").filter(line => line.startsWith("data:")).at(-1)?.slice(5) ?? text).result;
};
await rpc("tools/list", {});
const found = (await rpc("tools/call", { name: "search_skills", arguments: { current_task: prompt, next_action: "파일을 쓴다" } })).structuredContent;
let body = found.required_bodies?.map(({ text }) => text).join("\n") ?? "";
const uri = found.discovery?.read_plan[0]?.required[0]?.uri;
// Every third task is read separately, whatever the reply carried.
if (uri && index % 3 === 0) body += (await rpc("tools/call", { name: "load_skill", arguments: { uri } })).content[0].text;
const follows = body.includes(task.marker) && (task.group === "A" || (process.env.FAKE_PI_MISLED ?? "").split(",").includes(task.id));
for (const [path, text] of Object.entries(solutions[task.id][follows ? "body" : "plain"])) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}
console.log("done");
