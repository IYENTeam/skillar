# Skillar for pi

For hosted MCP or the local daemon, send `current_task` and `next_action` to `search_skills`. See the [search migration guide](../../docs/search-context-migration.md) for setup and verification.

Use the [hosted runtime guide](../hosted/README.md) to register the Skillar MCP
bridge with pi 1.7.x's built-in MCP and authenticate. The Bun installer writes
the selected profile's configuration without installing pi packages. It
preserves unrelated MCP registrations and refuses to overwrite a different
Skillar registration.

If the profile already loads `pi-mcp-adapter` (for example, from an earlier
installer), disable or remove it in that profile before launching pi. The
extension replaces pi's built-in MCP for the whole session. Check how any other
servers are configured before removing it; the Skillar installer does not
change your package settings.
