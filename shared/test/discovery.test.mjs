import assert from 'node:assert/strict';
import { test } from 'node:test';
import { assembleDiscovery, parseDiscoverySelection } from '../dist/search/discovery.js';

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
