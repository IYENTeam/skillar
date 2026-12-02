import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { auth } from '@modelcontextprotocol/sdk/client/auth.js';

const scope = 'skills:read offline_access';

export function sameOriginFetch(endpoint, request = fetch) {
  const origin = new URL(endpoint).origin;
  return async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.origin !== origin || url.username || url.password) throw new Error('Unexpected Skillar OAuth origin');
    return request(input, { ...init, redirect: 'error', signal: init?.signal ?? AbortSignal.timeout(30000) });
  };
}

function provider(runtime, record, redirectUrl, onRedirect, state) {
  let verifier;
  return {
    redirectUrl,
    clientMetadata: {
      client_name: `Skillar for ${runtime}`, redirect_uris: [redirectUrl],
      grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'],
      token_endpoint_auth_method: 'none', scope,
    },
    state: () => state,
    clientInformation: () => record.client,
    saveClientInformation: client => { record.client = client; },
    tokens: () => record.tokens,
    saveTokens: tokens => { record.tokens = tokens; },
    redirectToAuthorization: onRedirect,
    saveCodeVerifier: value => { verifier = value; },
    codeVerifier: () => verifier,
  };
}

export async function refreshSession(endpoint, runtime, record) {
  if (!record.client || !record.redirectUrl || !record.tokens.refresh_token) return;
  const next = { ...record };
  const client = provider(runtime, next, record.redirectUrl, () => { throw new Error('Interactive login required'); });
  // Runtime refresh must not register a client or start browser authorization.
  delete client.saveClientInformation;
  if (await auth(client, { serverUrl: endpoint, scope, fetchFn: sameOriginFetch(endpoint) }) === 'AUTHORIZED') return next;
}

export async function browserSession(endpoint, runtime) {
  const state = randomBytes(32).toString('hex');
  let accept;
  const callback = new Promise(resolve => { accept = resolve; });
  const server = createServer((request, response) => {
    const url = new URL(request.url, 'http://127.0.0.1');
    const returned = Buffer.from(url.searchParams.get('state') ?? '');
    const expected = Buffer.from(state);
    if (url.pathname !== '/callback' || returned.length !== expected.length || !timingSafeEqual(returned, expected)) {
      response.writeHead(400).end('Invalid OAuth callback.');
      return;
    }
    response.writeHead(200, { 'Content-Type': 'text/plain', 'Cache-Control': 'no-store' }).end('Authorization response received. Return to your terminal for the result.');
    accept(url.searchParams.get('code'));
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const timer = setTimeout(() => accept(null), 180000);
  try {
    const redirectUrl = `http://127.0.0.1:${server.address().port}/callback`;
    const record = { redirectUrl };
    const client = provider(runtime, record, redirectUrl, url => {
      if (url.origin !== new URL(endpoint).origin) throw new Error('Unexpected Skillar OAuth origin');
      console.error(`Open this link in a browser on this machine to continue:\n${url}`);
    }, state);
    const options = { serverUrl: endpoint, scope, fetchFn: sameOriginFetch(endpoint) };
    await auth(client, options);
    const authorizationCode = await callback;
    if (!authorizationCode) throw new Error('Skillar browser login was denied or timed out. Retry login.');
    await auth(client, { ...options, authorizationCode });
    if (!record.tokens?.access_token) throw new Error('Skillar browser login did not return a session.');
    return record;
  } finally {
    clearTimeout(timer);
    server.closeAllConnections();
    server.close();
  }
}
