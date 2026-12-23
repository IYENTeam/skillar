import test from 'node:test';
import assert from 'node:assert/strict';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { onRequest as auth } from '../functions/auth/[[path]].ts';
import { onRequest as api } from '../functions/api/[[path]].ts';
import { activityDb } from './helpers/activity-db.mjs';

const dev = 'https://dev.skillar.sh';
const prod = 'https://skillar.sh';
const issuer = 'https://qa-fixture.cloudflareaccess.com';
const audience = 'a'.repeat(64);
const approved = 'qa@example.test';
const { publicKey, privateKey } = await generateKeyPair('RS256', { extractable: true });
const jwk = { ...await exportJWK(publicKey), kid: 'fixture', alg: 'RS256', use: 'sig' };

function assertion(overrides = {}) {
  return new SignJWT({
    email: approved, type: 'app', sub: 'qa-member', iss: issuer, aud: [audience],
    iat: Math.floor(Date.now() / 1000), exp: Math.floor(Date.now() / 1000) + 300,
    ...overrides,
  }).setProtectedHeader({ alg: 'RS256', kid: 'fixture' }).sign(privateKey);
}

async function fixture(t) {
  const jwks = t.mock.method(globalThis, 'fetch', async url => {
    assert.equal(String(url), `${issuer}/cdn-cgi/access/certs`);
    return Response.json({ keys: [jwk] });
  });
  const { db, accounts } = await activityDb(t);
  const env = {
    GOOGLE_CLIENT_ID: 'fixture', GOOGLE_CLIENT_SECRET: 'fixture',
    SESSION_KEY: 'fixture-session-key-at-least-32-characters', PUBLIC_ORIGIN: dev,
    ACTIVITY_ENABLED: 'true', ACCOUNTS: accounts,
    DEV_QA_LOGIN_ENABLED: 'true', DEV_QA_ACCESS_TEAM: 'qa-fixture',
    DEV_QA_ACCESS_AUDIENCE: audience, DEV_QA_ACCESS_EMAILS: approved,
  };
  const login = async ({ target = dev, method = 'POST', origin = target, account = 'a',
    token, bindings = env } = {}) => auth({ env: bindings,
    request: new Request(`${target}/auth/dev-qa?account=${account}`, {
      method, headers: { origin, ...(token === null ? {} : { 'cf-access-jwt-assertion': token ?? await assertion() }) },
    }),
  });
  return { db, env, login, jwks };
}

test('the approved Access user selects stable, isolated dev accounts using the existing session and device APIs', async t => {
  const { login, env, db } = await fixture(t);
  const selector = await login({ method: 'GET' });
  assert.equal(selector.status, 200);
  assert.equal(selector.headers.get('referrer-policy'), 'same-origin');
  assert.match(await selector.text(), /Sign in as QA A[\s\S]*Sign in as QA B/);
  assert.equal(selector.headers.has('set-cookie'), false);
  const signIn = async account => {
    const response = await login({ account });
    assert.equal(response.status, 303);
    assert.equal(response.headers.get('location'), '/dashboard/');
    const cookie = response.headers.get('set-cookie');
    assert.match(cookie, /^__Host-skillar_session=.*; Path=\/; HttpOnly; Secure; SameSite=Lax;/);
    return cookie.split(';')[0];
  };
  const cookieA = await signIn('a');
  const cookieB = await signIn('b');
  const withCookie = (cookie, path, target = dev) => new Request(target + path, { headers: { cookie } });
  const session = async cookie => (await (await auth({ env, request: withCookie(cookie, '/auth/session') })).json()).user;
  assert.equal((await session(cookieA)).sub, 'skillar-dev-qa-a');
  assert.equal((await session(cookieB)).sub, 'skillar-dev-qa-b');
  const activity = async cookie => {
    const response = await api({ env, request: withCookie(cookie, '/api/activity/status') });
    assert.equal(response.status, 200);
    return response.json();
  };
  const a = await activity(cookieA);
  const b = await activity(cookieB);
  assert.notEqual(a.accountId, b.accountId);
  assert.equal(a.generation, 1);
  assert.equal((await activity(await signIn('a'))).accountId, a.accountId);
  assert.equal(db.prepare('SELECT count(*) AS n FROM users').get().n, 2);

  const post = (path, data, cookie) => api({ env, request: new Request(dev + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(cookie ? { cookie, origin: dev } : {}) },
    body: JSON.stringify(data),
  }) });
  const pending = await post('/v1/devices/pending', { deviceLabel: 'QA device', scopes: ['activity:ingest'] });
  assert.equal(pending.status, 201);
  const { userCode, pollToken } = await pending.json();
  const approvedDevice = await post('/api/devices/pending/approve', { code: userCode, consent: { mode: 'metadata' } }, cookieA);
  assert.equal(approvedDevice.status, 200);
  const { deviceId } = await approvedDevice.json();
  const pickup = await post('/v1/devices/pending/poll', { pollToken });
  assert.equal(pickup.status, 200);
  const exchange = await post('/v1/devices/exchange', { grant: (await pickup.json()).grant });
  assert.equal(exchange.status, 200);
  const devicesFor = async cookie => {
    const response = await api({ env, request: withCookie(cookie, '/api/devices') });
    assert.equal(response.status, 200);
    return (await response.json()).devices.map(device => device.deviceId);
  };
  assert.deepEqual(await devicesFor(cookieA), [deviceId]);
  assert.deepEqual(await devicesFor(cookieB), []);
  assert.equal(db.prepare('SELECT version FROM device_consents WHERE device_id=?').get(deviceId).version, 1);
  // Even with the same key and session rows, the production verifier rejects the dev issuer.
  const production = await api({ env: { ...env, PUBLIC_ORIGIN: prod },
    request: withCookie(cookieA, '/api/activity/status', prod) });
  assert.equal(production.status, 401);
});

