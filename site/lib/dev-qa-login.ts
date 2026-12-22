import { createRemoteJWKSet, jwtVerify } from 'jose';
import { z } from 'zod';
import { configSchema, cookie, randomToken, SESSION_COOKIE, SESSION_SECONDS, signCookie } from './auth.ts';

export const DEV_QA_LOGIN_PATH = '/auth/dev-qa';
const devOrigin = 'https://dev.skillar.sh';
const qaConfigSchema = configSchema.extend({
  PUBLIC_ORIGIN: z.literal(devOrigin),
  DEV_QA_LOGIN_ENABLED: z.literal('true'),
  DEV_QA_ACCESS_TEAM: z.string().max(63).regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
  DEV_QA_ACCESS_AUDIENCE: z.string().regex(/^[a-f0-9]{64}$/),
  DEV_QA_ACCESS_EMAILS: z.string().max(8192).transform(value =>
    value.split(',').map(email => email.trim().toLowerCase()),
  ).pipe(z.array(z.email()).min(1)),
});

const accountSchema = z.enum(['a', 'b']);
const qaAccounts = {
  a: { sub: 'skillar-dev-qa-a', email: 'skillar-dev-qa-a@example.invalid', name: 'Skillar QA A' },
  b: { sub: 'skillar-dev-qa-b', email: 'skillar-dev-qa-b@example.invalid', name: 'Skillar QA B' },
} as const;

const headers = {
  'cache-control': 'no-store',
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
};

export async function devQaLogin(request: Request, env: { readonly ACCOUNTS?: D1Database }): Promise<Response> {
  const url = new URL(request.url);
  const parsed = qaConfigSchema.safeParse(env);
  if (url.origin !== devOrigin || url.pathname !== DEV_QA_LOGIN_PATH || !parsed.success || !env.ACCOUNTS) {
    return Response.json({ error: 'Not found.' }, { status: 404, headers });
  }
  if (request.method !== 'GET' && request.method !== 'POST') {
    return new Response(null, { status: 405, headers: { ...headers, allow: 'GET, POST' } });
  }
  if (request.method === 'POST' && request.headers.get('origin') !== devOrigin) {
    return denied();
  }
  const config = parsed.data;
  const assertion = request.headers.get('cf-access-jwt-assertion');
  if (!assertion || assertion.length > 8192) return denied();
  const issuer = `https://${config.DEV_QA_ACCESS_TEAM}.cloudflareaccess.com`;
  try {
    const { payload } = await jwtVerify(assertion, createRemoteJWKSet(
      new URL('/cdn-cgi/access/certs', issuer), { timeoutDuration: 5000 },
    ), {
      issuer, audience: config.DEV_QA_ACCESS_AUDIENCE, algorithms: ['RS256'],
      requiredClaims: ['exp', 'iat', 'sub'],
    });
    const email = payload['email'];
    if (payload['type'] !== 'app' || typeof email !== 'string' || !payload.sub ||
        !config.DEV_QA_ACCESS_EMAILS.includes(email.toLowerCase())) return denied();
  } catch {
    // Verification and JWKS failures both fail closed without logging the assertion.
    return denied();
  }

  if (request.method === 'GET') {
    return new Response(`<!doctype html>
<html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Skillar dev QA sign-in</title>
<main><h1>Skillar dev QA sign-in</h1><p>Choose a dev test account. This replaces the current browser session.</p>
<form method="post"><button formaction="${DEV_QA_LOGIN_PATH}?account=a">Sign in as QA A</button>
<button formaction="${DEV_QA_LOGIN_PATH}?account=b">Sign in as QA B</button></form></main></html>`, {
      headers: {
        ...headers, 'content-type': 'text/html; charset=utf-8',
        // A native same-origin form POST must retain its Origin for the check above.
        'referrer-policy': 'same-origin',
        'content-security-policy': "default-src 'none'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
      },
    });
  }
  const selection = url.searchParams.getAll('account');
  const account = accountSchema.safeParse(selection.length === 1 ? selection[0] : undefined);
  if (!account.success) return Response.json({ error: 'Choose QA A or B.' }, { status: 400, headers });

  const { sub, email, name } = qaAccounts[account.data];
  const now = Math.floor(Date.now() / 1000);
  const sid = randomToken();
  const session = await signCookie({ sub, sid }, 'session', config, now);
  await env.ACCOUNTS.batch([
    env.ACCOUNTS.prepare(`INSERT INTO users (sub, email, name, picture, created_at, last_login)
      VALUES (?, ?, ?, '', ?, ?) ON CONFLICT(sub) DO UPDATE SET last_login=excluded.last_login`)
      .bind(sub, email, name, now, now),
    env.ACCOUNTS.prepare('DELETE FROM sessions WHERE expires_at <= ?').bind(now),
    env.ACCOUNTS.prepare('INSERT INTO sessions (id, user_sub, expires_at) VALUES (?, ?, ?)')
      .bind(sid, sub, now + SESSION_SECONDS),
  ]);
  return new Response(null, {
    status: 303, headers: { ...headers, location: '/dashboard/', 'set-cookie': cookie(SESSION_COOKIE, session, SESSION_SECONDS) },
  });
}

function denied(): Response {
  return Response.json({ error: 'QA sign-in is not authorized.' }, { status: 403, headers });
}
