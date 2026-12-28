import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assembleDiscovery, composeDiscovery, mapRecommendationRefs, parseDiscoverySelection } from '../dist/search/discovery.js';

const refs = ['project', 'uml', 'review'].map(name => ({ uri: `skill://${name}/SKILL.md`, digest: name }));

test('preserves empty axes and same-axis requirements; reads each pinned ref at its earliest stage', () => {
  const discovery = assembleDiscovery(parseDiscoverySelection({
    axes: [{ id: 'project', candidates: [0, 99] }, { id: 'artifact', candidates: [0, 1, 2] },
      { id: 'tool', candidates: [99] }],
    read_plan: [{ before_action: 'Analyze project', required: [0] },
      { before_action: 'Prepare artifact', required: [0, 1, 2, 99, 3] }],
  }), id => id === 3 ? { uri: 'skill://unselected/SKILL.md', digest: 'unused' } : refs[id] ?? null);
  assert.deepEqual(discovery.axes.map(axis => axis.candidates), [[refs[0]], refs, []]);
  assert.deepEqual(discovery.read_plan.map(step => step.required), [[refs[0]], [refs[1], refs[2]]]);
});

test('rejects duplicate axis IDs and invalid model-supplied candidate types', () => {
  assert.throws(() => parseDiscoverySelection({ axes: [{ id: 'tool', candidates: [] }, { id: 'tool', candidates: [] }], read_plan: [] }));
  assert.throws(() => parseDiscoverySelection({ axes: [{ id: 'tool', candidates: ['0'] }], read_plan: [] }));
});

const draft = (axes, steps = []) => assembleDiscovery(parseDiscoverySelection({
  axes: axes.map(([id, candidates]) => ({ id, candidates })),
  read_plan: steps.map(([before_action, required]) => ({ before_action, required })),
}), id => refs[id] ?? null);
const detail = () => ({ invocation: 'automatic', reason: 'Fits the task' });

test('adds a skill for every need the model left out of the plan and names nothing outside it', () => {
  const { discovery, recommendation } = composeDiscovery(
    draft([['project', [0]], ['uml', [1, 2]], ['tool', []]], [['Analyze project', [0]]]), detail);
  assert.deepEqual(discovery.axes, [{ id: 'project', required: [refs[0]] },
    { id: 'uml', required: [refs[1]] }, { id: 'tool', required: [] }]);
  assert.deepEqual(discovery.read_plan.map(step => [step.before_action, step.required]),
    [['Start the task', [refs[1]]], ['Analyze project', [refs[0]]]]);
  assert.deepEqual(recommendation, { kind: 'set', skills: [refs[1], refs[0]].map(ref => ({ ...ref, invocation: 'automatic' })),
    reason: 'Covers the needed parts of this task: project, uml' });
  assert.ok(!JSON.stringify({ discovery, recommendation }).includes(refs[2].uri));
});

test('recommends the single planned skill, and nothing when the plan is empty', () => {
  const one = composeDiscovery(draft([['project', [0, 1]]], [['Analyze project', [0]]]), detail);
  assert.deepEqual(one.recommendation, { kind: 'skill', ...refs[0], invocation: 'automatic', reason: 'Fits the task' });
  assert.deepEqual(one.discovery.axes, [{ id: 'project', required: [refs[0]] }]);
  assert.equal(composeDiscovery(draft([['tool', []]]), detail).recommendation, undefined);
});

test('marks each skill of a set with its own invocation', () => {
  const mixed = ref => ({ invocation: ref.uri === refs[1].uri ? 'explicit' : 'automatic' });
  const planned = draft([['project', [0]], ['uml', [1]]], [['Analyze project', [0]]]);
  const expected = [{ ...refs[1], invocation: 'explicit' }, { ...refs[0], invocation: 'automatic' }];
  const { recommendation } = composeDiscovery(planned, mixed);
  assert.deepEqual(recommendation.skills, expected);
  assert.deepEqual(mapRecommendationRefs(recommendation, ({ uri, digest }) => ({ uri, digest })).skills, expected);
});

test('combines a saved pack with skills outside it into one set', () => {
  const pack = { uri: 'pack://private/p', digest: 'p' };
  const members = [{ ...refs[0], phase: 'scope', required: true,
    requirements: [{ pack_uri: pack.uri, pack_digest: pack.digest, selection: 'required', when: 'Always' }] }];
  const chosen = { ref: pack, reason: 'Run the pack', members };
  assert.deepEqual(composeDiscovery(draft([['project', [0]]]), detail, chosen).recommendation,
    { kind: 'pack', packs: [pack], reason: 'Run the pack' });
  assert.deepEqual(composeDiscovery(draft([['project', [0]], ['uml', [1]]]), detail, chosen).recommendation,
    { kind: 'set', packs: [pack], skills: [{ ...refs[1], invocation: 'automatic' }], reason: 'Covers the needed parts of this task: project, uml' });
});
