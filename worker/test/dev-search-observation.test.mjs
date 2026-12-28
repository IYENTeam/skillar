import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { devSearchReceipt } from '../src/private-mcp/dev-search-observation.ts';

const dev = 'https://dev.skillar.sh';
const prod = 'https://skillar.sh';

test('search receipt records only a generated-format call ID and time for the selected dev connection', () => {
  const callId = randomUUID();
  const receipt = devSearchReceipt(callId, dev, dev, 'fixture-b', 'fixture-b');
  assert.deepEqual(receipt, { event: 'mcp_dev_search_received', callId, receivedAtMs: receipt.receivedAtMs });
  assert.ok(Number.isFinite(receipt.receivedAtMs));
  for (const args of [
    [callId, prod, prod, 'fixture-b', 'fixture-b'],
    [callId, dev, prod, 'fixture-b', 'fixture-b'],
    [callId, dev, dev, 'fixture-b', 'fixture-other'],
    [callId, dev, dev, undefined, 'fixture-b'],
    ['fixture arbitrary metadata', dev, dev, 'fixture-b', 'fixture-b'],
  ]) assert.equal(devSearchReceipt(...args), undefined);
});
