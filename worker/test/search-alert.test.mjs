// SPDX-License-Identifier: AGPL-3.0-only
import assert from "node:assert/strict";
import test from "node:test";
import { fixtureSearchEnv } from "../../scripts/test-search-provider.mjs";
import { createPrivateSkillPackage } from "../../shared/dist/private-skill-package.js";
import { countSearchFailure } from "../src/private-skills/search-alert.ts";
import { browser } from "./helpers/private-mcp-auth.mjs";
import { createPrivateMcpNativeFixture } from "./helpers/private-mcp-native.mjs";

const alert = { url: "https://mailbox.example.com", token: "fixture-alert-token" };
const minute = 60_000, start = 1_790_000_000_000;

function clock(t, respond = () => Response.json({ id: "m" })) {
  const sent = [], values = new Map();
  let now = start;
  t.mock.method(Date, "now", () => now);
  t.mock.method(console, "warn", () => {});
  t.mock.method(globalThis, "fetch", async (url, init) => {
    sent.push({ url: String(url), headers: init.headers, ...JSON.parse(init.body) });
    return respond();
  });
  const storage = { kv: { get: key => structuredClone(values.get(key)), put: (key, value) => values.set(key, structuredClone(value)) } };
  const env = { SEARCH_ALERT_MAILBOX_URL: alert.url, SEARCH_ALERT_MAILBOX_TOKEN: alert.token };
  return { sent, fail: (atMs, stage = "timeout") => { now = start + atMs; return countSearchFailure(storage, env, stage); } };
}

test("the fifth failure in any 10 minutes sends one alert with only counts, stages and times", async t => {
  const { sent, fail } = clock(t);
  // The first failure is outside the window that holds the fifth one.
  for (const at of [0, 6, 7, 8, 10]) await fail(at * minute);
  assert.equal(sent.length, 0);
  await fail(11 * minute, "content_cut");
  assert.deepEqual(sent, [{
    url: "https://mailbox.example.com/api/send", to: "lead", client_msg_id: `skillar-search-${start + 6 * minute}`,
    headers: { "content-type": "application/json", authorization: "Bearer fixture-alert-token" },
    text: "[skillar] 최근 10분 동안 검색 실패 5건\n실패 단계: timeout 4, content_cut 1\n" +
      "시각(UTC): 2026-09-21T14:19:20Z ~ 2026-09-21T14:24:20Z",
  }]);
});

test("after an alert it counts again only after 10 minutes without a failure", async t => {
  const { sent, fail } = clock(t);
  let at = 0;
  for (let i = 0; i < 5; i++) await fail(at += 1);
  for (let i = 0; i < 20; i++) await fail(at += 9 * minute);
  assert.equal(sent.length, 1);
  at += 10 * minute;
  for (let i = 0; i < 4; i++) await fail(at += 1);
  assert.equal(sent.length, 1);
  await fail(at += 1);
  assert.equal(sent.length, 2);
  assert.notEqual(sent[0].client_msg_id, sent[1].client_msg_id);
});

test("an undelivered alert is tried again with the same ID, at most once per 10 minutes", async t => {
  let status = 500;
  const { sent, fail } = clock(t, () => new Response(null, { status }));
  for (let i = 1; i <= 5; i++) await fail(i);
  for (let i = 1; i <= 9; i++) await fail(i * minute);
  assert.equal(sent.length, 1);
  status = 200;
  await fail(11 * minute);
  assert.equal(sent.length, 2);
  assert.deepEqual(sent[1], sent[0]);
  await fail(20 * minute);
  await fail(29 * minute);
  assert.equal(sent.length, 2);
});

