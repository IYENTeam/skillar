import { readFileSync } from 'node:fs';

const workers = {
  mcp: 'skillar-dev-mcp-worker',
  'mcp-auth': 'skillar-dev-auth-worker',
  activity: 'skillar-dev-activity-worker',
};
const targets = {
  d1_databases: { ACCOUNTS: 'skillar-dev-accounts-d1', ACTIVITY: 'skillar-dev-activity-d1' },
  r2_buckets: { PUBLIC_SKILLS_BUCKET: 'skillar-dev-skills-r2', ACTIVITY_RAW: 'skillar-dev-activity-raw-r2' },
  services: { MCP_AUTH: workers['mcp-auth'], ACTIVITY_SERVICE: workers.activity },
  workflows: { REPORT_FLOW: 'skillar-dev-report-flow-wf' },
};
const targetFields = { d1_databases: 'database_name', r2_buckets: 'bucket_name', services: 'service', workflows: 'name' };

function shape(config) {
  const names = (rows, field) => (rows ?? []).map(row => row[field]).sort();
  return {
    vars: Object.keys(config.vars ?? {}).sort(),
    d1_databases: names(config.d1_databases, 'binding'),
    r2_buckets: names(config.r2_buckets, 'binding'),
    kv_namespaces: names(config.kv_namespaces, 'binding'),
    services: names(config.services, 'binding'),
    workflows: names(config.workflows, 'binding'),
    ratelimits: names(config.ratelimits, 'name'),
    durable_objects: (config.durable_objects?.bindings ?? [])
      .map(row => `${row.name}:${row.class_name}`).sort(),
  };
}

const configs = Object.entries(workers).map(([suffix, name]) => {
  const source = new URL(`../worker/wrangler.${suffix}.jsonc`, import.meta.url);
  return { suffix, name, config: Bun.JSONC.parse(readFileSync(source, 'utf8')) };
});
const errors = [];
const defaultIds = new Set(configs.flatMap(({ config }) => [
  ...(config.d1_databases ?? []).map(row => row.database_id),
  ...(config.kv_namespaces ?? []).map(row => row.id),
]));
const d1Ids = new Map();
for (const { suffix, name, config } of configs) {
  const dev = config.env?.dev;
  const fail = message => errors.push(`${suffix}: ${message}`);
  if (suffix === 'activity' || suffix === 'mcp-auth') {
    for (const env of ['dev', 'prod']) {
      const crons = config.env?.[env]?.triggers?.crons;
      const expected = suffix === 'activity' ? ['*/2 * * * *'] : [];
      if (JSON.stringify(crons) !== JSON.stringify(expected)) {
        fail(`env.${env} must explicitly set triggers.crons to ${JSON.stringify(expected)}`);
      }
    }
  }
  if (!dev) {
    fail('missing env.dev');
    continue;
  }
  if (dev.name !== name || dev.workers_dev !== false || dev.preview_urls !== false || dev.routes?.length !== 0) {
    fail('incorrect worker name or routes enabled in static dev configuration');
  }
  const baseShape = shape(config);
  const packPreview = 'MCP_PACK_RECOMMENDATION_PREVIEW';
  if (suffix === 'mcp') {
    baseShape.vars = [...baseShape.vars, packPreview].sort();
    if (dev.vars?.[packPreview] !== '1') fail('dev MCP must enable recommendation preview');
    if (config.vars?.[packPreview] !== undefined || config.env?.prod?.vars?.[packPreview] !== undefined) {
      fail('only dev may enable MCP pack recommendation preview');
    }
  }
  const diagnostics = 'MCP_SEARCH_PROVIDER_DIAGNOSTICS';
  if (suffix === 'activity') {
    baseShape.vars = [...baseShape.vars, diagnostics].sort();
    if (dev.vars?.[diagnostics] !== '1') fail('dev Activity must enable MCP search diagnostics');
  }
  if (config.vars?.[diagnostics] !== undefined || config.env?.prod?.vars?.[diagnostics] !== undefined ||
      (suffix !== 'activity' && dev.vars?.[diagnostics] !== undefined)) {
    fail('only dev Activity may enable MCP search diagnostics');
  }
  const allowUnpublished = 'ALLOW_UNPUBLISHED_PUBLIC_CATALOG';
  if (suffix === 'activity') {
    baseShape.vars = [...new Set([...baseShape.vars, 'PUBLIC_ORIGIN', allowUnpublished])].sort();
    for (const env of ['dev', 'prod']) {
      if (config.env?.[env]?.vars?.[allowUnpublished] !== 'true') {
        fail(`env.${env} Activity must allow an unpublished public catalog`);
      }
    }
  }
  if (config.vars?.[allowUnpublished] !== undefined || (suffix !== 'activity' &&
      (dev.vars?.[allowUnpublished] !== undefined || config.env?.prod?.vars?.[allowUnpublished] !== undefined))) {
    fail('only env.dev and env.prod Activity may allow an unpublished public catalog');
  }
  for (const [kind, names] of Object.entries(shape(dev))) {
    if (JSON.stringify(names) !== JSON.stringify(baseShape[kind])) fail(`${kind} binding/vars parity mismatch`);
  }
  for (const [kind, expected] of Object.entries(targets)) {
    for (const row of dev[kind] ?? []) {
      if (!Object.hasOwn(expected, row.binding) || row[targetFields[kind]] !== expected[row.binding]) {
        fail(`${kind}.${row.binding} does not target its v3 dev resource`);
      }
    }
  }
  for (const row of dev.d1_databases ?? []) {
    if (!row.database_id || defaultIds.has(row.database_id)) fail(`${row.binding} lacks a distinct dev D1 ID`);
    if (d1Ids.has(row.binding) && d1Ids.get(row.binding) !== row.database_id) fail(`${row.binding} has inconsistent dev D1 IDs`);
    if ([...d1Ids].some(([binding, id]) => binding !== row.binding && id === row.database_id)) fail(`${row.binding} shares a dev D1 ID with another binding`);
    d1Ids.set(row.binding, row.database_id);
  }
  for (const row of dev.kv_namespaces ?? []) {
    if (!row.id || defaultIds.has(row.id)) fail(`${row.binding} lacks a distinct dev KV ID`);
  }
  if (dev.vars?.PUBLIC_ORIGIN !== 'https://dev.skillar.sh') {
    fail('PUBLIC_ORIGIN must be set to https://dev.skillar.sh');
  }
}

if (errors.length) {
  console.error(errors.join('\n'));
  process.exitCode = 1;
} else {
  console.log('Static dev Worker config parity passed (live bindings not checked).');
}
