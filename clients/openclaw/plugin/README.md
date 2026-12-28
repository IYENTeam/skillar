# Skillar for OpenClaw

This bundle adds the `skillar` skill, an `agent:bootstrap` discovery hook and a
Skillar MCP connection. It requests only `skills:read`. Selected workflow bodies
and supporting files are read from immutable remote releases; the catalog is
never copied into the plugin or your workspace.

## Install and sign in

Use Bun 1.4.5+ and OpenClaw on macOS or Linux. From the Skillar checkout:

```sh
bun clients/openclaw/prepare-oauth.mjs --output /new/skillar-bundle --endpoint https://your-host.example/mcp
openclaw plugins install /new/skillar-bundle
openclaw config set hooks.internal.enabled true
node "$HOME/.openclaw/extensions/skillar-openclaw/scripts/bridge.mjs" --login
```

The `hooks.internal.enabled` line turns on the bootstrap hook that tells the agent
to search before a task. Without it the plugin installs and signs in, but the agent
does not search unless you ask it to. It enables OpenClaw's internal hooks as a
whole, so review your other hooks first with `openclaw hooks list`. Restart the
Gateway afterwards.

The login command in the installed bundle downloads the pinned `mcp-remote@0.14.3` package if necessary, opens browser OAuth for an account allowed by the configured deployment (Google for hosted `skillar.sh`, GitHub for a team server), and lists the remote MCP tools. Complete sign-in before starting the agent. Credentials stay in
`<OpenClaw state directory>/skillar/auth`, outside the replaceable plugin folder.
No credentials are copied from Codex or embedded in the plugin.

The selected endpoint is stored in `skillar-client.json`; login and runtime both use it. `--endpoint` overrides the URL for a single invocation; prefer a prepared bundle for a permanent installation.

For a named profile, keep installation, sign-in and the Gateway together:

```sh
openclaw --profile team plugins install /new/skillar-bundle
openclaw --profile team config set hooks.internal.enabled true
node "$HOME/.openclaw-team/extensions/skillar-openclaw/scripts/bridge.mjs" --login
openclaw --profile team plugins inspect skillar-openclaw
```

For `OPENCLAW_STATE_DIR`, use that profile's actual installed script path.
The copied script determines its profile from its installation directory.
The source script also accepts `--state-dir /absolute/profile` for login and
`--dry-run` to show connection arguments without writing files or signing in.
Use a normal copied install; linked installations and Windows have not been
validated. OpenClaw must find both `node` and `npx` in its process PATH.

On the verified OpenClaw `2026.7.1-2` build, restart the relevant Gateway after
installation and begin a new session, when it will not interrupt active work.
Newer builds may apply plugin changes without a restart; follow their native
installation result. Installation is not proof of sign-in or remote tool access.

## Use hosted skillar.sh

Set `--endpoint` to `https://skillar.sh/mcp` and sign in with your Google account. Then, with the same account:

1. Save a search model (OpenAI-compatible endpoint, model and API key) in the [search provider settings](https://skillar.sh/dashboard/#search-provider). Without it, search fails with `search_provider_not_configured`.
2. Assign your private skills to this connection in [스킬 배정 관리](https://skillar.sh/connections/?assign=1). Signing in does not assign anything: an unassigned private skill is not returned by search, and a new version is not assigned automatically. Public catalog skills need no assignment.

The hosted server has no `read_skill_file` tool and returns no `commit` or `load_id`. Skill bodies and supporting files are MCP resources. A client that cannot read resources calls `load_skill` with the `skill://` URI from search.

## Use and inspect

Ask: “Skillar에서 이 작업에 맞는 스킬을 찾아 적용해줘.”

The embedded agent normally sees `skillar__search_skills`, `skillar__load_skill` and
`skillar__read_skill_file`. The loader keeps searches/loads pinned to the returned
commit, checks `invocation: explicit` separately from relevance, and passes the
loaded `load_id` into supporting-file reads. Search results alone do not activate
skills or grant permission to execute their instructions.

```sh
openclaw plugins inspect skillar-openclaw --json
openclaw skills list --json
openclaw hooks list --json
```

The bootstrap hook appends discovery guidance to the in-memory `AGENTS.md`
entry while preserving existing content. It does not edit workspace files or
perform network requests itself. It runs only while `hooks.internal.enabled` is
`true` (see [Install and sign in](#install-and-sign-in)); if you keep internal
hooks disabled, invoke the `skillar` skill explicitly. Model adherence is not guaranteed.

Existing `plugins.allow`, `hooks.internal`, skill filters and tool policies
continue to apply. If a plugin allowlist is configured, include `skillar-openclaw`
through your normal configuration process while preserving other entries.
The `coding` and `messaging` profiles support bundle MCP tools; a `bundle-mcp`
denial or workspace MCP override can hide them. Diagnose the relevant policy
instead of globally enabling all tools. Other native agent harnesses may expose
different catalogs; this bundle was verified with the embedded bundle loader.

An unavailable tool, a network failure and an empty search are different
outcomes. Retry this profile's login command for sign-in failures. Never paste
credentials into chat or treat network failure as lack of organization
membership. Verify an actual search and pinned load in the session before
relying on discovery.

## Update and remove

Use OpenClaw's plugin manager. Preserve a customized bundle before replacing it;
these instructions do not use `--force`. Inspect the existing installation and
follow your OpenClaw version's supported update commands.

```sh
openclaw plugins uninstall skillar-openclaw
```

`mcp-remote` stores a sign-in under the server URL and request headers. An update that adds the `Skillar-Discovery-Version: 1` header therefore needs one new sign-in: run the `--login` command again after updating the plugin. The new sign-in creates a new connection: assign your private skills to it again in [스킬 배정 관리](https://skillar.sh/connections/?assign=1), because search does not return them until you do. The old connection is not removed automatically; revoke it (해제) on the same page.

Use the same profile/state directory as installation. The OAuth cache is
separate; delete only that profile's `skillar/auth` directory if you also intend
to discard its login. Leave unrelated plugins, settings and workspace files.

This uses OpenClaw's supported Codex-compatible bundle format, not the Codex
runtime. The bridge avoids depending on the host's native HTTP OAuth behavior.
See OpenClaw's [bundle contract](https://docs.openclaw.ai/plugins/bundles),
[internal hooks](https://docs.openclaw.ai/automation/hooks) and
[skills](https://docs.openclaw.ai/tools/skills).

To receive ordered multi-skill read plans over an existing connection, add the request header Skillar-Discovery-Version: 1 to that mcp.servers.skillar registration.
