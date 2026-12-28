# Connect Skillar from Cloudflare Agents

This example uses the Agents SDK `addMcpServer` method to connect to
`https://skillar.sh/mcp` with OAuth. It uses no shared Skillar credentials.
Each browser gets a fresh, secure, HTTP-only session cookie. The Worker uses
a SHA-256 hash of that cookie to select a Durable Object, where the SDK stores
that session's OAuth state and tokens. The redirect URI contains no session identifier.

## Run the example

Use Node 24 and a Cloudflare account with a `workers.dev` subdomain enabled.
Choose a unique Worker name in `wrangler.jsonc`, then run:

```sh
npm ci
npm run check
npx wrangler login
npm run deploy -- --env=""
```

For IYEN-77 dev verification, deploy the separate example environment with
`npm run deploy -- --env dev`. Open the HTTPS URL Wrangler reports for that
Worker, not the default example URL. The dev example connects to
`https://dev.skillar.sh/mcp` and accepts OAuth authorization only from
`https://dev.skillar.sh`. The default example still connects to production.
Start with fresh browser profiles and verify the OAuth redirect origin before
signing in.

For a local UI smoke test, use
`npm run dev -- --local-protocol https` instead. The example is for short-lived
verification: it does not provide a production application login, rate limits,
or session cleanup. Do not keep a shared verification deployment online longer
than needed or connect an account with sensitive skills.

**Connect Skillar** starts dynamic client registration and redirects to Skillar
when the SDK reports `authenticating`. Sign in and approve in the same browser
session. Skillar returns to `/oauth/callback`, where the SDK validates OAuth state
and exchanges the authorization code with PKCE. On OAuth return and the first
visit after a Worker redeploy, the page waits for MCP connection and tool
discovery before showing the search form. If the connection is still in progress
after the bounded wait, the page offers a status check. `mcp-auth` already
supports registration for an HTTPS callback and checks the registered URI;
no Skillar callback policy change is needed.

To verify readiness on `workers.dev`, use a known searchable skill. Start with
an unconnected browser session, complete OAuth, and search from the returned
page without refreshing. Then close the tab, redeploy the same Worker without
changing its bindings, and open the URL again in the same browser profile.
Search for the same skill without refreshing or reauthorizing. For each path,
record the deployed version, time to the search form, and search result.

## Retry an unavailable pack or set

If the pack load or a required member read fails, the example returns no
members. After checking access, connection, pinned versions and member
conditions, choose **Retry same pack** on the error page. This loads the same
URI and digest once without searching again. A JSON client can likewise POST
its `retry_id` as the URL-encoded `id` field to `/retry-pack` in the same browser
session. Each retry ID can be used only once; if the retry fails, the response
offers a new retry for the same pack. Starting a new search discards the
previous retry, so don't use the search form to retry a pack.

A set from a read plan works the same way: if any applicable read fails, the
example returns none of it, and **Retry same set** rereads the same pinned
references without searching.

## Verify two accounts on the same deployment

1. Prepare two Skillar test accounts, A and B, with search providers configured.
   Publish a test-only private skill per account. Give each skill a distinct
   search phrase and body marker. Do not share the skills. Use two independent
   browser profiles (two tabs in one profile share the same cookie).
2. Connect both profiles to the same Worker URL and sign in to the respective
   accounts. Confirm both profiles reach the connected screen. In each Skillar
   account, assign its own test skill version to its new OAuth connection using
   the [skill shelf](../../docs/private-mcp.md). OAuth alone does not assign a
   private skill to a connection.
3. In each profile, search for its own test skill and copy its exact resource
   URI from the result. Read the URI in that profile and verify its body marker.
4. In each profile, search with the other profile's successful task and next action. A search
   error is not a pass: the search must complete without the other skill in the
   results (`isError` must not be `true`). Then submit the other profile's exact
   URI from step 3 to **Read skill**. Expect HTTP `404` with only
   `{"error":"private_resource_unavailable"}` and no skill body. Repeat both
   ways. Skillar uses the same response for missing and inaccessible private
   resources, so the owner's successful read of the same URI is required.
   If the cross-account read returns `502` or any other error, it is not a pass.
5. Record the deployment URL, deployed commit, and the account-labeled outcomes
   for connection, own search/read and cross-account search/read. For a denied
   read, record only the status and marker above. Do not record cookies,
   callback URLs, authorization codes, tokens, or skill bodies.
6. Disconnect both sessions, revoke both example OAuth connections in Skillar,
   and remove the example Worker after verification. Disconnecting the example
   clears the local connection; it does not revoke the Skillar grant.
