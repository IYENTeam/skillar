import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const login = fileURLToPath(new URL('../login.mjs', import.meta.url));

test('browser login rejects non-TTY execution before opening a session', async t => {
  const home = await mkdtemp(join(tmpdir(), 'skillar-login-'));
  t.after(() => rm(home, { recursive: true, force: true }));
  for (const runtime of ['pi', 'codex']) {
    const result = spawnSync('bun', ['--no-env-file', login, runtime], {
      env: { ...process.env, HOME: home, SKILLAR_MCP_TOKEN: '', SKILLAR_MCP_URL: 'http://invalid.example/mcp' },
      encoding: 'utf8', timeout: 3000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /requires a TTY.*SKILLAR_MCP_TOKEN.*0600/);
    assert.doesNotMatch(result.stderr, /Open this link/);
  }
  assert.ok(!(await readdir(home)).includes('.skillar-mcp'));
});
