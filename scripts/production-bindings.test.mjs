import { test } from 'bun:test';
import assert from 'node:assert/strict';
import { verifyProductionBindings } from './production-bindings.mjs';

const uuid = n => `00000000-0000-4000-8000-00000000000${n}`;
const accountId = 'a'.repeat(32);
const pagesPath = 'pages/projects/skillar-site';
const worker = 'skillar-activity-foundation';
const workerPath = `workers/scripts/${worker}`;
const database = (binding, n) => ({ binding, database_id: uuid(n), database_name: `db-${n}` });

function fixture(target) {
  const pages = {
    name: 'skillar-site', production_branch: 'main', domains: ['skillar.sh'], canonical_deployment: { id: uuid(3) },
    deployment_configs: { production: {
      d1_databases: { ACCOUNTS: { id: uuid(1) } }, services: { ACTIVITY_SERVICE: { service: worker } },
    } },
  };
  const serving = { id: uuid(3), environment: 'production', project_name: pages.name,
    d1_databases: { ACCOUNTS: { id: uuid(1) } } };
  const versions = [{ version_id: uuid(4), percentage: 70 }, { version_id: uuid(5), percentage: 30 }];
  const liveBindings = [
    { type: 'd1', name: 'ACCOUNTS', id: uuid(1) }, { type: 'd1', name: 'ACTIVITY', id: uuid(2) },
    { type: 'r2_bucket', name: 'ACTIVITY_RAW', bucket_name: 'qa-raw' },
  ];
  const config = target === 'pages' ? {
    name: pages.name, d1_databases: [database('ACCOUNTS', 1)], services: [{ binding: 'ACTIVITY_SERVICE', service: worker }],
  } : {
    name: worker, d1_databases: [database('ACCOUNTS', 1), database('ACTIVITY', 2)],
    r2_buckets: [{ binding: 'ACTIVITY_RAW', bucket_name: 'qa-raw' }],
  };
  const responses = {
    [pagesPath]: pages,
    [`${pagesPath}/deployments/${uuid(3)}`]: serving,
    [`${workerPath}/deployments`]: { deployments: [{ id: uuid(6), versions }] },
    [`${workerPath}/versions/${uuid(4)}`]: { id: uuid(4), resources: { bindings: structuredClone(liveBindings) } },
    [`${workerPath}/versions/${uuid(5)}`]: { id: uuid(5), resources: { bindings: structuredClone(liveBindings) } },
    [`d1/database/${uuid(1)}`]: { uuid: uuid(1), name: 'db-1' },
    [`d1/database/${uuid(2)}`]: { uuid: uuid(2), name: 'db-2' },
  };
  async function run() {
    await verifyProductionBindings({ target, config, accountId, project: 'skillar-site', worker, get: async path => {
      if (!Object.hasOwn(responses, path)) throw new Error('Unexpected fixture path');
      return responses[path];
    } });
  }
  return { config, pages, serving, versions, responses, run };
}

for (const target of ['pages', 'activity']) {
  test(`${target}: accepts matching deployment and resource metadata`, async () => fixture(target).run());
}

for (const [label, target, change] of [
  ['other project', 'pages', f => { f.config.name = 'qa-pages'; }],
  ['other account', 'pages', f => { f.config.account_id = 'b'.repeat(32); }],
  ['wrong Accounts UUID', 'pages', f => { f.config.d1_databases[0].database_id = uuid(9); }],
  ['wrong Accounts name', 'activity', f => { f.config.d1_databases[0].database_name = 'qa-empty'; }],
  ['wrong live Accounts UUID', 'pages', f => { f.serving.d1_databases.ACCOUNTS.id = uuid(9); }],
  ['wrong Activity route', 'pages', f => { f.config.services[0].service = 'qa-worker'; }],
  ['missing domain', 'activity', f => { f.pages.domains = []; }],
  ['wrong Activity UUID', 'activity', f => { f.config.d1_databases[1].database_id = uuid(9); }],
  ['wrong R2 bucket', 'activity', f => { f.config.r2_buckets[0].bucket_name = 'qa-empty'; }],
  ['duplicate binding', 'activity', f => { f.config.d1_databases.push(f.config.d1_databases[0]); }],
  ['mismatch in second Worker version', 'activity', f => {
    f.responses[`${workerPath}/versions/${uuid(5)}`].resources.bindings[1].id = uuid(9);
  }],
  ['incomplete traffic split', 'activity', f => { f.versions.pop(); }],
  ['missing API result', 'activity', f => { f.responses[`${workerPath}/deployments`] = null; }],
]) {
  test(`blocks ${label}`, async () => {
    const f = fixture(target);
    change(f);
    await assert.rejects(f.run(), { message: 'Production bindings did not match or could not be verified.' });
  });
}
