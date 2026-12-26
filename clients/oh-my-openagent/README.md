# Skillar for oh-my-openagent (OmO 5)

This client targets the standalone `omo` command (`omo-ai`), backed by Senpi. It registers a native stdio MCP server backed by the pinned `mcp-remote@0.14.3` OAuth bridge. The older OpenCode edition has a different configuration contract and is not the target of this installer.

## Install and connect

Run `export SKILLAR_MCP_URL=https://your-host.example/mcp` in your shell before the installer or login command. Replace the host with your deployment and use the same value for both.

With Bun 1.4.5+ and OmO installed, run from this checkout:

```sh
bun clients/oh-my-openagent/install.mjs --dry-run
bun clients/oh-my-openagent/install.mjs
bun clients/oh-my-openagent/login.mjs
omo
```

The login command opens OAuth for an account allowed by the configured deployment (Google for hosted `skillar.sh`, GitHub for a team server). Finish it before launching OmO; `/mcp status` reports the connection. Then ask:

> Skillar에서 이 작업에 맞는 스킬을 찾아 적용해줘.

The grant requests `skills:read`. Credentials remain in this profile's private `skillar/auth` directory. These clients discover and consume skills; the existing Codex plugin remains available for editing the remote catalog.

The bridge is intentional: live testing of Senpi `2026.9.27-4` showed its native HTTP authorizer requesting all server-advertised scopes despite `oauth.scopes: ["skills:read"]`. The bridge sends the requested read scope in the actual authorization URL. Use this client's login command, not `/mcp auth`, for this stdio registration.

The default destination is `~/.omo/agent`. Both installer and login accept `--agent-dir PATH`; otherwise they follow `OMO_CODING_AGENT_DIR`, `SENPI_CODING_AGENT_DIR`, then `PI_CODING_AGENT_DIR`. Launch OmO with the same profile, for example `OMO_CODING_AGENT_DIR=/absolute/profile omo`. Existing Senpi-based OmO users can pass `--agent-dir ~/.senpi/agent` to both commands and launch their usual `senpi`/`pi` command. An installer override does not change your shell's runtime profile.

## Use hosted skillar.sh

Set `SKILLAR_MCP_URL` to `https://skillar.sh/mcp` and sign in with your Google account. Then, with the same account:

1. Save a search model (OpenAI-compatible endpoint, model and API key) in the [search provider settings](https://skillar.sh/dashboard/#search-provider). Without it, search fails with `search_provider_not_configured`.
2. Assign your private skills to this connection in [스킬 배정 관리](https://skillar.sh/connections/?assign=1). Signing in does not assign anything: an unassigned private skill is not returned by search, and a new version is not assigned automatically. Public catalog skills need no assignment.

The hosted server has no `read_skill_file` tool and returns no `commit` or `load_id`. Skill bodies and supporting files are MCP resources. A client that cannot read resources calls `load_skill` with the `skill://` URI from search.

## Installed files and behavior

| File below the agent directory | Purpose |
| --- | --- |
| `mcp.json` → `mcpServers.skillar` | Native stdio registration of the OAuth bridge to the configured `SKILLAR_MCP_URL`, with read scope |
| `extensions/skillar/index.js`, `discovery.md` | Append discovery guidance to the current turn prompt through `before_agent_start` |
| `skills/skillar/SKILL.md` | Small loader explaining selection, pinned reads, errors, and task handoff |

The extension makes discovery guidance available before work begins and preserves the prompt assembled by OmO and other extensions. Search does not activate every result: relevance and `invocation: explicit` are checked independently. An empty search gets one retry with both fields reworded more concisely, retaining its commit. Remote content stays on Skillar.

Workers receive only relevant pinned references and adopted constraints in their assignment. Skillar skill names are remote identities, so they must not be passed as if they were installed local `task(load_skills)` entries.

OmO 5's current engine no longer discovers `APPEND_SYSTEM.md` automatically; the installer uses its extension API instead. Do not put this registration in `omo.jsonc`, which configures OmO orchestration rather than the engine's MCP catalog.

## Existing configuration and removal

Dry runs write nothing. The installer preserves other MCP registrations/settings, creates a private backup before merging an existing config, and does not print its existing contents. Identical installation is a no-op. Conflicting Skillar files or registrations cause an error before any files are changed. Review and preserve a customized loader before replacing it; there is no blind force option.

To update an older copy or a file you edited, run the installer. If it stops with `A different file exists at …`, move the named file out of the extension or skill folder and run the installer again. It names one file at a time, so repeat until it succeeds. If you had edited the file, copy your changes into the new one.

`mcp-remote` stores a sign-in under the server URL and request headers. An update that adds the `Skillar-Discovery-Version: 1` header therefore needs one new sign-in: run the login command again after updating. The new sign-in creates a new connection: assign your private skills to it again in [스킬 배정 관리](https://skillar.sh/connections/?assign=1), because search does not return them until you do. The old connection is not removed automatically; revoke it (해제) on the same page.

To remove this integration, remove only `mcpServers.skillar` from this profile's `mcp.json` and the installed `skills/skillar` and `extensions/skillar` files listed above. Remove `skillar/auth` only if you also intend to discard its sign-in. Keep any other files you placed in those directories. Restart the session after installation/removal. Project MCP overrides and runtime options disabling extensions/skills still apply.

Compatibility evidence and reproducible checks: [runtime client verification](../../docs/runtime-clients-2026-09-29.md).
