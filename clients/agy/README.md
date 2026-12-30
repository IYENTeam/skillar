# Skillar for agy (Antigravity CLI)

Connects agy to hosted Skillar (`https://skillar.sh/mcp`). The installer was
written against agy 1.6.4 and needs [Bun](https://bun.sh).

## Install

From this checkout:

```sh
bun clients/agy/install.mjs --dry-run
bun clients/agy/install.mjs
```

It changes two things under `~/.gemini/config`:

- `mcp_config.json`: adds `mcpServers.skillar` with the server URL. No token is
  written.
- `rules/skillar-discovery.md`: a new always-on rule that tells the model to
  search Skillar before substantive work and read the chosen `SKILL.md`. agy may
  keep a server's own instructions in a file instead of the prompt, so the
  installer does not rely on them. The rule does not force a search: the model
  decides.

Other servers, keys, rules, plugins, `GEMINI.md` and `AGENTS.md` are left as
they are. If `mcp_config.json` is changed, its previous content is saved next to
it as `mcp_config.json.skillar-backup-<id>`. That copy includes any secrets the
original had; delete it when you no longer need it. A different `skillar` entry,
a different file at the rule path, or invalid JSON stops the installer before it
writes anything.

To update an older rule file or one you edited, run the installer. If it stops
with `A different file exists at …`, move that file out of the `rules` folder and
run the installer again. If you had edited it, copy your changes into the new one.

The Antigravity app and IDE read the same `~/.gemini/config`, so they see this
server and rule too. They have not been tested with Skillar.

## Sign in and check

1. Start `agy`, type `/mcp`, select `skillar`, press Enter and choose
   **Authenticate**.
2. Open the printed sign-in page, use your Google account, and paste the
   authorization code back into agy.
3. In `/mcp`, `skillar` should show `Authed` and list `search_skills`.

## Before the first search

With the same Google account:

1. Save a search model (OpenAI-compatible endpoint, model and API key) in the
   [search provider settings](https://skillar.sh/dashboard/#search-provider).
   Without it, search fails with `search_provider_not_configured`.
2. Assign your private skills to this connection in
   [스킬 배정 관리](https://skillar.sh/connections/?assign=1). Signing in assigns
   nothing, and a new skill version is not assigned automatically. Public catalog
   skills need no assignment.

Start a new session and give it a task. agy asks for approval before running an
MCP tool unless your permission settings already allow it.

## What is sent

When the model searches, `current_task` and `next_action` go to the Skillar
server, which sends them with candidate skill names, descriptions and
`when_to_use` values (first 500 characters) to your account's search provider.
The rule tells the model to leave out secrets and conversation history; review
what your task text may contain.

## Remove

In `/mcp`, sign out of `skillar` first to clear agy's stored token. Then:

```sh
bun clients/agy/install.mjs --uninstall
```

This removes the `skillar` entry and the rule file. If either was edited to
something else, nothing is changed; remove it by hand. To disconnect the account
side as well, revoke the connection in
[skillar.sh/connections](https://skillar.sh/connections/).

To use a self-hosted deployment, set `SKILLAR_MCP_URL` to its HTTPS `/mcp`
endpoint for both install and removal.
