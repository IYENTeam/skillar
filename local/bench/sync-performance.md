# CDC hook latency benchmark

Run manually on the team's designated ARM64 Mac mini (Mac16,10, Apple M4;
macOS 26.6.2, build 25G83, and Bun 1.4.5 at setup). Reserve a quiet measurement
window: do not run CI, builds, or other workloads on the Mac during measurement.
A shared runner is not a substitute.

From a clean checkout of the review SHA, prepare the build before measuring:

```sh
(cd shared && bun install --frozen-lockfile && bun run build)
(cd site && bun install --frozen-lockfile)
(cd local && bun install --frozen-lockfile && bun run build)
```

Once the machine is quiet, run from the repository root in a POSIX shell:

```sh
sha=$(git rev-parse HEAD)
log=$(mktemp "/tmp/skillar-sync-hook-${sha}.XXXXXX")
{
  printf 'started_utc=%s\nsha=%s\n' "$(date -u +%FT%TZ)" "$sha"
  uname -sm; sysctl -n hw.model machdep.cpu.brand_string; sw_vers; bun --version
  (cd local && bun run bench:sync-hook)
  rc=$?
  printf 'exit=%s\n' "$rc"
} > "$log" 2>&1
printf 'Run log: %s\n' "$log"
```

The benchmark uses two fresh on-disk SQLite stores. Only the baseline has the
CDC triggers removed. Each receives the same synthetic Claude Code
`UserPromptSubmit` for session `latency`, cwd `/fixture`, prompt `measure hook`,
and a fixed ingest clock. Each variant warms up with 20 calls, then collects
200 samples with alternating variant order. Only entry to return of
`ingestHook` is measured. The p95 is the 190th sample in ascending order
(nearest rank). Diagnostics include both p95s, their difference, and SQLite
settings. The fixture also verifies accepted events and empty outbox and stream
tables.

A valid run passes only when CDC p95 is strictly below 10 ms and the existing
added-p95 budget (CDC p95 minus baseline p95) is strictly below 2 ms. Crossing
either limit is a failure. A missing run or an error that invalidates the
measurement is unverified. Before requesting acceptance, attach the run log and
record the SHA, UTC time, baseline p95, CDC p95, added p95 and verdict in a PR
comment. Keep one record per attempt, including failures and errors. If the
review SHA changes, measure again and append rather than replacing earlier records.

Shared `bun run test` runs the CDC boundary test, not this benchmark. It checks
calls to the current sync spool entry points and HTTP/fetch transport, plus the
SQLite journal and outbox state. Update the observation points if the sync
implementation adds a new spool or transport entry point.
