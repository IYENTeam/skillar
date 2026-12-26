# Skillar for pi

For hosted MCP or the local daemon, send `current_task` and `next_action` to `search_skills`. See the [search migration guide](../../docs/search-context-migration.md) for setup and verification.

Use the [hosted runtime guide](../hosted/README.md) to register the Skillar MCP
bridge with pi's built-in MCP and authenticate. This setup was checked with pi
1.11.0. The Bun installer writes
the selected profile's configuration and a small discovery extension without
installing pi packages. It preserves unrelated MCP registrations and refuses to
overwrite a different Skillar registration or extension file. `--dry-run` lists
the files without writing them. Restart pi after installing.

## Discovery extension

pi's built-in MCP does not send a server's instructions to the model (observed
with pi 1.11.0), so the installer adds `extensions/skillar/index.js` and
`discovery.md` to the profile. The extension appends the Skillar search guidance
in `discovery.md` to the system prompt of every agent turn. It leaves
`APPEND_SYSTEM.md` and your other files unchanged. The guidance does not force a
search: the model decides whether to call `search_skills`.

When the model searches, `current_task` and `next_action` are sent to the
configured Skillar server, and the server sends them with candidate skill names
and descriptions to your account's search provider. The guidance tells the model
to leave out secrets and conversation history; review what your task text may
contain.

To remove the integration, delete `extensions/skillar/index.js` and
`extensions/skillar/discovery.md`, and remove only `mcpServers.skillar` from the
profile's `mcp.json`. Keep other files you placed there, then restart pi.

To update an older copy or a file you edited, run the installer. If it stops with
`A different file exists at …`, move the named file out of the extension folder
and run the installer again. It names one file at a time, so repeat until it
succeeds. If you had edited the file, copy your changes into the new one.

If the profile already loads `pi-mcp-adapter` (for example, from an earlier
installer), disable or remove it in that profile before launching pi. The
extension replaces pi's built-in MCP for the whole session. Check how any other
servers are configured before removing it; the Skillar installer does not
change your package settings.