async function workers(t, { mailbox, ...options }) {
  const logs = [], sent = [];
  let mode = "Fail";
  const f = await createPrivateMcpNativeFixture(t, { ...options, handleStructuredLogs: log => logs.push(log.message),
    outboundService: async request => {
      if (new URL(request.url).hostname === "mailbox.example.com") {
        sent.push({ url: request.url, authorization: request.headers.get("authorization"), ...await request.json() });
        return mailbox();
      }
      if (mode === "Fail") return new Response("private-response", { status: 502 });
      const { candidates } = JSON.parse((await request.json()).messages[1].content);
      const content = mode === "Prose" ? "private-response" :
        `Here:\n\`\`\`json\n${JSON.stringify([{ id: candidates[0].id, reason: "Fits." }])}\n\`\`\``;
      return Response.json({ choices: [{ message: { content } }] });
    } });
  const packet = await createPrivateSkillPackage([{ path: "SKILL.md", mediaType: "text/markdown",
    bytes: new TextEncoder().encode("---\nname: private-skill\ndescription: Private description\n---\nBody.\n") }]);
  const search = {};
  for (const [name, id] of [["a", "1381f285-e3d8-49c2-9c51-228f1d852998"], ["b", "268b4d0b-ffe7-4ba4-b36b-4cef802b2f77"]]) {
    const who = browser(name);
    assert.equal((await f.publish(packet, null, who, id)).status, 200);
    assert.equal((await f.api("/search-provider", "POST", fixtureSearchEnv, who)).status, 200);
    const issued = await f.manage("POST", { name: `Agent ${name}`, expiresInDays: 1, recordActivity: false }, who);
    assert.equal(issued.status, 201);
    await f.assign(issued.body.connection.connectionId, packet.manifestDigest, id, who);
    search[name] = async (next, args = { current_task: "PR 코드 리뷰", next_action: "private-action" }) => {
      mode = next;
      const startedAt = Date.now();
      const { body } = await f.mcp(issued.body.token, "tools/call", { name: "search_skills", arguments: args });
      return { ms: Date.now() - startedAt, error: body.result?.isError ? body.result.content[0].text : body.error?.message,
        found: body.result?.structuredContent?.candidates?.length };
    };
  }
  return { search, logs, sent };
}
const settle = async (check, ms = 5_000) => {
  for (const end = Date.now() + ms; !check() && Date.now() < end;) await new Promise(resolve => setTimeout(resolve, 25));
  assert.ok(check());
};

test("failures of all accounts share one count and log only their stage", async t => {
  const { search, logs, sent } = await workers(t, { alert, mailbox: () => Response.json({ id: "m" }) });
  assert.equal((await search.a("Fail")).error, "search_provider_unavailable");
  assert.equal((await search.b("Prose")).error, "search_provider_unavailable");
  assert.equal((await search.a("Fenced")).found, 1, "a fenced answer returns its candidate");
  // A plain query is the same tool, so its failure counts too.
  assert.ok((await search.b("Fail", { query: "PR 코드 리뷰" })).error);
  await search.a("Fail");
  assert.equal(sent.length, 0);
  await search.b("Fail");
  await settle(() => sent.length === 1);
  await search.a("Fail");
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.equal(sent.length, 1);
  assert.equal(sent[0].authorization, "Bearer fixture-alert-token");
  assert.match(sent[0].text, /^\[skillar\] 최근 10분 동안 검색 실패 5건\n실패 단계: http_status 4, content_prose 1\n시각\(UTC\): \S+ ~ \S+$/);
  const failures = logs.filter(message => message.includes("mcp_search_provider_failure"));
  assert.equal(failures.length, 6, "failures are logged without the diagnostics flag");
  assert.equal(failures.filter(message => message.includes("stage: 'http_status'")).length, 5);
  assert.equal(logs.some(message => message.includes("mcp_search_provider_success")), false);
  assert.doesNotMatch(logs.join("\n"), /코드 리뷰|private-|Private description|account-|fixture-alert-token/);
});

test("a stalled mailbox neither delays nor fails searches", async t => {
  const { search, logs, sent } = await workers(t, { alert, mailbox: () => new Promise(resolve =>
    setTimeout(() => resolve(new Response()), 6_000)) });
  for (let i = 0; i < 5; i++) await search.a("Fail");
  await settle(() => sent.length === 1);
  for (const who of ["a", "b"]) {
    const next = await search[who]("Fenced");
    assert.equal(next.found, 1);
    assert.ok(next.ms < 1_500, `search took ${next.ms} ms while the mailbox was stalled`);
  }
  assert.equal(logs.some(message => message.includes("search_alert_failed")), false, "the send is still pending");
  await settle(() => logs.some(message => message.includes("search_alert_failed")), 4_000);
});

test("without a mailbox setting nothing is sent and searches fail as before", async t => {
  const { search, logs, sent } = await workers(t, { alert: { url: alert.url, token: "" }, mailbox: () => new Response() });
  for (let i = 0; i < 6; i++) assert.equal((await search.a("Fail")).error, "search_provider_unavailable");
  await new Promise(resolve => setTimeout(resolve, 200));
  assert.equal(sent.length, 0);
  assert.equal(logs.filter(message => message.includes("mcp_search_provider_failure")).length, 6);
  assert.equal(logs.some(message => message.includes("search_alert_failed")), false);
});
