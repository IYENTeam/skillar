import assert from 'node:assert/strict';
import { test } from 'node:test';
import { selectPrivateSkills } from '../dist/search/agent.js';

const names = ['project-guide', 'uml-modeling', 'use-case-modeling', 'ui-verification', 'browser-operations'];
const catalog = names.map((name, i) => ({
  name, description: `Fixture guidance for ${name}`, invocation: 'automatic',
  uri: `skill://fixture/${name}/SKILL.md`, digest: (i + 1).toString(16).repeat(64),
}));
const settings = { SKILLAR_SEARCH_BASE_URL: 'https://fixture.example/v1',
  SKILLAR_SEARCH_API_KEY: 'fixture', SKILLAR_SEARCH_MODEL: 'fixture' };
const negotiation = { mode: 'discovery', offset: 0, limit: 1 };
const umlDeadlines = /before choosing a diagram type, distinct from researching project behavior or drawing/;
const qaDeadlines = /before choosing the first check .* distinct from writing acceptance criteria or opening the browser/;
const browserDeadline = /browser operation guidance before the first browser action/i;
const projectGuide = /guides the project, product or repository named in the query .* before the first analysis of the project/;

const cases = [
  { name: '#231 without a project match', query: 'Explain how Project A works with appropriate UML diagrams',
    offered: [1], axes: [['project', []], ['uml', [1]]], steps: [['Choose UML diagram type', 1]], rule: umlDeadlines },
  { name: 'compound 1 with a pinned project guide', query: 'Explain how Fixture Project works with appropriate UML diagrams',
    offered: [0, 1], axes: [['project', [0]], ['uml', [1]]],
    steps: [['Analyze the project', 0], ['Choose UML diagram type', 1]], rule: umlDeadlines },
  { name: 'compound 3 with browser QA', query: 'Write app scenarios and acceptance criteria; verify interruption and retry in the browser',
    offered: [2, 3, 4], axes: [['acceptance', [2]], ['verification', [3, 4]]],
    steps: [['Write acceptance criteria', 2], ['Choose the first verification check', 3], ['First browser action', 4]],
    rule: qaDeadlines },
];

for (const { name, query, offered, axes, steps, rule } of cases) {
  test(`${name}: requests explicit deadlines and projects pinned refs from one provider call`, async () => {
    let calls = 0;
    const ref = i => ({ uri: catalog[i].uri, digest: catalog[i].digest });
    const result = await selectPrivateSkills({ settings, input: { ...negotiation, query }, explain: true, discovery: true,
      candidates: () => offered.map(i => catalog[i]),
      fetcher: async (_url, request) => {
        calls++;
        const { messages } = JSON.parse(request.body);
        // Check what is sent to the provider separately from the canned response below.
        assert.match(messages[0].content, rule);
        assert.match(messages[0].content, projectGuide);
        if (rule === qaDeadlines) assert.match(messages[0].content, browserDeadline);
        assert.deepEqual(JSON.parse(messages[1].content).candidates.map(c => c.name), offered.map(i => names[i]));
        const content = JSON.stringify({ ranked: [{ id: 0, reason: 'First action guidance' }],
          axes: axes.map(([id, ids]) => ({ id, candidates: ids.map(i => offered.indexOf(i)) })),
          read_plan: steps.map(([before_action, i]) => ({ before_action, required: [offered.indexOf(i)] })),
        });
        return Response.json({ choices: [{ message: { content } }] });
      },
    });
    assert.equal(calls, 1);
    assert.deepEqual(result.discovery, { version: 1,
      axes: axes.map(([id, ids]) => ({ id, candidates: ids.map(ref) })),
      read_plan: steps.map(([before_action, i], n) => ({ step_id: `step-${n + 1}`, before_action, required: [ref(i)] })),
    });
  });
}
