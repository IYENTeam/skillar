import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import { readFileSync, readdirSync } from 'node:fs';
import { prepareDevAccountsD1, prepareDevD1 } from './dev-d1.mjs';

const load = path => Bun.JSONC.parse(readFileSync(new URL(path, import.meta.url), 'utf8'));
const migrations = new URL('../site/migrations/', import.meta.url);
const required = readdirSync(migrations).filter(name => name.endsWith('.sql')).sort();
const name = 'skillar-dev-accounts-d1';
const id = '929dc823-b362-4f94-94c9-4587d7d64394';
const prodId = '55bcc098-ce31-432d-8018-8b3e1904cc4a';
const deploymentId = '00000000-0000-4000-8000-000000000001';
const deploymentPath = `pages/projects/skillar-dev-web-pages/deployments/${deploymentId}`;

function fixture(db) {
  const calls = [];
  const project = 'skillar-dev-web-pages';
  return {
    calls,
    pages: load('../site/wrangler.dev.jsonc.example'),
    workers: ['activity', 'mcp-auth'].map(worker => load(`../worker/wrangler.${worker}.jsonc`).env.dev),
    required,
    async get(path) {
      calls.push(path);
      if (path === `pages/projects/${project}`) {
        return {
          name: project,
          production_branch: 'main',
          canonical_deployment: { id: deploymentId },
          deployment_configs: { production: { d1_databases: { ACCOUNTS: { id } } } },
        };
      }
      if (path === deploymentPath) {
        return { id: deploymentId, project_name: project, environment: 'production', d1_databases: { ACCOUNTS: { id } } };
      }
      if (path === `d1/database/${id}`) return { uuid: id, name };
      throw new Error('Unexpected Cloudflare request');
    },
    query(sql) {
      calls.push('query');
      return db.query(sql).all();
    },
    log(message) { calls.push(message); },
  };
}

function sqliteApply(db, files) {
  // Execute whole SQL files so SQLite can parse trigger bodies intact.
  db.run('CREATE TABLE d1_migrations (name TEXT PRIMARY KEY)');
  for (const file of files) {
    db.transaction(() => {
      db.exec(readFileSync(new URL(file, migrations), 'utf8'));
      db.run('INSERT INTO d1_migrations VALUES (?)', [file]);
    })();
  }
}

test('empty dev database reports pending files, then passes only after applying SQL and reading the ledger again', async () => {
  using db = new Database(':memory:');
  const input = fixture(db);
  input.apply = () => {
    expect(db.query('SELECT name FROM sqlite_schema').all()).toEqual([]);
    sqliteApply(db, required);
    input.calls.push('apply');
  };
  await prepareDevAccountsD1(input);
  expect(input.calls.indexOf(deploymentPath)).toBeLessThan(input.calls.indexOf('query'));
  const pending = input.calls.indexOf(`Pending dev account migrations: ${required.join(', ')}`);
  expect(pending).toBeGreaterThan(0);
  expect(input.calls.slice(pending + 1, pending + 4)).toEqual(['apply', 'query', 'query']);
  expect(db.query('SELECT name FROM sqlite_schema WHERE name IN (\'users\', \'sessions\')').all()).toHaveLength(2);
  input.apply = () => { throw new Error('Already current; no write expected'); };
  await prepareDevAccountsD1(input);
});

test.each(['checkout', 'worker', 'live Pages', 'live D1', 'missing metadata'])('%s mismatch prevents all SQL and writes', async source => {
  using db = new Database(':memory:');
  const input = fixture(db);
  if (source === 'checkout') input.pages.d1_databases[0].database_id = prodId;
  if (source === 'worker') input.workers[0].d1_databases.find(row => row.binding === 'ACCOUNTS').database_id = prodId;
  const get = input.get;
  input.get = async path => {
    const result = await get(path);
    if (source === 'live Pages' && path.startsWith('pages/')) result.deployment_configs.production.d1_databases.ACCOUNTS.id = prodId;
    if (source === 'live D1' && path.startsWith('d1/')) result.uuid = prodId;
    if (source === 'missing metadata' && path.startsWith('d1/')) return undefined;
    return result;
  };
  input.apply = () => { input.calls.push('apply'); };
  await expect(prepareDevAccountsD1(input)).rejects.toThrow(/provisioned dev D1/);
  expect(input.calls).not.toContain('query');
  expect(input.calls).not.toContain('apply');
});

test.each(['no canonical deployment', 'lookup failed', 'missing binding', 'different binding', 'different deployment', 'preview deployment'])(
  '%s blocks SQL even when the Pages slot and D1 metadata match', async failure => {
    using db = new Database(':memory:');
    const input = fixture(db);
    const get = input.get;
    input.get = async path => {
      const result = await get(path);
      if (failure === 'no canonical deployment' && result.canonical_deployment) result.canonical_deployment = null;
      if (path === deploymentPath) {
        if (failure === 'lookup failed') throw new Error('Deployment lookup failed');
        if (failure === 'missing binding') delete result.d1_databases;
        if (failure === 'different binding') result.d1_databases.ACCOUNTS.id = prodId;
        if (failure === 'different deployment') result.id = prodId;
        if (failure === 'preview deployment') result.environment = 'preview';
      }
      return result;
    };
    input.apply = () => { input.calls.push('apply'); };
    await expect(prepareDevAccountsD1(input)).rejects.toThrow(/canonical dev Pages deployment|Deployment lookup failed/i);
    expect(input.calls).not.toContain('query');
    expect(input.calls).not.toContain('apply');
  },
);

