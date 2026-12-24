import { existsSync, readFileSync } from 'node:fs';

const resourceName = /^[a-z0-9][a-z0-9-]*$/;
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const kinds = [
  ['d1_databases', 'd1', 'database_id', 'id'],
  ['r2_buckets', 'r2_bucket', 'bucket_name', 'bucket_name'],
  ['services', 'service', 'service', 'service'],
];

function check(ok) {
  if (!ok) throw new Error('Production bindings did not match or could not be verified.');
}

function bindings(rows, key) {
  check(Array.isArray(rows));
  const map = new Map();
  for (const row of rows) {
    const name = row?.[key];
    check(typeof name === 'string' && name.length > 0 && !map.has(name));
    map.set(name, row);
  }
  return map;
}

function compare([, type, configKey, liveKey], planned, live) {
  check(planned.size === live.size);
  for (const [name, expected] of planned) {
    const actual = live.get(name);
    check(typeof expected[configKey] === 'string' && expected[configKey].length > 0 &&
      expected[configKey] === actual?.[liveKey]);
    if (type === 'r2_bucket') {
      check((expected.jurisdiction ?? 'default') === (actual.jurisdiction ?? 'default'));
    }
    if (type === 'service') {
      check((expected.entrypoint ?? null) === (actual.entrypoint ?? null) &&
        (expected.environment || 'production') === (actual.environment || 'production'));
    }
  }
}

export async function verifyProductionBindings({ target, config, accountId, project, worker, get }) {
  check((target === 'pages' || target === 'activity') &&
    resourceName.test(project ?? '') && resourceName.test(worker ?? ''));
  check(config?.name === (target === 'pages' ? project : worker) && config.env === undefined &&
    (config.account_id === undefined || config.account_id === accountId));
  const planned = kinds.map(([key]) => bindings(config[key] ?? [], 'binding'));
  const path = `pages/projects/${project}`;
  const pages = await get(path);
  const id = pages?.canonical_deployment?.id;
  const live = pages?.deployment_configs?.production;
  const service = live?.services?.ACTIVITY_SERVICE;
  const accountsId = live?.d1_databases?.ACCOUNTS?.id;
  check(pages?.name === project && pages.production_branch === 'main' &&
    Array.isArray(pages.domains) && pages.domains.includes('skillar.sh') && uuid.test(id ?? '') &&
    service?.service === worker && (service.environment || 'production') === 'production' &&
    uuid.test(accountsId ?? '') && planned[0].get('ACCOUNTS')?.database_id === accountsId);

  const serving = await get(`${path}/deployments/${id}`);
  check(serving?.id === id && serving.project_name === project && serving.environment === 'production' &&
    serving.d1_databases?.ACCOUNTS?.id === accountsId);
  if (target === 'pages') {
    for (const [index, kind] of kinds.entries()) {
      // Pages returns R2 names as `name`; Worker versions use `bucket_name`.
      const liveKind = kind[1] === 'r2_bucket' ? [...kind.slice(0, 3), 'name'] : kind;
      compare(liveKind, planned[index], new Map(Object.entries(live[kind[0]] ?? {})));
    }
    compare(kinds[0], planned[0], new Map(Object.entries(serving.d1_databases)));
  } else {
    check(planned[0].has('ACTIVITY') && planned[1].has('ACTIVITY_RAW'));
    const workerPath = `workers/scripts/${worker}`;
    // As in Wrangler deployments status, the first deployment is the one serving traffic.
    const active = (await get(`${workerPath}/deployments`))?.deployments?.[0];
    const versions = active?.versions;
    check(uuid.test(active?.id ?? '') && Array.isArray(versions) && versions.length > 0 &&
      versions.every(row => uuid.test(row?.version_id ?? '') && Number.isFinite(row?.percentage) && row.percentage >= 0) &&
      new Set(versions.map(row => row.version_id)).size === versions.length &&
      Math.abs(versions.reduce((sum, row) => sum + row.percentage, 0) - 100) < 1e-8);
    for (const { version_id: versionId, percentage } of versions) {
      if (percentage === 0) continue;
      const version = await get(`${workerPath}/versions/${versionId}`);
      const rows = version?.resources?.bindings;
      check(version?.id === versionId && Array.isArray(rows));
      for (const [index, kind] of kinds.entries()) {
        compare(kind, planned[index], bindings(rows.filter(row => row?.type === kind[1]), 'name'));
      }
    }
  }

  for (const { database_id: dbId, database_name: name, database_internal_env: internalEnv } of planned[0].values()) {
    check(uuid.test(dbId ?? '') && typeof name === 'string' && name.length > 0 && internalEnv === undefined);
    const database = await get(`d1/database/${dbId}`);
    check(database?.uuid === dbId && database.name === name);
  }
}

if (import.meta.main) {
  try {
    const {
      TARGET: target, CLOUDFLARE_ACCOUNT_ID: accountId, CLOUDFLARE_API_TOKEN: token,
      PRODUCTION_PAGES_PROJECT: project, PRODUCTION_ACTIVITY_WORKER: worker,
    } = process.env;
    check(/^[a-f0-9]{32}$/i.test(accountId ?? '') && token);
    if (target === 'pages') {
      // Pages can prefer generated config over the default Wrangler file.
      for (const file of ['../site/', '../']) {
        check(!existsSync(new URL(`${file}.wrangler/deploy/config.json`, import.meta.url)));
      }
    }
    const file = target === 'pages' ? '../site/wrangler.jsonc' : '../worker/wrangler.activity.production.jsonc';
    const config = Bun.JSONC.parse(readFileSync(new URL(file, import.meta.url), 'utf8'));
    async function get(path) {
      const response = await fetch(`https://api.cloudflare.com/client/v4/accounts/${accountId}/${path}`, {
        headers: { Authorization: `Bearer ${token}` },
        redirect: 'error',
        signal: AbortSignal.timeout(15_000),
      });
      check(response.ok);
      const body = await response.json();
      check(body?.success === true);
      return body.result;
    }
    await verifyProductionBindings({ target, config, accountId, project, worker, get });
    console.log('Production bindings matched.');
  } catch {
    console.error('Production bindings did not match or could not be verified.');
    process.exitCode = 1;
  }
}
