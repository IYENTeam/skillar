#!/usr/bin/env bun
import { hostedTransport } from '../runtime-install.mjs';
import { tokenEnv } from '../hosted/credentials.mjs';

try {
  const args = process.argv.slice(2);
  if (args.length && (args.length !== 2 || args[0] !== '--store')) throw new Error('Usage: bun clients/codex/hosted-config.mjs [--store file|keychain]');
  const { command, args: bridgeArgs } = hostedTransport('codex', args[1]);
  console.log(`[mcp_servers.skillar]\ncommand = ${JSON.stringify(command)}\nargs = ${JSON.stringify(bridgeArgs)}\nenv_vars = [${JSON.stringify(tokenEnv)}]\nstartup_timeout_sec = 120`);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