test('failed apply blocks deployment', async () => {
  using db = new Database(':memory:');
  const input = fixture(db);
  input.apply = () => { db.exec('CREATE TABLE invalid ('); };
  await expect(prepareDevAccountsD1(input)).rejects.toThrow(/incomplete input/);
});

test('successful exit with a partially applied ledger still blocks deployment', async () => {
  using db = new Database(':memory:');
  const input = fixture(db);
  input.apply = () => sqliteApply(db, required.slice(0, -1));
  await expect(prepareDevAccountsD1(input)).rejects.toThrow(`still pending: ${required.at(-1)}`);
});

test('unreadable ledger blocks deployment before apply', async () => {
  using db = new Database(':memory:');
  db.exec('CREATE TABLE d1_migrations (unexpected TEXT)');
  const input = fixture(db);
  input.apply = () => { input.calls.push('apply'); };
  await expect(prepareDevAccountsD1(input)).rejects.toThrow(/no such column/);
  expect(input.calls).not.toContain('apply');
});

const activityId = '07d950a2-be8e-438e-bf2d-4d2ab2852c7c';
const activityPath = 'workers/scripts/skillar-dev-activity-worker';
const versionA = '00000000-0000-4000-8000-000000000002';
const versionB = '00000000-0000-4000-8000-000000000003';
const activityFiles = readdirSync(new URL('../worker/activity-migrations/', import.meta.url))
  .filter(name => name.endsWith('.sql')).sort();

function activityFixture({ fault } = {}) {
  const calls = [];
  let applied = [];
  const activity = {
    config: load('../worker/wrangler.activity.jsonc'),
    required: activityFiles,
    async get(path) {
      calls.push(path);
      if (path === `${activityPath}/deployments`) {
        if (fault === 'deployment lookup') throw new Error('lookup failed');
        if (fault === 'no active deployment') return { deployments: [] };
        return { deployments: [{ id: deploymentId, versions: [
          { version_id: versionA, percentage: 95 }, { version_id: versionB, percentage: 5 },
        ] }] };
      }
      if (path.startsWith(`${activityPath}/versions/`)) {
        const version = path.split('/').at(-1);
        if (version === versionB && fault === 'version lookup') throw new Error('lookup failed');
        return { id: version, resources: { bindings: fault === 'missing binding' ? [] : [
          { name: 'ACTIVITY', type: 'd1', id: version === versionB && fault === 'split mismatch' ? prodId : activityId },
        ] } };
      }
      if (path === `d1/database/${activityId}`) {
        return { uuid: activityId, name: fault === 'wrong name' ? 'skillar-prod-activity-d1' : 'skillar-dev-activity-d1' };
      }
      throw new Error(`Unexpected API path: ${path}`);
    },
    query(sql) {
      calls.push('activity SQL');
      if (fault === 'requery failure' && applied.length) throw new Error('ledger unavailable');
      if (sql.includes('sqlite_schema')) return applied.length ? [{ name: 'd1_migrations' }] : [];
      return applied.map(name => ({ name }));
    },
    apply() {
      calls.push('activity apply');
      if (fault === 'apply failure') throw new Error('apply failed');
      applied = fault === 'remaining migration' ? activityFiles.slice(0, -1) : activityFiles;
    },
    log() {},
  };
  if (fault === 'checkout mismatch') activity.config.env.dev.d1_databases.find(row => row.binding === 'ACTIVITY').database_id = prodId;
  return { activity, calls };
}

const rejectsBeforeSql = [
  ['checkout mismatch', /provisioned dev D1/],
  ['deployment lookup', /lookup failed/],
  ['no active deployment', /No verified active/],
  ['version lookup', /lookup failed/],
  ['missing binding', /does not bind ACTIVITY/],
  ['split mismatch', /does not bind ACTIVITY/],
  ['wrong name', /metadata does not match/],
];

test.each(rejectsBeforeSql)('activity %s blocks both SQL paths and deployment', async (fault, error) => {
  using db = new Database(':memory:');
  const accounts = fixture(db);
  const { activity, calls } = activityFixture({ fault });
  const deploy = () => calls.push('deploy');
  await expect(prepareDevD1({ accounts, activity }).then(deploy)).rejects.toThrow(error);
  expect(accounts.calls).not.toContain('query');
  expect(calls).not.toContain('activity SQL');
  expect(calls).not.toContain('activity apply');
  expect(calls).not.toContain('deploy');
});

test.each([
  ['apply failure', /apply failed/],
  ['requery failure', /ledger unavailable/],
  ['remaining migration', /still pending/],
])('activity %s blocks deployment', async (fault, error) => {
  using db = new Database(':memory:');
  sqliteApply(db, required);
  const accounts = fixture(db);
  const { activity, calls } = activityFixture({ fault });
  await expect(prepareDevD1({ accounts, activity }).then(() => calls.push('deploy'))).rejects.toThrow(error);
  expect(calls).toContain('activity apply');
  expect(calls).not.toContain('deploy');
});

test('activity applies a missing ledger, verifies it, then permits deployment without applying again when current', async () => {
  using db = new Database(':memory:');
  sqliteApply(db, required);
  const accounts = fixture(db);
  const { activity, calls } = activityFixture();
  await prepareDevD1({ accounts, activity }).then(() => calls.push('deploy'));
  expect(calls.slice(-5)).toEqual(['activity SQL', 'activity apply', 'activity SQL', 'activity SQL', 'deploy']);
  calls.length = 0;
  await prepareDevD1({ accounts, activity });
  expect(calls).not.toContain('activity apply');
});
