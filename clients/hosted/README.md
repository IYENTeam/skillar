# Hosted Skillar in Codex and pi

For hosted MCP or the local daemon, send `current_task` and `next_action` to `search_skills`. See the [search migration guide](../../docs/search-context-migration.md) for setup and verification.

Keep this checkout at a stable path and install the pinned bridge dependencies:

```sh
(cd clients/hosted && bun install --frozen-lockfile)
```

The default endpoint is `https://skillar.sh/mcp`. For a self-hosted deployment,
set `SKILLAR_MCP_URL` to its HTTPS `/mcp` endpoint for setup and login. The
bridge binds credentials to the configured endpoint and runtime.

- **Codex:** Generate the Skillar-only TOML with `bun clients/codex/hosted-config.mjs`.
  Back up the active profile config, then add the printed table or replace only
  the existing `[mcp_servers.skillar]` table. If a plugin already provides
  Skillar, disable that registration before adding this one. Leave
  `mcp_oauth_credentials_store` and all other MCP settings unchanged.
- **pi (checked with 1.11.0):** Run `bun clients/pi/install.mjs` to register with built-in MCP.
  See the [pi guide](../pi/README.md) if the profile already loads an external
  MCP extension. Use `--agent-dir PATH` to select a
  profile. If the installer finds a different Skillar entry, back up that
  profile's `mcp.json` and remove only the old Skillar entry before retrying.
  `--dry-run` previews the config without installing anything.

For interactive use, unset any injected token, then run `bun clients/hosted/login.mjs codex`
or `bun clients/hosted/login.mjs pi` once. Follow the printed link in a browser
on the same machine. Restart the runtime after setup. The bridge reuses the
saved session and refreshes it without opening a browser. Old OAuth caches and
Keychain entries are left untouched. To roll back, restore only the previous
Skillar registration from your backup.

## Headless and Keychain

Browser login requires a terminal (TTY). For headless access, inject
`SKILLAR_MCP_TOKEN` into the runtime process using your secret manager. It
wins over either store and is never persisted by the bridge. An unset, empty,
or whitespace-only variable selects the configured store. A rejected injected
token does not fall back to stored credentials.

To provision a file instead, get a Skillar PAT from `/connections/`. The path in
the login success message or file error is derived from the first 32 hex
characters of SHA-256 of `<runtime>\n<endpoint>` (literal newline, no trailing
newline). Under the runtime user's home, provision `.skillar-mcp` as `0700` and
`<hash>.json` as `0600`, both owned by that user. Provision this JSON via a secret
manager, not command-line arguments or shell history:

```json
{"tokens":{"access_token":"<PAT>"}}
```

Use `--store keychain` both when generating the Codex config (or installing pi)
and when logging in to explicitly opt in on macOS. The bridge uses its own
Skillar Keychain entry. Keychain access failures never switch to file storage.

If a stored session expires and cannot refresh, log in again or replace the PAT.
If the bridge reports a file permission error, repair the reported path's owner
and modes and replace symlinks with real files. Do not make either path readable
by other users. For Keychain access errors, unlock the login Keychain and retry.
