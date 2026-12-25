import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkMigrations } from './prod-migrations.mjs';

const list = path => readdirSync(new URL(path, import.meta.url)).filter(name => name.endsWith('.sql')).sort();
const files = {
  ACCOUNTS: list('../site/migrations/'),
  ACTIVITY: list('../worker/activity-migrations/'),
};
const directory = { pages: 'migrations', worker: { ACCOUNTS: '../site/migrations', ACTIVITY: 'activity-migrations' } };
const bindings = { pages: ['ACCOUNTS'], activity: ['ACTIVITY', 'ACCOUNTS'], 'mcp-auth': ['ACCOUNTS'] };
const roots = [];
afterEach(() => roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true })));

// A checkout holding this repo's migration names and a synthetic restored config.
function checkout(target, config) {
  const root = mkdtempSync(join(tmpdir(), 'prod-migrations-'));
  roots.push(root);
  for (const [path, names] of [['site/migrations', files.ACCOUNTS], ['worker/activity-migrations', files.ACTIVITY]]) {
    mkdirSync(join(root, path), { recursive: true });
    for (const name of names) writeFileSync(join(root, path, name), '');
  }
  const pages = target === 'pages';
  config ??= { d1_databases: (bindings[target] ?? []).map(binding => ({
    binding, database_id: `private-${binding}`,
    migrations_dir: pages ? directory.pages : directory.worker[binding],
  })) };
  const path = pages ? 'site/wrangler.jsonc' : `worker/wrangler.${target}.production.jsonc`;
  writeFileSync(join(root, path), `// restored\n${JSON.stringify(config)}`);
  return root;
}

function check(target, { applied = files, root = checkout(target), respond } = {}) {
  const calls = [];
  const logs = [];
  const run = args => {
    calls.push(args);
    if (respond) return respond(args);
    const binding = args[2];
    const names = args[6].includes('sqlite_schema') ? (applied[binding] ? ['d1_migrations'] : []) : applied[binding];
    return JSON.stringify([{ success: true, results: names.map(name => ({ name })) }]);
  };
  const passed = checkMigrations({ target, root, run, log: line => logs.push(line) });
  return { passed, calls, logs: logs.join('\n') };
}

test('blocks activity without 0017_activity_counts', () => {
  const applied = { ...files, ACTIVITY: files.ACTIVITY.filter(name => name !== '0017_activity_counts.sql') };
  const { passed, logs } = check('activity', { applied });
  expect(passed).toBe(false);
  expect(logs).toContain('ACTIVITY: unapplied migrations: 0017_activity_counts.sql');
});

for (const target of ['pages', 'mcp-auth', 'activity']) {
  test(`blocks ${target} when one ACCOUNTS migration is missing`, () => {
    const applied = { ...files, ACCOUNTS: files.ACCOUNTS.slice(0, -1) };
    const { passed, logs } = check(target, { applied });
    expect(passed).toBe(false);
    expect(logs).toContain(`ACCOUNTS: unapplied migrations: ${files.ACCOUNTS.at(-1)}`);
  });

  test(`passes ${target} when the ledger has every migration and more`, () => {
    const applied = { ACCOUNTS: [...files.ACCOUNTS, '9999_later.sql'], ACTIVITY: [...files.ACTIVITY, '9999_later.sql'] };
    expect(check(target, { applied }).passed).toBe(true);
  });
}

test('treats a missing ledger table as unapplied without reading or creating it', () => {
  const { passed, calls } = check('mcp-auth', { applied: {} });
  expect(passed).toBe(false);
  expect(calls).toHaveLength(1);
});

for (const target of ['mcp', 'oauth', 'team']) {
  test(`skips ${target} without querying`, () => {
    const { passed, calls } = check(target);
    expect(passed).toBe(true);
    expect(calls).toHaveLength(0);
  });
}

test('checks env.production bindings for Pages', () => {
  const root = checkout('pages', { env: { production: { d1_databases: [{ binding: 'ACCOUNTS' }] } } });
  const { passed, calls } = check('pages', { root });
  expect(passed).toBe(true);
  expect(calls[0].slice(-2)).toEqual(['--env', 'production']);
});

const fail = properties => () => { throw Object.assign(new Error('private detail'), properties); };
for (const [name, respond, reason] of [
  ['a permission error', fail({ stdout: '{"error":{"text":"Authentication error private-ACCOUNTS","code": 10000}}' }), 'lacks D1 permission (Cloudflare code 10000)'],
  ['a network error', fail({ stderr: 'TypeError: fetch failed private-ACCOUNTS' }), 'could not be reached'],
  ['a timeout', fail({ code: 'ETIMEDOUT' }), 'timed out'],
  ['another failure', fail({ stderr: 'private-ACCOUNTS' }), 'the query failed'],
  ['non-JSON output', () => 'private-ACCOUNTS', 'was not JSON'],
  ['an unsuccessful response', () => JSON.stringify([{ success: false, results: [] }]), 'unexpected shape'],
  ['rows without names', () => JSON.stringify([{ success: true, results: [{}] }]), 'unexpected shape'],
]) {
  test(`blocks on ${name} and keeps private output out of the log`, () => {
    const { passed, logs } = check('mcp-auth', { respond });
    expect(passed).toBe(false);
    expect(logs).toContain('ACCOUNTS: could not verify migrations');
    expect(logs).toContain(reason);
    expect(logs).not.toContain('private');
  });
}

test('blocks when the migrations folder cannot be read', () => {
  const root = checkout('mcp-auth');
  rmSync(join(root, 'site/migrations'), { recursive: true });
  const { passed, logs, calls } = check('mcp-auth', { root });
  expect(passed).toBe(false);
  expect(logs).toContain('ACCOUNTS: could not verify migrations: the migrations folder could not be read');
  expect(calls).toHaveLength(0);
});

test('only ever sends remote SELECTs through d1 execute', () => {
  const { calls } = check('activity');
  expect(calls).toHaveLength(4);
  for (const args of calls) {
    expect(args.slice(0, 2)).toEqual(['d1', 'execute']);
    expect(args.slice(3, 6)).toEqual(['--remote', '--json', '--command']);
    expect(args[6]).toMatch(/^SELECT name FROM [^;]+$/);
  }
});

test('the workflow checks before either deploy and never applies migrations', () => {
  const text = readFileSync(new URL('../.github/workflows/deploy.yml', import.meta.url), 'utf8');
  const steps = Bun.YAML.parse(text).jobs.deploy.steps;
  const at = name => steps.findIndex(step => step.name === name);
  const gate = steps[at('Verify applied D1 migrations (read-only)')];
  expect(gate.run).toBe('bun scripts/prod-migrations.mjs');
  expect(gate.if).toBeUndefined();
  expect(gate['continue-on-error']).toBeUndefined();
  for (const name of ['Deploy Pages', 'Deploy Worker']) {
    expect(at(name)).toBeGreaterThan(at('Verify applied D1 migrations (read-only)'));
    expect(steps[at(name)].if).toContain('!inputs.check_only');
    expect(steps[at(name)].if).not.toMatch(/always|failure|cancelled/);
  }
  expect(text).not.toMatch(/d1 migrations/);
});
