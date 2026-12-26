import { spawnSync } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { discoveryHeader, endpoint, gajaeTransport, omoTransport, parseArgs, piTransport, remotePackage, resolveAgentDir } from "./runtime-install.mjs";

export async function login(runtime, argv = process.argv.slice(2)) {
  const options = parseArgs(argv);
  if (options.help) {
    console.log(`Usage: bun clients/${runtime}/login.mjs [--agent-dir PATH] [--dry-run]\nConnects Skillar through browser OAuth and lists the available MCP tools. Credentials stay in this profile's skillar/auth directory.`);
    return;
  }
  const agentDir = resolveAgentDir(runtime, options);
  const transportFor = { "oh-my-openagent": omoTransport, "gajae-code": gajaeTransport, pi: piTransport };
  const transport = transportFor[runtime](agentDir);
  const metadata = transport.args[transport.args.indexOf("--static-oauth-client-metadata") + 1];
  const args = ["--bun", "--package", remotePackage, "mcp-remote-client", endpoint(), "--transport", "http-only", "--static-oauth-client-metadata", metadata, "--header", discoveryHeader];
  if (options.dryRun) console.log(JSON.stringify({ command: ["bunx", ...args], env: transport.env }, null, 2));
  else {
    await mkdir(transport.env.MCP_REMOTE_CONFIG_DIR, { recursive: true, mode: 0o700 });
    const result = spawnSync("bunx", args, { env: { ...process.env, ...transport.env }, stdio: "inherit", timeout: 600000 });
    if (result.error || result.status !== 0) throw new Error("Skillar sign-in/read check did not finish successfully; retry login before starting the runtime.");
  }
}
