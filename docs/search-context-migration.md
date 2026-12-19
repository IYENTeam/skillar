# Migrate `search_skills` to task context

Update your integration to send both `current_task` and `next_action`.
For example, replace this old payload (shown only to identify what to remove):

```json
{"query":"review pull request","mode":"discovery"}
```

With these `search_skills` arguments:

```json
{"current_task":"Review a TypeScript checkout PR before merge to prevent rounding regressions in the totals module","next_action":"Inspect the totals.ts diff and its rounding tests","mode":"discovery"}
```

In `current_task`, explain what you are doing and why, with relevant code and environment.
In `next_action`, describe the concrete action you will take next. Omit secrets and conversation history. Remove `query`
from the payload entirely, including if it was sent together with the new fields.
Only `search_skills` is changing; keep using the advertised inputs for `search_packs`.

## Discover skills for a task

Before the first search, identify the parts of the request that may need different
skills. Include the goal and any relevant project or domain, deliverable format,
and tool or verification intent together in `current_task`. For example, to explain
how a project works with UML diagrams, include both the project and UML diagrams.
Use `next_action` for the concrete step you will take immediately next.

When the agent uses a once-per-task discovery policy, send all this context in that
one call. Do not run a separate search per part or retry when there is no relevant
recommendation. Continue the task without a skill in that case.

When multiple recommendations apply, read each relevant skill's full body using
its returned reference before starting the step it governs. Search results and
pack metadata do not count as reading the body. For a pack, follow the returned
member order, phases, and conditions.

## Update your client and configure search

- **Hosted:** Sign in to the [search provider settings](https://skillar.sh/dashboard/#search-provider)
  with the same account that authorized the MCP client. Add your compatible
  endpoint, model and API key, then check that the section shows a configured provider
  and the expected model. If search reports `search_provider_not_configured`, check
  which account the MCP client authorized. For `search_provider_unavailable` or
  `search_provider_timeout`, check endpoint access, model and credentials.
- **Local:** Configure the provider using `skillar search-provider set --base-url <url> --model <model>`
  and pass the API key through stdin, not as a command argument. Run this against
  the same installation and configuration home as the MCP daemon. If it is already
  running, restart the daemon before verifying. An empty result with a provider
  setup hint means the local provider still needs attention.
- Update your installation using its guide: [Cloudflare Agents](../clients/cloudflare-agents/README.md),
  [Codex](../clients/codex/README.md), [pi](../clients/pi/README.md), [OpenClaw](../clients/openclaw/README.md),
  [oh-my-openagent](../clients/oh-my-openagent/README.md), [Gajae Code](../clients/gajae-code/README.md),
  or the [local daemon](../local/README.md). For local Codex stdio, use the local daemon's
  `skillar mcp-stdio` connection and an installation that advertises the two new fields.

## Verify from a fresh client session

1. Run a search on a task that matches skills available to the connected account
   or indexed by the local daemon. Confirm that the actual `tools/call` to `search_skills`
   contains both context fields and does not contain `query`.
2. For the input transition, confirm the result includes a non-empty recommendation
   `reason`. An empty list or `abstained.reason` does not verify this. The separate
   single-skill or ordered-set recommendation contract is not part of this preview.
3. When recording verification, keep the client version, connection path,
   context field names and recommendation reasons. Leave out credentials and private content.

Hosted removal will happen no sooner than seven days after the announced notice.
Check the release notes for the hosted cutover time and the local removal version.
An existing local installation changes behavior only when updated to that release.
