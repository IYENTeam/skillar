import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const project = 'skillar-dev-web-pages';
const database = 'skillar-dev-accounts-d1';
const id = '929dc823-b362-4f94-94c9-4587d7d64394';
const activityWorker = 'skillar-dev-activity-worker';
const activityDatabase = 'skillar-dev-activity-d1';
const activityId = '07d950a2-be8e-438e-bf2d-4d2ab2852c7c';
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const worker = new URL('../worker/', import.meta.url);
const site = new URL('../site/', import.meta.url);
const load = url => Bun.JSONC.parse(readFileSync(url, 'utf8'));

function verifyBinding(config) {
  const bindings = config?.d1_databases?.filter(row => row.binding === 'ACCOUNTS');
  if (bindings?.length !== 1 || bindings[0].database_id !== id || bindings[0].database_name !== database) {
    throw new Error('ACCOUNTS must target the provisioned dev D1 name and ID');
  }
  return bindings[0];
}

async function verifyDevAccounts({ pages, workers, get, log = console.log }) {
  const binding = verifyBinding(pages);
  if (pages.name !== project || pages.d1_databases.length !== 1 ||
      pages.account_id !== undefined || pages.env !== undefined ||
      binding.migrations_dir !== 'migrations' || binding.migrations_table !== undefined ||
      binding.migrations_pattern !== undefined || binding.database_internal_env !== undefined) {
    throw new Error('Use the dev Pages config and its default D1 migration ledger');
  }
  workers.forEach(verifyBinding);

  const projectPath = `pages/projects/${project}`;
  const live = await get(projectPath);
  if (live?.name !== project || live.production_branch !== 'main' ||
      live.deployment_configs?.production?.d1_databases?.ACCOUNTS?.id !== id) {
    throw new Error('Cloudflare Pages production slot does not bind ACCOUNTS to the provisioned dev D1');
  }
  const deploymentId = live.canonical_deployment?.id;
  if (!uuid.test(deploymentId ?? '')) {
    throw new Error('No verified canonical dev Pages deployment; use the separate first-deployment procedure');
  }
  const active = await get(`${projectPath}/deployments/${deploymentId}`);
  if (active?.id !== deploymentId || active.project_name !== project || active.environment !== 'production' ||
      active.d1_databases?.ACCOUNTS?.id !== id) {
    throw new Error('Canonical dev Pages deployment does not bind ACCOUNTS to the provisioned dev D1');
  }
  const remote = await get(`d1/database/${id}`);
  if (remote?.uuid !== id || remote?.name !== database) {
    throw new Error('Cloudflare D1 metadata does not match the provisioned dev D1');
  }
  log(`Verified ${project} deployment ${deploymentId}: ACCOUNTS -> ${database} (${id})`);

}

async function verifyDevActivity({ config, get, log = console.log }) {
  const dev = config?.env?.dev;
  const bindings = dev?.d1_databases?.filter(row => row.binding === 'ACTIVITY');
  const binding = bindings?.[0];
  if (dev?.name !== activityWorker || bindings?.length !== 1 ||
      dev.d1_databases.filter(row => row.database_name === 'ACTIVITY').length ||
      config.account_id !== undefined || dev.account_id !== undefined ||
      binding.database_name !== activityDatabase || binding.database_id !== activityId ||
      binding.migrations_dir !== 'activity-migrations' || binding.migrations_table !== undefined ||
      binding.migrations_pattern !== undefined || binding.database_internal_env !== undefined) {
    throw new Error('ACTIVITY must use the provisioned dev D1 and its default migration ledger');
  }

  const path = `workers/scripts/${activityWorker}`;
  // Match Wrangler deployments status: the API returns the current deployment first.
  const latest = (await get(`${path}/deployments`))?.deployments?.[0];
  const versions = latest?.versions;
  if (typeof latest?.id !== 'string' || !uuid.test(latest.id) || !Array.isArray(versions) || !versions.length ||
      versions.some(row => typeof row?.version_id !== 'string' || !uuid.test(row.version_id) ||
        !Number.isFinite(row.percentage) || row.percentage < 0 || row.percentage > 100) ||
      new Set(versions.map(row => row.version_id)).size !== versions.length ||
      Math.abs(versions.reduce((sum, row) => sum + row.percentage, 0) - 100) > 1e-8) {
    throw new Error('No verified active dev Activity Worker deployment');
  }
  for (const { version_id: versionId, percentage } of versions) {
    if (percentage === 0) continue;
    const version = await get(`${path}/versions/${versionId}`);
    const live = version?.resources?.bindings?.filter(row => row.name === 'ACTIVITY');
    if (version?.id !== versionId || live?.length !== 1 || live[0].type !== 'd1' || live[0].id !== activityId) {
      throw new Error('Active dev Activity Worker version does not bind ACTIVITY to the provisioned dev D1');
    }
  }
  const remote = await get(`d1/database/${activityId}`);
  if (remote?.uuid !== activityId || remote?.name !== activityDatabase) {
    throw new Error('Cloudflare D1 metadata does not match the provisioned dev Activity D1');
  }
  log(`Verified ${activityWorker} deployment ${latest.id}: ACTIVITY -> ${activityDatabase} (${activityId})`);
}

