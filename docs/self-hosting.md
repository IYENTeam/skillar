# Deployment configuration

Tracked `site/wrangler.jsonc.example` and `worker/wrangler*.jsonc` are templates, not
production configuration. Resource IDs are synthetic and bucket names are
examples. Dry runs and tests use these templates; never deploy them unchanged.
Historical documentation and evidence use replacement deployment identifiers
and example hosts, not usable endpoints.

For the Google-account private MCP authorization/resource Workers and their
additional bindings, see [private account MCP](private-mcp.md).

## Local setup

1. Copy `site/wrangler.jsonc.example` to ignored `site/wrangler.jsonc`. Pages
   requires this default filename; it does not support a custom `--config`.
   Copy required Worker templates beside themselves with `.production` before
   `.jsonc` (for example, `worker/wrangler.activity.production.jsonc`). These files,
   `.dev.vars` and their variants are ignored. Keep a separate private backup.
2. Set your account, Worker/project names, D1 IDs, private R2 bucket names,
   OAuth KV namespace and exact domain routes in these private copies. Provision
   resources in your own Cloudflare account. Keep bindings such as `ACCOUNTS`,
   `ACTIVITY`, `ACTIVITY_RAW`, `SKILLS_BUCKET`, `OAUTH_KV`, `REPORT_FLOW` and
   `ACTIVITY_SERVICE` unchanged; set their resource targets for your installation.
   For hosted MCP public search, point `PUBLIC_SKILLS_BUCKET` on both the
   Activity and MCP resource Workers at the same published public release
   bucket. Roll out the resource Worker first so it can read the new result
   URIs before the Activity Worker starts returning them. Omit both bindings
   for private-only installations.
3. Set `PUBLIC_ORIGIN` to your exact HTTPS site origin. Set the optional
   `PUBLIC_ORIGIN_ALIAS` only if an additional host should authenticate. Set the
   same origins in the activity Worker config. Neither accepts wildcard hosts.
   The connector accepts an explicitly configured HTTPS origin; `skillar.sh`
   remains the default public product endpoint.
4. Register each site's exact `/auth/google/callback` URL in your Google Web
   OAuth client. Store `GOOGLE_CLIENT_ID`, `GOOGLE_CLIENT_SECRET` and a random
   `SESSION_KEY` (at least 32 bytes) as production Pages secrets. Store Worker
   credentials and `CONTENT_KEYRING` as Worker secrets, not config vars. Do not
   rotate an existing session key during a configuration-only deployment.
5. Run `node scripts/verify.mjs` from the repository root. Apply the Pages D1
   migrations and activity migrations to the correct databases using your
   private config and `--remote` before first activation. Resource creation and
   migration are separate from deploying code.

For Pages, build `shared`, then build and deploy from `site` so Functions are
included:

```sh
npm --prefix shared ci && npm --prefix shared run build
cd site
npm ci && npm test && npm run build
npx wrangler pages deploy dist --branch main
```

For the service-binding-only activity Worker:

```sh
cd worker
npm ci && npm run typecheck && npm test
npx wrangler deploy --config wrangler.activity.production.jsonc --keep-vars
```

Use `wrangler.oauth.production.jsonc` or `wrangler.team.production.jsonc` for
those deployments. The team config generator remains available for an initial
team installation; its generated file is also ignored. Never deploy a template
to restore production. `--keep-vars` preserves dashboard vars; Cloudflare
preserves secrets across code deployments. Keep the activity Worker private
(`routes: []`, `workers_dev: false`, `preview_urls: false`) and preserve its
existing ingest switch. No resource IDs or secret values belong in CI logs.

## GitHub Actions

The manually dispatched `Production deployment` workflow runs only on `main`.
It deploys one explicitly selected existing target. Pages and Activity share a
concurrency group so their binding check and deploy steps do not run concurrently.
The workflow does not provision Workers, turn on ingest, or run remote D1 migrations.

Configure a `production` environment and the following secrets:

