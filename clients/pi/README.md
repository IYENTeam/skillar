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

For a Responses API preflight, pass `responsesEndpoint` to the same adapter
(for the Codex route, `https://chatgpt.com/backend-api/codex/responses`). Use
an isolated, single-run profile with `transport: sse`, model fallback and
auxiliary model calls disabled, and the same settings on both sides. If the
MCP registration is named `skillar-dev`, set `readServer: 'skillar-dev'` and
pass the actual registered search tool name as `searchTool`. The
adapter wraps the runtime's global `fetch` until run end or shutdown. It
hashes the pinned `function_call_output` in the actual POST and requires a
`response.created` event from that same HTTP attempt before emitting
`delivered`. For `Content-Encoding: zstd`, the observer decompresses in
memory with a 16 MiB input and output limit; the original POST is unchanged.
If the runtime cannot decode the payload or the limit is exceeded, delivery
is inconclusive. Neither an assistant lifecycle event alone nor HTTP 200 is
sufficient. WebSocket or a provider that bypasses global `fetch` cannot
confirm delivery. Before counting any official run, check a live preflight
for `search`, `read`, `delivered` (with `requestId`), `action` and a normal
`end` under one `runId`, in the expected order. Do not use raw trace mode.
