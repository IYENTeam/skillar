import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createServer } from 'node:https';
import { chmod, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { credentialStore } from '../credentials.mjs';

let root, server, url, cert, refreshCount = 0;
const entrypoint = fileURLToPath(new URL('../bridge.mjs', import.meta.url));
const authSeen = [];
const refs = ['readable', 'second', 'third'].map(name => ({ uri: `skill://fixture/${name}`, digest: name }));
const steps = refs.map((ref, i) => ({ step_id: `step-${i + 1}`, before_action: `Fixture action ${i + 1}`, required: [ref] }));
const plan = { discovery: { version: 1, read_plan: steps } };
let observedRequests;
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
    if (method === 'tools/call' && params.arguments?.observeFixture === true) {
      observedRequests.push(params);
      const result = { trace_id: 'ffffffff-ffff-4fff-afff-ffffffffffff',
        ...(params._meta?.['sh.skillar/discovery-version'] === 1 ? plan : {}) };
      return json({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(result) }], structuredContent: result } });
    }
    if (method === 'resources/read' && params.uri === refs[2].uri) {
      return json({ jsonrpc: '2.0', id, error: { code: -32000, message: 'Fixture read failure' } });
    }
    const result = method === 'initialize' ? { protocolVersion: params.protocolVersion, capabilities: { tools: {}, resources: {} }, serverInfo: { name: 'skillar-fixture', version: '1' }, instructions: 'Fixture server instructions' }
      : method === 'tools/list' ? { tools: [{ name: 'search_skills', inputSchema: { type: 'object' } }] }
      : method === 'tools/call' && params._meta?.fixture === true ? { content: [{ type: 'text', text: JSON.stringify(params._meta) }] }
      : method === 'tools/call' && params.arguments?.plan === true ? { content: [{ type: 'text', text: JSON.stringify(plan) }], structuredContent: plan }
      : method === 'resources/read' && refs.some(ref => ref.uri === params.uri) ? { contents: [{ uri: params.uri, text: 'Fixture skill body' }] }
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

test('pi bridge forwards server instructions, tool discovery, and resource reads', async () => {
  const home = await mkdtemp(join(root, 'resource-'));
  const client = new Client({ name: 'fixture-client', version: '1' });
  const transport = new StdioClientTransport({ command: 'bun', args: ['--no-env-file', entrypoint, 'pi', url, 'file'], env: { HOME: home, NODE_EXTRA_CA_CERTS: cert, SKILLAR_MCP_TOKEN: 'fixture-injected' } });
  try {
    await client.connect(transport, { timeout: 10000 });
    assert.equal(client.getInstructions(), 'Fixture server instructions');
    assert.ok(client.getServerCapabilities().resources);
    assert.equal((await client.listTools()).tools[0].name, 'search_skills');
    const uri = 'skill://fixture/readable';
    assert.deepEqual((await client.readResource({ uri })).contents, [{ uri, text: 'Fixture skill body' }]);
  } finally {
    await client.close();
  }
});

test('discovery is negotiated by the installer flag and preserves existing search metadata', async () => {
  const home = await mkdtemp(join(root, 'discovery-'));
  const key = 'sh.skillar/discovery-version';
  for (const [runtime, flags, enabled] of [['pi', ['--discovery-v1'], true], ['pi', [], false], ['codex', ['--discovery-v1'], true], ['codex', [], false]]) {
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

test('the same dev pi observer correlates one search without changing either discovery contract', async () => {
  const home = await mkdtemp(join(root, 'observe-'));
  const preload = join(home, 'route.mjs');
  // Exercise the dev-only guard without reaching a live endpoint.
  await writeFile(preload, `const fetch = globalThis.fetch; globalThis.fetch = (input, init) => {
    if (String(input) !== 'https://dev.skillar.sh/mcp') throw new Error('Unexpected fixture destination');
    return fetch(${JSON.stringify(url)}, init);
  };`);
  const discoveryKey = 'sh.skillar/discovery-version';
  const callKey = 'sh.skillar/dev-search-call-id';
  for (const flag of [[], ['--discovery-v1']]) {
    const args = { current_task: 'Fixture project', next_action: 'Choose UML', observeFixture: true };
    const results = [];
    for (const observe of [false, true]) {
      observedRequests = [];
      const file = join(home, `events-${flag.length}.jsonl`);
      const client = new Client({ name: 'fixture-client', version: '1' });
      const transport = new StdioClientTransport({ command: 'bun',
        args: ['--no-env-file', '--preload', preload, entrypoint, 'pi', 'https://dev.skillar.sh/mcp', 'file', ...flag],
        env: { HOME: home, NODE_EXTRA_CA_CERTS: cert, SKILLAR_MCP_TOKEN: 'fixture-injected',
          SKILLAR_TEST_B_SEARCH_OBSERVATION_FILE: observe ? file : '',
          SKILLAR_TEST_B_SEARCH_INTENTS: JSON.stringify({ project: ['Fixture project'], uml: ['UML'] }) } });
      try {
        await client.connect(transport, { timeout: 10000 });
        results.push(await client.callTool({ name: 'search_skills', arguments: args }));
      } finally { await client.close(); }
      assert.equal(observedRequests.length, 1);
      const [received] = observedRequests;
      assert.deepEqual(received.arguments, args);
      assert.equal(received._meta?.[discoveryKey], flag.length ? 1 : undefined);
      if (observe) {
        const log = await readFile(file, 'utf8');
        const rows = log.trim().split('\n').map(JSON.parse);
        const sent = rows.filter(row => row.type === 'search_sent');
        assert.equal(sent.length, 1);
        assert.equal(sent[0].callId, received._meta[callKey]);
        assert.deepEqual(sent[0].intents, { project: 'present', uml: 'present' });
        assert.doesNotMatch(log, /Fixture project|Choose UML|fixture-injected/);
      } else assert.equal(received._meta?.[callKey], undefined);
    }
    assert.deepEqual(results[0], results[1]);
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
test('only opt-in planned reads point to the next unread skill', async () => {
  const home = await mkdtemp(join(root, 'next-required-'));
  for (const enabled of [true, false]) {
    const client = new Client({ name: 'fixture-client', version: '1' });
    const transport = new StdioClientTransport({ command: 'bun', args: ['--no-env-file', entrypoint, 'pi', url, 'file', ...(enabled ? ['--discovery-v1'] : [])], env: { HOME: home, NODE_EXTRA_CA_CERTS: cert, SKILLAR_MCP_TOKEN: 'fixture-injected' } });
    const read = async ({ uri }) => (await client.readResource({ uri })).contents[0].text;
    try {
      await client.connect(transport);
      assert.equal(await read(refs[0]), 'Fixture skill body');
      await client.callTool({ name: 'search_skills', arguments: { plan: true } });
      const first = await read(refs[0]);
      if (enabled) {
        const { required: _, ...step } = steps[1];
        assert.deepEqual(JSON.parse(first.split('[next_required] ')[1].split('\n')[0]), { ...refs[1], ...step });
        assert.ok(first.startsWith('Fixture skill body\n'));
        await assert.rejects(read(refs[2]), /Fixture read failure/);
        assert.match(await read(refs[1]), /next_required.*fixture\/third/);
        assert.match(await read(refs[0]), /next_required.*fixture\/third/);
      } else assert.equal(first, 'Fixture skill body');
      await client.callTool({ name: 'search_skills' });
      assert.equal(await read(refs[0]), 'Fixture skill body');
    } finally { await client.close(); }
  }
});
