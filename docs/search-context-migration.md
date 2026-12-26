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
Until the cutoff, `tools/list` no longer shows `query`, a `query`-only request still works, and a request with
both context fields ignores any `query` sent with them.
Only `search_skills` is changing; keep using the advertised inputs for `search_packs`.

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
  or the [local daemon](../local/README.md). For local Codex stdio, follow
  [Local daemon over stdio](../clients/codex/README.md#local-daemon-over-stdio).
- **Team Worker and the Codex stdio bridge (`server/`):** Redeploy the Worker and rebuild
  the bridge before installing the updated loader, so that both fields are advertised.

### If an installer refuses to overwrite a file

The pi, oh-my-openagent and agy installers do not replace a file that differs from
the one they ship, whether it is an older copy or your own edit. They stop with
`A different file exists at …` before writing anything.

1. Move the file named in the error out of the extension, skill or rules folder.
2. Run the installer again. It names one file at a time, so repeat until it succeeds.
3. If you had edited the file, copy your changes into the new one.

The standalone Codex installer (`bun clients/codex/install.mjs`) stops the same way
with `A different skill exists at …`; follow the same steps. Its `--plugin` update
replaces the plugin and keeps a source backup, so it does not need them.
Gajae Code reports `A different Skillar bundle is installed`; follow
[Diagnose, update, and remove](../clients/gajae-code/README.md#diagnose-update-and-remove).
`skillar init` does not stop on an older extension file: it replaces the file and
keeps the original under `backups/` in the Skillar home (`~/.skillar` by default).

## Verify from a fresh client session

1. Run a search on a task that matches skills available to the connected account
   or indexed by the local daemon. Confirm that the actual `tools/call` to `search_skills`
   contains both context fields and does not contain `query`.
2. For the input transition, confirm the result includes a non-empty recommendation
   `reason`. An empty list or `abstained.reason` does not verify this. The separate
   single-skill or ordered-set recommendation contract is not part of this preview.
   The team Worker and the Codex stdio bridge (`server/`) do not return `reason`.
   For those two paths, confirm instead that the call contains both context fields
   and no `query`, that it did not fail, and that `skills` is non-empty for a task
   matching a published skill.
3. When recording verification, keep the client version, connection path,
   context field names and recommendation reasons. Leave out credentials and private content.

Hosted removal will happen no sooner than seven days after the announced notice.
Check the release notes for the hosted cutover time and the local removal version.
An existing local installation changes behavior only when updated to that release.
