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

`AccountHub` and `PrivateSkillCatalog` keep their class names and binding keys in each activity Worker. GitHub environment names are repository settings, and the environment-scoped secret is named `WRANGLER_CONFIGS` because secret names cannot contain hyphens. The existing `production` deployment stays unchanged.

## Static validation

Run `bun scripts/check-env-parity.mjs`. It compares the public Worker templates, not deployed settings or the private deployment configuration. Binding kinds, keys, DO classes and `vars` keys must match. Values intentionally differ: resource names, placeholder IDs, the dev origin, and rate limiter namespace (`2001` in dev, `1001` in the default template). For the new prod templates the namespace is `3001`. Pages uses separate `site/wrangler.<env>.jsonc.example` templates because each environment is a distinct Pages project. Static configs keep public routes and feature activation off. Never deploy these placeholders to serve traffic.

## Live checks before writes

Record the checked source SHA, Cloudflare version and Pages deployment IDs, and the observed targets for that deployment. Verify D1 and KV IDs against provisioned dev inventory, R2 bucket names, service and DO targets, Workflow, site and MCP addresses, and the Google OAuth client and registered redirects. Repeat after binding changes. Do not seed, copy, or run write smoke tests when any target is unknown or points outside dev. This check does not query existing production stores. The only permitted existing production data read is the read-only copy of public skill artifacts to dev. Record new prod bindings separately and keep existing production traffic, settings and data untouched.

The site Google callback is `/auth/google/callback`: dev uses `https://dev.skillar.sh/auth/google/callback`. For the new prod client, use the same callback path on the verified new Pages origin only (the template assumes `https://skillar-prod-web-pages.pages.dev`); do not register the active production domain in this rollout.

Do not enable a secret-bearing deploy job until the `skillar-dev` environment has an explicit ref policy and approved manual deployment path. Use the same checked SHA for build and deploy, then record the observed version and commit metadata. Treat the MCP URL and account access procedure as unverified until the deployed topology and both accounts have been checked.

## Site validation (local)

From a clean checkout with the CI toolchain, run `(cd site && npm run ci)` and record the result in the PR. This installs dependencies, runs the site unit tests, checks all three TypeScript configs and builds `dist`. After preparing local-only Pages bindings, use `(cd site && npm run dev:pages)` for a Pages smoke test. Runtime CI still installs site dependencies needed by Worker and local packages; it does not run the standalone site test or build job.
