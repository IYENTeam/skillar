// Read-only gate for deploy.yml: stop before deploying when a D1 bound by the
// restored production config lacks a migration from this checkout.
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const identifier = /^[A-Za-z_][A-Za-z0-9_]*$/;

// A message that is safe to print: no Wrangler output or private identifiers.
class CheckError extends Error {}

function describe(error) {
  if (error instanceof CheckError) return error.message;
  if (error.code === 'ETIMEDOUT') return 'the query timed out';
  const output = `${error.stdout ?? ''}\n${error.stderr ?? ''}`;
  const code = output.match(/\[code: (\d+)\]|"code":\s*(\d+)/);
  const suffix = code ? ` (Cloudflare code ${code[1] ?? code[2]})` : '';
  if (/authentication|authorization|unauthorized|not authorized|permission|\b40[13]\b|\b(6003|6111|10000|7403|9109)\b/i.test(output)) {
    return `the token was rejected or lacks D1 permission${suffix}`;
  }
  if (/fetch failed|network|ENOTFOUND|ECONN|ETIMEDOUT|EAI_AGAIN|timed? ?out/i.test(output)) {
    return `the Cloudflare API could not be reached${suffix}`;
  }
  return `the query failed${suffix}`;
}

function wranglerRun(args, cwd) {
  return execFileSync('node', ['node_modules/wrangler/bin/wrangler.js', ...args], {
    cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60_000,
  });
}

function loadConfig(path) {
  try {
    const config = Bun.JSONC.parse(readFileSync(path, 'utf8'));
    if (!config || typeof config !== 'object') throw new Error();
    return config;
  } catch {
    throw new CheckError('the restored deployment configuration could not be read');
  }
}

function requiredMigrations(directory) {
  let files;
  try {
    files = readdirSync(directory).filter(name => name.endsWith('.sql')).sort();
  } catch {
    throw new CheckError('the migrations folder could not be read');
  }
  if (!files.length) throw new CheckError('the migrations folder has no .sql files');
  return files;
}

function query(run, cwd, config, env, binding, sql) {
  const output = run(['d1', 'execute', binding, '--remote', '--json', '--command', sql,
    '--config', config, ...env], cwd);
  let parsed;
  try {
    parsed = JSON.parse(output);
  } catch {
    throw new CheckError('the query response was not JSON');
  }
  const [result] = Array.isArray(parsed) && parsed.length === 1 ? parsed : [];
  if (result?.success !== true || !Array.isArray(result.results) ||
      result.results.some(row => typeof row?.name !== 'string')) {
    throw new CheckError('the query response had an unexpected shape');
  }
  return result.results.map(row => row.name);
}

export function checkMigrations({ target, root, run = wranglerRun, log = console.log }) {
  if (!identifier.test(target?.replaceAll('-', '_') ?? '')) throw new CheckError('unknown deployment target');
  const pages = target === 'pages';
  const cwd = join(root, pages ? 'site' : 'worker');
  const file = pages ? 'wrangler.jsonc' : `wrangler.${target}.production.jsonc`;
  const config = loadConfig(join(cwd, file));
  // A production-branch Pages deploy applies env.production when it exists.
  const production = pages ? config.env?.production : undefined;
  const env = production ? ['--env', 'production'] : [];
  const databases = (production ?? config).d1_databases ?? [];
  if (!Array.isArray(databases)) throw new CheckError('d1_databases is not a list');
  if (!databases.length) {
    log(`No D1 binding for ${target}; migration check skipped.`);
    return true;
  }

  let passed = true;
  for (const database of databases) {
    const binding = identifier.test(database?.binding ?? '') ? database.binding : '(invalid binding)';
    try {
      const table = database?.migrations_table ?? 'd1_migrations';
      if (binding !== database?.binding || !identifier.test(table)) {
        throw new CheckError('the D1 binding configuration is invalid');
      }
      if (database.migrations_pattern !== undefined) {
        throw new CheckError('migrations_pattern is not supported by this check');
      }
      const required = requiredMigrations(resolve(dirname(join(cwd, file)), database.migrations_dir ?? 'migrations'));
      const select = sql => query(run, cwd, file, env, binding, sql);
      // No ledger table means nothing was applied. Never create it here.
      const ledger = select(`SELECT name FROM sqlite_schema WHERE type = 'table' AND name = '${table}'`);
      const applied = new Set(ledger.length ? select(`SELECT name FROM ${table}`) : []);
      const missing = required.filter(name => !applied.has(name));
      if (missing.length) {
        passed = false;
        log(`${binding}: unapplied migrations: ${missing.join(', ')}`);
      } else {
        log(`${binding}: all ${required.length} migrations are applied.`);
      }
    } catch (error) {
      passed = false;
      log(`${binding}: could not verify migrations: ${describe(error)}.`);
    }
  }
  return passed;
}

if (import.meta.main) {
  try {
    const root = fileURLToPath(new URL('../', import.meta.url));
    if (!checkMigrations({ target: process.env.TARGET, root })) {
      console.error('Not deploying. This check does not apply migrations.');
      process.exitCode = 1;
    }
  } catch (error) {
    console.error(`Not deploying: ${describe(error)}.`);
    process.exitCode = 1;
  }
}
