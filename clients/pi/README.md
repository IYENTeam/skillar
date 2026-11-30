# Skillar for pi

The installer registers `pi-mcp-adapter@2.10.0` and the same `mcp-remote`
HTTPS/OAuth bridge used by the other hosted clients. This combination was
verified with pi `0.73.1`. Install pi, npm, and Bun first, and make sure `pi`
and `bunx` are on `PATH`. The pi package runs with your user privileges;
review it before installing.

```bash
export SKILLAR_MCP_URL=https://your-host.example/mcp
bun clients/pi/install.mjs --dry-run
bun clients/pi/install.mjs
bun clients/pi/login.mjs
pi
```

Use your Skillar deployment's HTTPS `/mcp` URL for both install and login.
Complete the browser sign-in with an account permitted by your deployment.
The bridge requests `skills:read` and stores OAuth credentials in the pi
profile's `skillar/auth` directory, separate from `mcp.json`.

The installer defaults to `~/.pi/agent`. For a different profile, export
`PI_CODING_AGENT_DIR` before running the commands. You can also pass
`--agent-dir PATH` to both scripts and set `PI_CODING_AGENT_DIR` to that path
when launching pi. Existing unrelated MCP entries are preserved, and a
conflicting Skillar entry must be resolved before installation. pi manages the
package registration using its normal user-scope npm installation.

In the new session, use `/mcp tools` to list the Skillar tools, then ask pi to
call the read-only `skillar_search_skills` with a short query. An empty match
list is a valid response. On the first launch, the MCP gateway can list and
invoke the tools while the adapter builds its metadata cache. If the direct
tool is not yet available, ask pi to use the `mcp` tool with
`{"tool":"skillar_search_skills","args":"{\"query\":\"release\"}"}` or restart pi
once the cache has been populated. The name can differ if the profile overrides
the adapter's default tool prefix.