- `CLOUDFLARE_API_TOKEN`: a narrowly scoped deploy token for your account,
  with Pages/Worker and required binding access.
- `SKILLAR_PRODUCTION_CONFIGS`: JSON object mapping each of the six ignored
  config paths listed in the workflow to its JSONC file contents as a string.
  Restore all six entries, even if a target is not currently deployed. Keep
  this bundle private; it contains infrastructure identifiers.

For Pages and Activity, set `CLOUDFLARE_ACCOUNT_ID`, `PRODUCTION_PAGES_PROJECT`,
and `PRODUCTION_ACTIVITY_WORKER` as `production` environment variables from the
currently serving `skillar.sh` deployment, independently of the deploy bundle.
The token must also be able to read Pages deployments, Worker deployments and
versions, and D1 metadata. Run with `bindings_only: true` once for each target
before authorizing a release. That mode never deploys. A normal deployment
rechecks immediately before deploying and stops on a mismatch or an unavailable
API. The check compares D1 UUIDs and names, R2 names (R2 bindings use names, not
D1-style UUIDs), and service destinations without printing private values.
The gate covers Pages and Activity only; other deploy targets are unchanged.

### Production D1 release check

After both binding checks pass, compare the approved source's migration files
with the applied ledger on the verified Accounts and Activity DBs. From the
respective `site` and `worker` directories, use the verified private configs:

```sh
# Read-only. Run the corresponding command from site/ and worker/.
npx --no-install wrangler d1 execute ACCOUNTS --config wrangler.jsonc --remote --command 'SELECT name FROM d1_migrations ORDER BY name' --json
npx --no-install wrangler d1 execute ACTIVITY --config wrangler.activity.production.jsonc --remote --command 'SELECT name FROM d1_migrations ORDER BY name' --json
```

Check that the configs point to `migrations` and `activity-migrations`,
respectively, and use the expected migration ledger. If both lists are clear,
proceed without applying SQL. If either list is not clear, stop and review the
pending SQL against the currently serving code. After separate approval, record a
D1 Time Travel recovery point and confirm rollback compatibility, apply only the
reviewed pending migrations with `d1 migrations apply` against the same verified
config, then query the ledger again before deploying Activity and Pages. Record the previous
Worker version and Pages deployment before deploying. Roll those versions back
first for an application regression if they are compatible with the schema.
Code rollback does not undo D1 changes. Do not automatically restore D1; a restore
can discard subsequent writes and needs a separate recovery decision.

Upload the bundle using stdin, never a command argument containing its values:

```sh
gh secret set SKILLAR_PRODUCTION_CONFIGS --repo OWNER/REPO < /private/configs.json
gh secret set CLOUDFLARE_API_TOKEN --repo OWNER/REPO < /private/deploy-token
gh workflow run deploy.yml --repo OWNER/REPO --ref main -f target=pages
```

The workflow creates ignored files with owner-only permissions and never
prints their contents. OAuth client secrets, session keys and content keys
remain in Cloudflare, not in the config bundle. An authenticated local
Wrangler deploy is also supported; it does not need the GitHub deploy token.

## Audit and history

The audit covered all tracked paths: configs, package scripts, CI, READMEs,
design documents, deployment records and test fixtures. Findings included a
Cloudflare account, D1 databases, OAuth KV, private R2 names, personal OAuth
app metadata and internal custom/Pages/Workers hosts. No real Google OAuth
client ID or personal email was confirmed in the tracked tree; fixture
addresses and client IDs are synthetic. Queue/DO binding types and ordinary
SQL `account_id` columns are not deployment identifiers.

Removing values from the current tree does not remove earlier commits. The
owner requested a separate all-branches-and-tags rewrite after this forward
fix merges, with a private mirror backup and coordinated pause before pushing.
Every affected commit and descendant changes SHA; collaborators must migrate
worktrees and PR heads without replaying the old history. Existing forks keep
their old objects, and GitHub pull-request refs/cached commit views may remain
reachable until GitHub Support purges them. Keep the old SHA list and Support
request private. No complete erasure is claimed by the forward fix.
