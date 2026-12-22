# Infrastructure environments

| Resource | Dev | New prod (no cutover) |
| --- | --- | --- |
| Pages | `skillar-dev-web-pages` | `skillar-prod-web-pages` |
| MCP Worker | `skillar-dev-mcp-worker` | `skillar-prod-mcp-worker` |
| Auth Worker | `skillar-dev-auth-worker` | `skillar-prod-auth-worker` |
| Activity Worker | `skillar-dev-activity-worker` | `skillar-prod-activity-worker` |
| Workflow | `skillar-dev-report-flow-wf` | `skillar-prod-report-flow-wf` |
| Accounts D1 | `skillar-dev-accounts-d1` | `skillar-prod-accounts-d1` |
| Activity D1 | `skillar-dev-activity-d1` | `skillar-prod-activity-d1` |
| Auth KV | `skillar-dev-auth-kv` | `skillar-prod-auth-kv` |
| Skills R2 | `skillar-dev-skills-r2` | `skillar-prod-skills-r2` |
| Activity R2 | `skillar-dev-activity-raw-r2` | `skillar-prod-activity-raw-r2` |
| Google OAuth | `skillar-dev-auth-oauth` | `skillar-prod-auth-oauth` |
| GitHub environment | `skillar-dev` | `skillar-prod` |

`AccountHub` and `PrivateSkillCatalog` keep their class names and binding keys in each activity Worker. The existing `production` deployment stays unchanged.

## Static validation

Run `bun scripts/check-env-parity.mjs`. It compares the public Worker templates, not deployed settings or private configuration. Binding kinds, keys, DO classes and `vars` keys must match, with explicit exceptions. Activity `env.dev` and isolated `env.prod` both set: `PUBLIC_ORIGIN` sets the private skill and pack issuer, and `ALLOW_UNPUBLISHED_PUBLIC_CATALOG` permits hosted private skill search when the bound public bucket has no `current.json`. It does not suppress invalid release data or storage errors. Once a public release is published it is included as usual. This fallback does not seed a public release. All dev Workers must explicitly set `PUBLIC_ORIGIN` to `https://dev.skillar.sh`. The dev MCP Worker sets `MCP_PACK_RECOMMENDATION_PREVIEW` to `"1"` for IYEN-77 verification of both single-skill and pinned-pack responses; the default and new prod templates omit it. Resource names and IDs, the dev origin, the rate limiter namespace (`2001` in dev, `1001` in the default template, `3001` in new prod), and cron schedules intentionally differ. The check requires explicit `crons: []` in dev and new prod for Activity and Auth so scheduled writes cannot race either binding audit. The first dev deployment also keeps feature activation off. Pages uses separate `site/wrangler.<env>.jsonc.example` templates because each environment is a distinct Pages project. The named dev and new prod configs contain provisioned resource IDs, not credentials.

The dev Activity Worker sets `MCP_SEARCH_PROVIDER_DIAGNOSTICS` to `"1"`. For hosted MCP contextual searches that call the provider, filter its logs by `mcp_search_provider_failure` and `mcp_search_provider_success`. Success means the Worker accepted the provider response, not that MCP returned a recommendation. Failures retain their fixed stage. Both events record the provider request budget start (`startedAtMs`, Unix milliseconds) and total elapsed time (`elapsedMs`). `headersElapsedMs` and `bodyElapsedMs` are measured from that same start and are omitted when the corresponding milestone was not observed. A timeout without a header milestone does not establish that LiteLLM never received the request. Correlate using the validated `completionId` when available; otherwise use start time and HTTP status if present, and leave ambiguous matches unresolved. Logs omit bodies, header values, raw errors, credentials and account identifiers. The default and new prod templates omit this flag.

## Live checks before writes

Record the checked source SHA, Cloudflare version and Pages deployment IDs, and the observed targets for that deployment. Verify D1 and KV IDs against provisioned dev inventory, R2 bucket names, service and DO targets, Workflow, site and MCP addresses, and the Google OAuth client and registered redirects. Repeat after binding changes. Do not seed, copy, or run write smoke tests when any target is unknown or points outside dev. This check does not query existing production stores. The only permitted existing production data read is the read-only copy of public skill artifacts to dev. Record new prod bindings separately and keep existing production traffic, settings and data untouched.

The site Google callback is `/auth/google/callback`: dev uses `https://dev.skillar.sh/auth/google/callback`. For the new prod client, use the same callback path on the verified new Pages origin only (the template assumes `https://skillar-prod-web-pages.pages.dev`); do not register the active production domain in this rollout.

## Dev-only QA sign-in

