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

### Discovery contract preview

Use `bun clients/pi/install.mjs --agent-dir PATH --discovery-v1` in a new
isolated profile to opt in. Only `search_skills` requests from that bridge
advertise version 1. An unflagged profile retains the legacy contract. For
compound tasks, use the returned stage plan rather than reapplying the legacy
recommendation. Load an indicated pinned pack first and keep its member rules.
For a member with `before_task_action`, read the pinned body once before the
first applicable task action or pack phase, then reuse it. Keep pack application
in phase order. For conditional members this deadline applies only if the
original rule selects the member; it does not make their body mandatory.

For controlled runs, load a pi extension last that calls `attachReadObservation`
from `session-observation.mjs`. Supply predeclared `expected` pinned references
and an `actionSteps(event)` matcher for each fixture; use the same matcher on
both sides of a comparison. Run with `--no-session`. Use an OpenAI Chat
Completions profile with no subsequent payload modifiers. The observer uses an
accepted request and assistant response start, not HTTP success or tool output
alone. Unsupported or incomplete evidence is inconclusive. Keep the output
restricted to internal metadata and do not capture raw pi JSON events.
