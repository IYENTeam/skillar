import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const project = 'skillar-dev-web-pages';
const database = 'skillar-dev-accounts-d1';
const id = '929dc823-b362-4f94-94c9-4587d7d64394';
const site = new URL('../site/', import.meta.url);
const load = url => Bun.JSONC.parse(readFileSync(url, 'utf8'));

function verifyBinding(config) {
  const bindings = config?.d1_databases?.filter(row => row.binding === 'ACCOUNTS');
  if (bindings?.length !== 1 || bindings[0].database_id !== id || bindings[0].database_name !== database) {
    throw new Error('ACCOUNTS must target the provisioned dev D1 name and ID');
  }
  return bindings[0];
}

export async function prepareDevAccountsD1({ pages, workers, required, get, query, apply, log = console.log }) {
  const binding = verifyBinding(pages);
  if (pages.name !== project || pages.d1_databases.length !== 1 ||
      pages.account_id !== undefined || pages.env !== undefined ||
      binding.migrations_dir !== 'migrations' || binding.migrations_table !== undefined ||
      binding.migrations_pattern !== undefined || binding.database_internal_env !== undefined) {
    throw new Error('Use the dev Pages config and its default D1 migration ledger');
  }
  workers.forEach(verifyBinding);
  if (!required.length) throw new Error('No account migrations found in the source checkout');

  const projectPath = `pages/projects/${project}`;
  const live = await get(projectPath);
  if (live?.name !== project || live.production_branch !== 'main' ||
      live.deployment_configs?.production?.d1_databases?.ACCOUNTS?.id !== id) {
    throw new Error('Cloudflare Pages production slot does not bind ACCOUNTS to the provisioned dev D1');
  }
  const deploymentId = live.canonical_deployment?.id;
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(deploymentId ?? '')) {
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

  async function missing() {
    const ledger = await query("SELECT name FROM sqlite_schema WHERE type = 'table' AND name = 'd1_migrations'");
    const applied = ledger.length ? await query('SELECT name FROM d1_migrations') : [];
    return required.filter(name => !applied.some(row => row.name === name));
  }

  const pending = await missing();
  if (pending.length) {
    log(`Pending dev account migrations: ${pending.join(', ')}`);
    await apply();
    const remaining = await missing();
    if (remaining.length) throw new Error(`Dev account migrations still pending: ${remaining.join(', ')}`);
  }
  log(`Verified all ${required.length} account migrations from the deployment checkout`);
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

  function wrangler(args, stdio) {
    return execFileSync('node', [
      'node_modules/wrangler/bin/wrangler.js', ...args, '--config', 'wrangler.jsonc', '--remote',
    ], { cwd: fileURLToPath(site), encoding: 'utf8', stdio });
  }

  await prepareDevAccountsD1({
    pages: load(new URL('wrangler.jsonc', site)),
    workers: ['activity', 'mcp-auth'].map(name => load(new URL(`../worker/wrangler.${name}.jsonc`, import.meta.url)).env?.dev),
    required: readdirSync(new URL('migrations/', site)).filter(name => name.endsWith('.sql')).sort(),
    get,
    query(sql) {
      const output = JSON.parse(wrangler(['d1', 'execute', 'ACCOUNTS', '--json', '--command', sql], ['ignore', 'pipe', 'inherit']));
      if (!Array.isArray(output) || output.length !== 1 || output[0]?.success !== true || !Array.isArray(output[0].results)) {
        throw new Error('Could not verify dev account migration ledger');
      }
      return output[0].results;
    },
    apply: () => wrangler(['d1', 'migrations', 'apply', 'ACCOUNTS'], ['ignore', 'inherit', 'inherit']),
  });
}

if (import.meta.main) await main();