test('production and incomplete dev config reject before contacting Access or writing any session', async t => {
  const { login, env, db, jwks } = await fixture(t);
  for (const response of [
    await login({ target: prod, bindings: { ...env, PUBLIC_ORIGIN: prod } }),
    await login({ bindings: { ...env, PUBLIC_ORIGIN: prod, PUBLIC_ORIGIN_ALIAS: dev } }),
    await login({ target: 'https://skillar-dev-web-pages.pages.dev' }),
    await login({ bindings: { ...env, DEV_QA_LOGIN_ENABLED: undefined } }),
    await login({ bindings: { ...env, DEV_QA_ACCESS_AUDIENCE: undefined } }),
  ]) {
    assert.equal(response.status, 404);
    assert.equal(response.headers.has('set-cookie'), false);
  }
  assert.equal(jwks.mock.callCount(), 0);
  assert.equal(db.prepare('SELECT count(*) AS n FROM sessions').get().n, 0);
});

test('unapproved identity, invalid assertion, cross-origin submission and arbitrary accounts never mint', async t => {
  const { login, db } = await fixture(t);
  const wrongKey = (await generateKeyPair('RS256')).privateKey;
  const wrongSignature = await new SignJWT({ email: approved, type: 'app' })
    .setProtectedHeader({ alg: 'RS256', kid: 'fixture' }).setIssuer(issuer)
    .setSubject('qa-member').setAudience(audience).setIssuedAt().setExpirationTime('5m').sign(wrongKey);
  for (const response of [
    await login({ token: null, method: 'GET' }),
    await login({ token: wrongSignature }),
    await login({ token: await assertion({ iss: 'https://other.cloudflareaccess.com' }) }),
    await login({ token: await assertion({ aud: ['b'.repeat(64)] }) }),
    await login({ token: await assertion({ exp: 1 }) }),
    await login({ token: await assertion({ email: 'unapproved@example.test' }) }),
    await login({ token: await assertion({ type: 'org' }) }),
    await login({ origin: 'https://other.example.test' }),
    await login({ origin: 'null' }),
  ]) {
    assert.equal(response.status, 403);
    assert.equal(response.headers.has('set-cookie'), false);
  }
  for (const account of ['administrator', 'a&account=b']) {
    const response = await login({ account });
    assert.equal(response.status, 400);
    assert.equal(response.headers.has('set-cookie'), false);
  }
  assert.equal(db.prepare('SELECT count(*) AS n FROM users').get().n, 0);
  assert.equal(db.prepare('SELECT count(*) AS n FROM sessions').get().n, 0);
});