async function migrate({ required, query, apply, log = console.log }, label) {
  async function missing() {
    const ledger = await query("SELECT name FROM sqlite_schema WHERE type = 'table' AND name = 'd1_migrations'");
    const applied = ledger.length ? await query('SELECT name FROM d1_migrations') : [];
    return required.filter(name => !applied.some(row => row.name === name));
  }

  const pending = await missing();
  if (pending.length) {
    log(`Pending dev ${label} migrations: ${pending.join(', ')}`);
    await apply();
    const remaining = await missing();
    if (remaining.length) throw new Error(`Dev ${label} migrations still pending: ${remaining.join(', ')}`);
  }
  log(`Verified all ${required.length} ${label} migrations from the deployment checkout`);
}

function verifyRequired({ required }, label) {
  if (!required.length) throw new Error(`No ${label} migrations found in the source checkout`);
}

export async function prepareDevAccountsD1(accounts) {
  verifyRequired(accounts, 'account');
  await verifyDevAccounts(accounts);
  await migrate(accounts, 'account');
}

export async function prepareDevD1({ accounts, activity }) {
  verifyRequired(activity, 'activity');
  await verifyDevActivity(activity);
  await prepareDevAccountsD1(accounts);
  await migrate(activity, 'activity');
}

function migrationClient(directory, config, env, binding, migrations) {
  function wrangler(args, stdio) {
    return execFileSync('node', [
      'node_modules/wrangler/bin/wrangler.js', ...args, '--config', config, ...env, '--remote',
    ], { cwd: fileURLToPath(directory), encoding: 'utf8', stdio });
  }
  return {
    required: readdirSync(new URL(migrations, directory)).filter(name => name.endsWith('.sql')).sort(),
    query(sql) {
      const output = JSON.parse(wrangler(['d1', 'execute', binding, '--json', '--command', sql], ['ignore', 'pipe', 'inherit']));
      if (!Array.isArray(output) || output.length !== 1 || output[0]?.success !== true || !Array.isArray(output[0].results)) {
        throw new Error(`Could not verify dev ${binding} migration ledger`);
      }
      return output[0].results;
    },
    apply: () => wrangler(['d1', 'migrations', 'apply', binding], ['ignore', 'inherit', 'inherit']),
  };
}

async function main() {
  const { CLOUDFLARE_ACCOUNT_ID: accountId, CLOUDFLARE_API_TOKEN: token } = process.env;
  if (!/^[0-9a-f]{32}$/.test(accountId ?? '') || !token) throw new Error('Missing dev Cloudflare account or token');

  async function get(path) {
    const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${accountId}/${path}`, {
      headers: { Authorization: `Bearer ${token}` },
      redirect: 'error',
      signal: AbortSignal.timeout(30_000),
    });
    if (!response.ok) throw new Error(`Cloudflare ${path} lookup failed (HTTP ${response.status})`);
    const payload = await response.json();
    if (payload?.success !== true) throw new Error(`Cloudflare ${path} lookup did not succeed`);
    return payload.result;
  }

  const activityConfig = load(new URL('wrangler.activity.jsonc', worker));
  await prepareDevD1({
    accounts: {
      pages: load(new URL('wrangler.jsonc', site)),
      workers: [activityConfig.env?.dev, load(new URL('wrangler.mcp-auth.jsonc', worker)).env?.dev],
      get,
      ...migrationClient(site, 'wrangler.jsonc', [], 'ACCOUNTS', 'migrations/'),
    },
    activity: {
      config: activityConfig,
      get,
      ...migrationClient(worker, 'wrangler.activity.jsonc', ['--env', 'dev'], 'ACTIVITY', 'activity-migrations/'),
    },
  });
}

if (import.meta.main) await main();
