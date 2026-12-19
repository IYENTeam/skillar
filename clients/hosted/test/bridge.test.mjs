import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:https';
import { chmod, mkdtemp, readFile, readdir, rm, stat, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { credentialStore } from '../credentials.mjs';

let root, server, url, cert, refreshCount = 0;
const entrypoint = fileURLToPath(new URL('../bridge.mjs', import.meta.url));
const authSeen = [];
before(async () => {
  root = await mkdtemp(join(tmpdir(), 'skillar-hosted-test-'));
  cert = join(root, 'cert.pem');
  const key = join(root, 'key.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '1', '-subj', '/CN=127.0.0.1', '-addext', 'subjectAltName=IP:127.0.0.1'], { stdio: 'ignore' });
  server = createServer({ key: await readFile(key), cert: await readFile(cert) }, async (req, res) => {
    const json = (body, status = 200) => res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
    const origin = new URL(url).origin;
    if (req.url === '/.well-known/oauth-protected-resource/mcp') return json({ resource: url, authorization_servers: [origin] });
    if (req.url === '/.well-known/oauth-authorization-server') return json({ issuer: origin, authorization_endpoint: `${origin}/authorize`, token_endpoint: `${origin}/token`, response_types_supported: ['code'], token_endpoint_auth_methods_supported: ['none'] });
    if (req.url === '/token') {
      let form = '';
      for await (const chunk of req) form += chunk;
      const params = new URLSearchParams(form);
      if (params.get('refresh_token') !== 'fixture-refresh' || params.get('client_id') !== 'fixture-client') return json({ error: 'invalid_grant' }, 400);
      refreshCount++;
      return json({ access_token: 'fixture-renewed', token_type: 'Bearer', refresh_token: 'fixture-next' });
    }
    if (req.method !== 'POST') return res.writeHead(405).end();
    authSeen.push(req.headers.authorization);
    if (!['Bearer fixture-file', 'Bearer fixture-injected', 'Bearer fixture-renewed'].includes(req.headers.authorization)) {
      return res.writeHead(401, { 'WWW-Authenticate': `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"` }).end();
    }
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const { id, method, params } = JSON.parse(raw);
    if (id === undefined) return res.writeHead(202).end();
    const result = method === 'initialize' ? { protocolVersion: params.protocolVersion, capabilities: { tools: {}, resources: {} }, serverInfo: { name: 'skillar-fixture', version: '1' } }
      : method === 'tools/list' ? { tools: [{ name: 'search_skills', inputSchema: { type: 'object' } }] }
      : method === 'tools/call' && params._meta?.fixture === true ? { content: [{ type: 'text', text: JSON.stringify(params._meta) }] }
      : method === 'resources/read' && params.uri === 'skill://fixture/readable' ? { contents: [{ uri: params.uri, text: 'Fixture skill body' }] }
      : { content: [{ type: 'text', text: req.headers.authorization === 'Bearer fixture-injected' ? 'injected' : 'stored' }] };
    json({ jsonrpc: '2.0', id, result });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  url = `https://127.0.0.1:${server.address().port}/mcp`;
});
after(async () => { server?.closeAllConnections(); server?.close(); if (root) await rm(root, { recursive: true, force: true }); });

async function invoke(home, token, backend = 'file', runtime = 'codex') {
  const client = new Client({ name: 'fixture-client', version: '1' });
  const transport = new StdioClientTransport({ command: 'bun', args: ['--no-env-file', entrypoint, runtime, url, backend], env: { HOME: home, NODE_EXTRA_CA_CERTS: cert, SKILLAR_MCP_TOKEN: token }, stderr: 'pipe' });
  let stderr = '';
  transport.stderr.on('data', data => { stderr += data; });
  try {
    await client.connect(transport, { timeout: 10000 });
    return (await client.callTool({ name: 'search_skills' })).content[0].text;
  } finally {
    await client.close();
    assert.doesNotMatch(stderr, /fixture-(file|injected|refresh|expired|renewed)/);
  }
}

test('0600 file fallback, injected priority, and separate recovery paths', async () => {
  const home = await mkdtemp(join(root, 'home-'));
  const store = credentialStore(url, 'file', 'codex', home);
  await assert.rejects(invoke(home, ''), /No Skillar credentials/);
  assert.equal(await invoke(home, 'fixture-injected'), 'injected');
  assert.ok(!(await readdir(home)).includes('.skillar-mcp'));
  await store.write({ tokens: { access_token: 'fixture-file' } });
  assert.equal((await stat(store.path)).mode & 0o777, 0o600);
  assert.equal((await stat(join(home, '.skillar-mcp'))).mode & 0o777, 0o700);
  const before = await readFile(store.path, 'utf8');
  assert.equal(await invoke(home, ' '), 'stored');
  assert.equal(await invoke(home, 'fixture-injected'), 'injected');
  const count = authSeen.length;
  await assert.rejects(invoke(home, 'fixture-expired'), /rejected the injected token/);
  assert.deepEqual(authSeen.slice(count), ['Bearer fixture-expired']);
  assert.equal(await readFile(store.path, 'utf8'), before);
  await chmod(store.path, 0o644);
  await assert.rejects(invoke(home, ''), /Cannot access .*mode 0600/);
  assert.equal(await invoke(home, 'fixture-injected'), 'injected');
  await chmod(store.path, 0o600);
  await store.write({ tokens: { access_token: 'fixture-expired' } });
  await assert.rejects(invoke(home, ''), /session expired/);
  if (process.platform !== 'darwin') await assert.rejects(invoke(home, '', 'keychain'), /Keychain storage requires macOS/);
});

test('pi bridge forwards tool discovery and resource reads', async () => {
  const home = await mkdtemp(join(root, 'resource-'));
  const client = new Client({ name: 'fixture-client', version: '1' });
  const transport = new StdioClientTransport({ command: 'bun', args: ['--no-env-file', entrypoint, 'pi', url, 'file'], env: { HOME: home, NODE_EXTRA_CA_CERTS: cert, SKILLAR_MCP_TOKEN: 'fixture-injected' } });
  try {
    await client.connect(transport, { timeout: 10000 });
    assert.ok(client.getServerCapabilities().resources);
    assert.equal((await client.listTools()).tools[0].name, 'search_skills');
    const uri = 'skill://fixture/readable';
    assert.deepEqual((await client.readResource({ uri })).contents, [{ uri, text: 'Fixture skill body' }]);
  } finally {
    await client.close();
  }
});

test('discovery is opt-in, pi-only, and preserves existing search metadata', async () => {
  const home = await mkdtemp(join(root, 'discovery-'));
  const key = 'sh.skillar/discovery-version';
  for (const [runtime, flags, enabled] of [['pi', ['--discovery-v1'], true], ['pi', [], false], ['codex', ['--discovery-v1'], false]]) {
    const client = new Client({ name: 'fixture-client', version: '1' });
    const transport = new StdioClientTransport({ command: 'bun', args: ['--no-env-file', entrypoint, runtime, url, 'file', ...flags], env: { HOME: home, NODE_EXTRA_CA_CERTS: cert, SKILLAR_MCP_TOKEN: 'fixture-injected' } });
    try {
      await client.connect(transport, { timeout: 10000 });
      for (const name of ['search_skills', 'load_pack']) {
        const result = await client.callTool({ name, _meta: { fixture: true } });
        assert.deepEqual(JSON.parse(result.content[0].text), enabled && name === 'search_skills' ? { fixture: true, [key]: 1 } : { fixture: true });
      }
    } finally {
      await client.close();
    }
  }
});

test('OAuth refresh persists the replacement for a fresh process', async () => {
  const home = await mkdtemp(join(root, 'refresh-'));
  const store = credentialStore(url, 'file', 'pi', home);
  const issuer = new URL(url).origin;
  await store.write({ redirectUrl: 'http://127.0.0.1:12345/callback', client: { client_id: 'fixture-client', issuer }, tokens: { access_token: 'fixture-expired', refresh_token: 'fixture-refresh', token_type: 'Bearer', issuer } });
  assert.equal(await invoke(home, '', 'file', 'pi'), 'stored');
  assert.equal((await store.read()).tokens.refresh_token, 'fixture-next');
  assert.equal(await invoke(home, '', 'file', 'pi'), 'stored');
  assert.equal(refreshCount, 1);
});

test('rejects a symlink at the credential path', async () => {
  const home = await mkdtemp(join(root, 'symlink-'));
  const store = credentialStore(url, 'file', 'pi', home);
  await store.write({ tokens: { access_token: 'fixture-file' } });
  await rm(store.path);
  await symlink(cert, store.path);
  await assert.rejects(store.read(), /replace symlinks/);
  await assert.rejects(store.write({ tokens: { access_token: 'other' } }), /replace symlinks/);
});
