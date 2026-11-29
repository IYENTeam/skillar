# skillar desktop

A Tauri v2 shell for skillar. It bundles the single-executable `skillar` sidecar (built by `local/build-sidecars.mjs`) and shows five screens backed by the local daemon on `127.0.0.1:8799`:

| Screen | Data source |
| --- | --- |
| Catalog | `GET /api/skills` |
| Skill detail (+ `skillar://install/...` sheet) | `GET /api/skills`, `GET /api/sessions` |
| Agents | bundled `skillar doctor --json` |
| Sessions | `GET /api/sessions` (this machine) |
| Settings | `GET /healthz`, `skillar doctor --json`, `skillar sync status` |

The webview never talks to the daemon directly. The daemon's `localOnly` guard refuses a `tauri://` origin, so the Rust side proxies only `GET /healthz` and `GET /api/*` and attaches the bearer token from `~/.skillar/token`. `/mcp`, `/ingest/*`, and every write stay out of reach. The sidecar runs only the allowlisted commands `doctor --json`, `sync status`, and `service install`. The last one is offered only while the daemon is unreachable.

## Build (macOS arm64)

```sh
cd shared && bun install --frozen-lockfile && bun run build && cd ..
(cd site && bun install --frozen-lockfile)
(cd local && bun install --frozen-lockfile)
bun scripts/build-theme.mjs
(cd local && bun run build && bun run build:sidecars darwin-arm64)
cd desktop && bun install --frozen-lockfile && bun run build:app
```

The outputs are `src-tauri/target/release/bundle/macos/skillar.app` and `bundle/dmg/skillar_<version>_aarch64.dmg`.

Checks: `bun run typecheck`, `bun run test`, and `cargo fmt --check && cargo clippy --all-targets -- -D warnings && cargo test` in `src-tauri/`.

## Opening the unsigned build

This build is not signed or notarized. On the first launch, macOS Gatekeeper reports that the app "cannot be opened because the developer cannot be verified". To open it:

1. Drag `skillar.app` from the DMG into Applications.
2. In Finder, Control-click (or right-click) `skillar.app` and choose **Open**, then choose **Open** again in the dialog.

On macOS 15 and later, if no Open button appears, open the app once, then go to System Settings → Privacy & Security and choose **Open Anyway** next to the skillar message.

## Not in this build

- Sessions from other machines. This needs a cloud read path that device tokens can use. The current `/api/dashboard/sessions*` routes accept only browser sessions.
- Adding a skill from a README badge. The sheet opens and validates the link, but the GitHub fetch and upload step is not implemented yet.
- Connecting and disconnecting agents from the app (use `skillar init` for now), signed auto-update, and moving the device token to the keychain.
