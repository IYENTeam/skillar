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

### Discovery contract

New installs negotiate version 1: only `search_skills` requests from the bridge
advertise it. `--discovery-v1` is still accepted and changes nothing. Reinstalling
upgrades a registration that an earlier installer wrote without the flag. A
version 1 answer has no candidate list: `recommendation` is the one set to use
(`skill`, `pack`, or `set` when two or more skills are needed) and
`discovery.read_plan` gives the reading order. Each entry in `discovery.axes`
lists the planned skills for that need; an empty `required` list means nothing
accessible matched it. Each skill in `recommendation` carries `invocation`. An
`explicit` skill applies only when the user asked for that specific skill, even if
the read plan lists it as required; otherwise do not apply it and say that its need
is not covered. Load an indicated pinned pack first and keep its member
rules.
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

For a masked dev TEST B comparison, set `SKILLAR_TEST_B_SEARCH_OBSERVATION_FILE`
(to a fresh per-run file in a private directory) and `SKILLAR_TEST_B_SEARCH_INTENTS`
(on the bridge, a JSON object with `project` and `uml` arrays of predeclared
literal aliases). The observer is independent of `--discovery-v1`: it adds
only the receipt correlation ID to search metadata and does not negotiate
an otherwise disabled contract. An older server without receipt support
cannot confirm receipt even when the bridge records a dispatch. Pin the same
aliases before comparing revisions. Matching is
case-insensitive on normalized `current_task` and `next_action` at the first
actual dispatch; `absent` means none of the fixture aliases matched, not that a
model judged the actor's intent. Missing config or unobserved inputs are
`unknown`. Join `search_sent` to the server receipt by `callId`, require one of
each, then join `search_settled` to the pi `search` by `traceId`. Do not use
nearest timestamps or infer search intent from the server's response.

For this comparison use `captureRequestCoverage: true` with `responsesEndpoint`
and add the expected `axisId` to each fixture reference (where applicable).
Keep `captureUmlChoiceExcerpts` off. The masked `search` event includes pinned
candidate coverage and plan references without action labels. Match the
provider `requestId` across `model_request_observed` and `inline_delivered` or
`delivered`, then compare their sequence to the earliest matching `action`
within that `runId`. `no_verified_full_body` means at least one accepted
request was observed before action without a verified full-body delivery;
`unobserved` means the available evidence cannot make that distinction.
For `uml-select` in #231 and compound case 1, set `umlSelectionBounds: true`
on both sides. This ignores `uml-select` returned by the legacy `actionSteps`
callback, leaving the other steps untouched. The first allowlisted UML type
name in visible assistant text (including headings and examples) is the early
boundary. The hard boundary is the first intercepted `write`, `edit` or
`apply_patch` input containing supported diagram syntax with a statement;
unsupported authoring paths are not inferred. A verified body before the first
mention and before any observed writing is `on_time`; a body after writing is
`late` even without a mention. Mention before delivery with no earlier writing
is `needs_review`. Without a delivery or usable boundary, do not count the run
as a pass. `requestEvidence` for this step describes the observed run, even when
the timing is late or unknown.

In bounds mode the observer does not log excerpts. Review `uml_mention` entries
using `runId`, the 1-based assistant message ordinal, 0-based content-block index,
1-based line and `atMs` in the authorized original. Compare event `seq`, not wall
clock, to the delivery event. `adoptionHint` is advisory; only a human can
resolve `needs_review` against the first actual type selection. Do not count
unresolved reviews as passes or persist a copy of the original text.

Apply the same observer and fixture, including fixed URI/digest, action matcher,
client, catalog, model and settings, on both sides. Do not count old logs that
lack these fields as negative evidence.