1. In Cloudflare Zero Trust, create a self-hosted Access app for `dev.skillar.sh/auth/dev-qa` only. Enable email one-time PIN and use an Allow policy for the approved QA operators' individual email addresses. Do not add Bypass, Service Auth, or an entire email domain. No other dev path or production hostname should be covered by this app.
2. On `skillar-dev-web-pages` only, set `DEV_QA_ACCESS_TEAM` to the team's `cloudflareaccess.com` subdomain (without the suffix), `DEV_QA_ACCESS_AUDIENCE` to the app's AUD tag, and `DEV_QA_ACCESS_EMAILS` to the same comma-separated approved emails. Keep that list in a Pages secret, not in Git. The dev template provides `DEV_QA_LOGIN_ENABLED`; the route remains unavailable if any required setting is absent. Keep the dev `SESSION_KEY` separate from production, and verify the live D1 and service bindings before anyone signs in.
3. Share `https://dev.skillar.sh/auth/dev-qa` with approved QA operators. After Access authentication, choose QA A or B. Use separate browser profiles for the two accounts and open the CLI-provided device approval URL in the corresponding signed-in profile. The test accounts have stable IDs; there is no post-QA wholesale purge. Record the dev SHA and redacted evidence; never record Access JWTs, cookies, device codes, or credentials.
4. Confirm an unapproved user cannot reach account selection, both accounts can sign in, and the existing device approval flow works against dev. Removing `DEV_QA_ACCESS_EMAILS` and redeploying closes issuance. This does not revoke already-issued Skillar sessions or device credentials; sign out and use the existing device revocation flow when immediate cleanup is needed.

## Approved dev deployment

1. Configure `skillar-dev` to permit only the `main` workflow ref, require an independent reviewer, and disable admin bypass. Set the environment variable `CLOUDFLARE_ACCOUNT_ID` and its scoped secret `CLOUDFLARE_API_TOKEN` there. A tag is a source selector, not a ref allowed to run the deployment workflow. Do not put deploy credentials in repository-wide secrets.
2. After review of the exact source SHA, use `refs/heads/main` or have the deployment owner create a `v*` tag at that commit. Do not use a tag at a raw PR SHA that lacks the integrated dev workflow/configs. For an unmerged change, review the exact integration SHA (including the dev infrastructure) before tagging it.
3. Dispatch **Runtime validation** at that source ref. Use its successful run ID, full source ref, and 40-character SHA to dispatch **Dev deployment** from `main`. A PR run is not accepted. The gate resolves the ref and matches the run's workflow, source, and successful jobs before requesting environment approval. The environment reviewer must confirm the independent review record covers the exact SHA shown in the job summary (including the build scripts and dev configs). Reject if the ref or review cannot be confirmed. The checkout is pinned to that SHA even if the ref later moves.
4. Before deploying any Worker or Pages, the `skillar-dev` job checks the pinned checkout's `ACCOUNTS` bindings against the provisioned dev D1 ID, the dev Pages production slot, the current canonical production deployment snapshot fetched by its full ID, and D1 metadata. If the target is missing or differs, stop without running SQL. Correct the dev Pages binding before retrying. A project with no canonical deployment cannot use this job. For first-time setup, have the Cloudflare operator verify the dev project and D1 name and UUID, initialize that dev D1 from a reviewed SHA after confirming the target, and establish a dev-only Pages deployment with features and cron off. Verify the canonical deployment binding before using the normal workflow. Do not use the bootstrap procedure to bypass a failed lookup or a mismatched existing deployment. The job checks the D1 migration ledger against `site/migrations` from that checkout, applies pending files to the verified dev account database only, then reads the ledger again. A failed application, unreadable ledger, or remaining migration blocks deployment. Review pending migrations for compatibility with the currently deployed version; a failed run can leave earlier files applied and does not roll them back. Existing production and new prod D1 are out of scope.

   The same gate verifies the pinned `ACTIVITY` binding and the active dev Activity Worker deployment. It checks the D1 ID in every version receiving traffic and the name and ID in D1 metadata. It verifies both databases before any SQL and checks `worker/activity-migrations` against the Activity migration ledger. Failed lookups, target mismatches, failed applies, and incomplete or unreadable ledgers block Worker and Pages deployment. A brand-new Activity Worker also needs a separate dev bootstrap: verify its dev D1 name and ID, initialize from the reviewed SHA, deploy the dev-only Worker with features and cron off, and verify the active version binding before using the normal deploy workflow. Do not use bootstrap for an existing deployment with a failed or mismatched binding check.
5. Record the Workers' observed version IDs and SHA annotations and the Pages deployment ID and commit hash. The workflow does not set OAuth secrets or seed data. Passing the D1 gate is not the post-deployment isolation audit: stop before seeding, public-skill copying, or write smoke tests until the live checks above pass. Treat the MCP URL and account access procedure as unverified until the deployed topology and both accounts have been checked.

## Dev DO rehearsal

See [Dev Durable Object transfer and restore](dev-do-rehearsal.md). The rehearsal uses separate dev-only Workers and is not part of the standard deploy job.

## Site validation (local)

From a clean checkout with the CI toolchain, run `(cd site && npm run ci)` and record the result in the PR. This installs dependencies, runs the site unit tests, checks all three TypeScript configs and builds `dist`. After preparing local-only Pages bindings, use `(cd site && npm run dev:pages)` for a Pages smoke test. Runtime CI still installs site dependencies needed by Worker and local packages; it does not run the standalone site test or build job.
