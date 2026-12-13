import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";

export const fixtureSearchEnv = {
  SKILLAR_SEARCH_BASE_URL: "https://search-provider.example.com/v1",
  SKILLAR_SEARCH_API_KEY: "fixture-search-key",
  SKILLAR_SEARCH_MODEL: "fixture-search-model",
};

export async function fixtureSearchResponse(request) {
  assert.equal(request.method, "POST");
  assert.equal(new URL(request.url).pathname, "/v1/chat/completions");
  assert.equal(request.headers.get("authorization"), `Bearer ${fixtureSearchEnv.SKILLAR_SEARCH_API_KEY}`);
  const { model, messages } = await request.json();
  assert.equal(model, fixtureSearchEnv.SKILLAR_SEARCH_MODEL);
  const { query, mode, candidates } = JSON.parse(messages.at(-1).content);
  const task = /^Current task: (.+)\nNext action: /s.exec(query)?.[1] ?? query;
  const q = task.normalize("NFC").trim().toLowerCase().replace(/\s+/g, " ");
  const ids = (predicate = () => true) => candidates.filter(predicate).map(c => c.id);
  let selected;
  if (["unrelated subject", "missing", "absent", "unknown subject", "banana smoothie recipe", "zzqxv991"].includes(q) || (q === "spec" && mode !== "legacy")) selected = [];
  else if (q === "team review") selected = ids(c => c.description === "Team review").reverse();
  else if (q === "inspect" && candidates.length === 4) selected = mode === "legacy" ? [0, 2, 3, 1] : [2, 1, 3, 0];
  else if (q === "평가 설계") selected = mode === "automatic" ? [2, 1] : [2, 1, 3];
  else if (/pr-review|pull request/.test(q)) selected = [
    ...ids(c => c.name === "pr-review"), ...ids(c => c.name === "code-review-notes"),
  ];
  else if (q === "plan a product release") selected = ids(c => c.name === "release-plan");
  else if (q.startsWith("inspect sql query plans")) selected = ids(c => c.name === "database-query");
  else selected = ids();
  const explained = messages[0].content.includes('"reason": string');
  const result = explained ? selected.map(id => ({ id, reason: "Relevant to the requested next action." })) : selected;
  return Response.json({ choices: [{ message: { content: JSON.stringify(result) } }] });
}

export async function startTestSearchProvider() {
  const server = createServer(async (req, res) => {
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const response = await fixtureSearchResponse(new Request(`http://127.0.0.1${req.url}`, {
        method: req.method, headers: req.headers, body: Buffer.concat(chunks),
      }));
      res.writeHead(response.status, { "content-type": "application/json" }).end(await response.text());
    } catch (error) {
      res.writeHead(400).end(String(error));
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    env: { ...fixtureSearchEnv, SKILLAR_SEARCH_BASE_URL: `http://127.0.0.1:${server.address().port}/v1` },
    stop: () => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }),
  };
}

export function useTestSearchProvider(before, after) {
  let provider, saved;
  before(async () => {
    provider = await startTestSearchProvider();
    saved = Object.keys(provider.env).map(key => [key, process.env[key]]);
    Object.assign(process.env, provider.env);
  });
  after(async () => {
    for (const [key, value] of saved ?? []) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await provider?.stop();
  });
}
