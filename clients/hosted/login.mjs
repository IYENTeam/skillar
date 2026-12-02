#!/usr/bin/env bun
import { endpoint } from '../runtime-install.mjs';
import { credentialStore, injected, tokenEnv } from './credentials.mjs';
import { browserSession } from './oauth.mjs';

const [runtime, flag, backend = 'file', extra] = process.argv.slice(2);
try {
  if (!['codex', 'pi'].includes(runtime) || (flag && flag !== '--store') ||
      (flag && process.argv.length !== 5) || extra || !['file', 'keychain'].includes(backend)) {
    throw new Error('Usage: bun clients/hosted/login.mjs <codex|pi> [--store file|keychain]');
  }
  if (injected()) throw new Error(`Unset ${tokenEnv} before browser login. The injected token is never saved.`);
  if (!process.stdin.isTTY) {
    throw new Error(`Skillar browser login requires a TTY. Retry in a terminal, or use ${tokenEnv} or a pre-provisioned 0600 credential file with the file store for headless access.`);
  }
  const destination = endpoint({ SKILLAR_MCP_URL: process.env.SKILLAR_MCP_URL ?? 'https://skillar.sh/mcp' });
  const store = credentialStore(destination, backend, runtime);
  await store.read();
  const session = await browserSession(destination, runtime).catch(() => {
    throw new Error('Skillar browser login did not complete. Check the configured endpoint, then retry login.');
  });
  await store.write(session);
  console.error(`Saved the Skillar session to ${backend === 'file' ? store.path : 'the Skillar Keychain entry'}.`);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
