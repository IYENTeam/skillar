import { Database } from 'bun:sqlite';
import { expect, test } from 'bun:test';
import { readFileSync, readdirSync } from 'node:fs';
import { prepareDevAccountsD1 } from './dev-accounts-d1.mjs';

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
