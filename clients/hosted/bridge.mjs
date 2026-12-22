import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { endpoint } from '../runtime-install.mjs';
import { credentialStore, injected, tokenEnv } from './credentials.mjs';
import { refreshSession, sameOriginFetch } from './oauth.mjs';
import { createNextRequired } from './next-required.mjs';
import { createSearchObservation } from './search-observation.mjs';

const [runtime, url, backend, contract] = process.argv.slice(2);
const discovery = runtime === 'pi' && contract === '--discovery-v1';
const recovery = `Run bun clients/hosted/login.mjs ${runtime} --store ${backend} or replace ${tokenEnv}.`;

async function bridge() {
  if (!['codex', 'pi'].includes(runtime) || !['file', 'keychain'].includes(backend)) throw new Error('Invalid Skillar runtime registration. Reinstall Skillar.');
  const destination = endpoint({ SKILLAR_MCP_URL: url });
  const store = credentialStore(destination, backend, runtime);
  const override = injected();
  const send = sameOriginFetch(destination);
  const observation = discovery ? createSearchObservation({ runtime, destination,
    file: process.env.SKILLAR_TEST_B_SEARCH_OBSERVATION_FILE,
    intentConfig: process.env.SKILLAR_TEST_B_SEARCH_INTENTS }) : undefined;
  let record, refreshing;
  const local = new StdioServerTransport();
  const remote = new StreamableHTTPClientTransport(new URL(destination), {
    async fetch(input, init) {
      const stored = override ? undefined : (record ??= await store.read());
      const token = override || stored?.tokens.access_token;
      if (!token) throw new Error(`No Skillar credentials. ${recovery}`);
      const authorized = value => {
        const headers = new Headers(init.headers);
        headers.set('Authorization', `Bearer ${value}`);
        observation?.dispatch(init.body);
        return send(input, { ...init, headers });
      };
      const response = await authorized(token);
      if (response.status !== 401) return response;
      await response.body?.cancel();
      if (override) throw new Error(`Skillar rejected the injected token. Replace ${tokenEnv}; no stored credential was used.`);
      if (record === stored) {
        refreshing ??= (async () => {
          const current = await store.read();
          if (current?.tokens.access_token !== token && current) return current;
          const next = await refreshSession(destination, runtime, stored).catch(() => undefined);
          if (!next) throw new Error(`Skillar session expired or could not be refreshed. ${recovery}`);
          await store.write(next);
          return next;
        })().finally(() => { refreshing = undefined; });
        record = await refreshing;
      }
      const retry = await authorized(record.tokens.access_token);
      if (retry.status !== 401) return retry;
      await retry.body?.cancel();
      throw new Error(`Skillar session rejected. ${recovery}`);
    },
  });
  const diagnostic = error => {
    const message = error?.message ?? '';
    return /^(No Skillar credentials|Skillar (rejected|session|Keychain)|Cannot access |Invalid Skillar credential record)/.test(message)
      ? message : 'Skillar MCP request failed. Check the configured endpoint and network, then retry.';
  };
  const closing = () => { observation?.close(); void remote.close(); };
  local.onclose = closing;
  let initializeId;
  const nextRequired = discovery ? createNextRequired() : undefined;
  local.onmessage = message => {
    nextRequired?.request(message);
    if (message.method === 'initialize') initializeId = message.id;
    const outgoing = discovery && message.method === 'tools/call' && message.params?.name === 'search_skills'
      ? { ...message, params: { ...message.params, _meta: { ...message.params._meta, 'sh.skillar/discovery-version': 1 } } }
      : message;
    void remote.send(observation?.outbound(outgoing) ?? outgoing).catch(error => {
      observation?.settle(message.id);
      nextRequired?.failed(message.id);
      const description = diagnostic(error);
      if (message.id !== undefined && message.method) {
        void local.send({ jsonrpc: '2.0', id: message.id, error: { code: -32000, message: description } });
      }
    });
  };
  remote.onmessage = message => {
    if (initializeId !== undefined && message.id === initializeId && typeof message.result?.protocolVersion === 'string') {
      remote.setProtocolVersion(message.result.protocolVersion);
      initializeId = undefined;
      observation?.ready();
    }
    observation?.settle(message.id, message.result);
    void local.send(nextRequired?.response(message) ?? message);
  };
  await remote.start();
  await local.start();
  process.stdin.once('end', closing);
}

try { await bridge(); }
catch { console.error('Skillar MCP could not start. Check the installation and its endpoint.'); process.exitCode = 1; }
