import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { Database } from "bun:sqlite";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { distImport } from "./_helpers.mjs";
import { cliSandbox, runCli } from "./helpers/cli.mjs";

const { migrate, openDb } = await distImport("store/db.js");
const VERSION = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;

async function listen(handler) {
  const server = createServer(handler);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { port: server.address().port, close: () => new Promise((resolve) => server.close(resolve)) };
}

const fakeSkillar = () => listen((req, res) => {
  res.writeHead(req.url === "/healthz" || req.url === "/api/stats" ? 200 : 404, { "content-type": "application/json" });
  res.end(JSON.stringify({ ok: true, version: VERSION }));
});

async function freePort() {
  const s = await listen(() => undefined);
  await s.close();
  return s.port;
}

async function listenHerdr(socketPath, onSocket) {
  const sockets = new Set();
  const herdr = createNetServer((socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    onSocket(socket);
  });
  await new Promise((resolve) => herdr.listen(socketPath, resolve));
  return {
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => herdr.close(resolve));
    },
  };
}

async function fakeHerdr(sb) {
  const socketPath = join(sb.home, "herdr.sock");
  const herdr = await listenHerdr(socketPath, (socket) => socket.on("data", () => socket.end('{"id":"1","result":{"type":"pong","protocol":"1"}}\n')));
  sb.env.SKILLAR_HERDR_SOCKET = socketPath;
  return herdr;
}

function prepareHome(sb, port) {
  mkdirSync(sb.env.SKILLAR_HOME, { recursive: true, mode: 0o700 });
  writeFileSync(join(sb.env.SKILLAR_HOME, "config.json"), JSON.stringify({ port }) + "\n");
  openDb(join(sb.env.SKILLAR_HOME, "skillar.db")).close();
}

const check = (report, name) => report.checks.find((c) => c.name === name);

function assertSchema(report) {
  assert.equal(typeof report.ok, "boolean");
  assert.equal(report.version, VERSION);
  assert.ok(Array.isArray(report.checks) && report.checks.length > 0);
  for (const c of report.checks) {
    assert.equal(typeof c.name, "string");
    assert.ok(["ok", "warn", "fail", "skip"].includes(c.status), c.status);
    assert.equal(typeof c.detail, "string");
    if ("code" in c) assert.equal(typeof c.code, "string");
  }
  for (const name of ["service", "daemon", "remote_skillar", "token_mode", "fts5", "roots", "duplicates", "index_freshness", "hook_timeouts", "last_backup"]) {
    assert.ok(check(report, name), `missing check ${name}`);
  }
}

test("doctor --json with the daemon down exits 1 and reports daemon_unreachable", async (t) => {
  const sb = cliSandbox({ runtimes: [] });
  t.after(sb.cleanup);
  prepareHome(sb, await freePort());
  const r = await runCli(["doctor", "--json"], sb.env);
  assert.equal(r.code, 1, r.output);
  const report = JSON.parse(r.stdout);
  assertSchema(report);
  assert.equal(report.ok, false);
  assert.equal(check(report, "daemon").code, "daemon_unreachable");
  assert.equal(check(report, "service").status, "skip");
});

test("doctor --json with the daemon up exits 0; no backups reports last_backup: none without failing", async (t) => {
  const sb = cliSandbox({ runtimes: [] });
  const daemon = await fakeSkillar();
  const herdr = await fakeHerdr(sb);
  t.after(async () => { await daemon.close(); await herdr.close(); sb.cleanup(); });
  prepareHome(sb, daemon.port);
  const r = await runCli(["doctor", "--json"], sb.env);
  assert.equal(r.code, 0, r.output);
  const report = JSON.parse(r.stdout);
  assertSchema(report);
  assert.equal(report.ok, true);
  assert.equal(check(report, "daemon").status, "ok");
  assert.equal(check(report, "token_mode").status, "ok");
  assert.equal(check(report, "fts5").status, "ok");
  assert.equal(check(report, "index_freshness").status, "ok");
  assert.deepEqual(check(report, "last_backup"), { name: "last_backup", status: "ok", detail: "none" });
  const text = await runCli(["doctor"], sb.env);
  assert.equal(text.code, 0, text.output);
  assert.match(text.stdout, /last_backup: none/);
});

test("doctor warns only when no search provider is configured and never prints the key", async (t) => {
  const sb = cliSandbox({ runtimes: [] });
  t.after(sb.cleanup);
  prepareHome(sb, await freePort());
  const env = { ...sb.env };
  for (const key of ["SKILLAR_SEARCH_BASE_URL", "SKILLAR_SEARCH_MODEL", "SKILLAR_SEARCH_API_KEY"]) delete env[key];
  const fixture = { SKILLAR_SEARCH_BASE_URL: "https://provider.example/v1", SKILLAR_SEARCH_MODEL: "test-model", SKILLAR_SEARCH_API_KEY: "doctor-fixture-key" };
  const run = async (extra = {}) => {
    const r = await runCli(["doctor", "--json"], { ...env, ...extra });
    assert.doesNotMatch(r.output, /doctor-fixture-key/);
    return check(JSON.parse(r.stdout), "search_provider");
  };

  const missing = await run();
  assert.equal(missing.status, "warn");
  assert.equal(missing.code, "search_provider_not_configured");
  assert.match(missing.detail, /returns no results.*skillar search-provider set --base-url/);
  assert.equal((await run({ SKILLAR_SEARCH_MODEL: "test-model" })).status, "warn");
  assert.equal((await run(fixture)).status, "ok");
  writeFileSync(join(env.SKILLAR_HOME, "search-provider.json"), JSON.stringify(fixture), { mode: 0o600 });
  assert.equal((await run()).status, "ok");
});

test("doctor lists sibling skill families in text and --json", async (t) => {
  const sb = cliSandbox({ runtimes: [] });
  const daemon = await fakeSkillar();
  t.after(async () => { await daemon.close(); sb.cleanup(); });
  prepareHome(sb, daemon.port);
  const skills = join(sb.home, "skills");
  for (const name of ["re0", "re0-loop", "re0-work", "solo"]) {
    mkdirSync(join(skills, name), { recursive: true });
    writeFileSync(join(skills, name, "SKILL.md"), `---\nname: ${name}\ndescription: test skill ${name}\n---\nbody\n`);
  }
  writeFileSync(join(sb.env.SKILLAR_HOME, "config.json"), JSON.stringify({ port: daemon.port, roots: [{ id: "t", path: skills }] }) + "\n");
  const r = await runCli(["doctor", "--json"], sb.env);
  const report = JSON.parse(r.stdout);
  assert.deepEqual(report.families, [{ id: "re0", members: ["re0", "re0-loop", "re0-work"] }]);
  assert.equal(check(report, "skill_families").detail, "re0: re0, re0-loop, re0-work");
  const text = await runCli(["doctor"], sb.env);
  assert.match(text.stdout, /skill_families: re0: re0, re0-loop, re0-work/);
});

for (const [label, json, release] of [
  ["text succeeds after release", false, true],
  ["JSON succeeds after release", true, true],
  ["JSON reports a timeout while still locked", true, false],
]) {
  test(`doctor lock: ${label}`, { timeout: 15000 }, async (t) => {
    const sb = cliSandbox({ runtimes: [] });
    const daemon = await fakeSkillar();
    const path = join(sb.env.SKILLAR_HOME, "skillar.db");
    const socketPath = join(sb.home, "herdr.sock");
    sb.env.SKILLAR_HERDR_SOCKET = socketPath;
    mkdirSync(sb.env.SKILLAR_HOME, { recursive: true, mode: 0o700 });
    writeFileSync(join(sb.env.SKILLAR_HOME, "config.json"), JSON.stringify({ port: daemon.port }));
    const db = new Database(path);
    try {
      migrate(db);
    } finally {
      db.close();
    }
    const locker = spawn(process.execPath, ["-e", `
      import { Database } from "bun:sqlite";
      const db = new Database(process.argv.at(-1));
      // A normal WAL write does not block readers.
      db.exec("BEGIN EXCLUSIVE");
      console.log("locked");
      for await (const _ of process.stdin) {}
      db.exec("ROLLBACK");
      db.close();
    `, "--", path], { stdio: ["pipe", "pipe", "inherit"] });
    const closed = once(locker, "close");
    let diagnosticStartedAt;
    let releaseTimer;
    const herdr = await listenHerdr(socketPath, (socket) => socket.once("data", () => {
      diagnosticStartedAt = performance.now();
      if (release) releaseTimer = setTimeout(() => locker.stdin.end(), 750);
      socket.end('{"id":"1","result":{"type":"pong","protocol":"1"}}\n');
    }));
    t.after(async () => {
      clearTimeout(releaseTimer);
      if (locker.exitCode === null) locker.stdin.end();
      await closed;
      await daemon.close();
      await herdr.close();
      sb.cleanup();
    });
    const [ready] = await Promise.race([once(locker.stdout, "data", { signal: AbortSignal.timeout(5000) }), closed]);
    assert.equal(String(ready).trim(), "locked");
    const probe = new Database(path, { readonly: true });
    try {
      assert.throws(() => probe.prepare("SELECT uri, manifest_digest FROM skills WHERE removed_at IS NULL").all(), { code: "SQLITE_BUSY" });
    } finally {
      probe.close();
    }

    const started = performance.now();
    const r = await runCli(json ? ["doctor", "--json"] : ["doctor"], sb.env, { timeout: 9000 });
    const now = performance.now();
    const elapsedMs = Math.round(now - started);
    const diagnosticMs = Math.round(now - diagnosticStartedAt);
    t.diagnostic(JSON.stringify({ code: r.code, stdout: r.stdout, stderr: r.stderr, elapsedMs, diagnosticMs }));

    if (release) {
      assert.equal(r.code, 0, r.output);
      assert.ok(diagnosticMs >= 700 && diagnosticMs < 4900, `unexpected lock release timing: ${diagnosticMs}ms`);
      assert.deepEqual(await closed, [0, null]);
      if (json) {
        const report = JSON.parse(r.stdout);
        assertSchema(report);
        assert.equal(report.ok, true);
        assert.equal(check(report, "index_freshness").status, "ok");
      } else {
        assert.match(r.stdout, /\[ok\] index_freshness:/);
        assert.match(r.stdout, /doctor: all checks passed/);
      }
    } else {
      assert.equal(locker.exitCode, null, "lock holder must outlive doctor");
      assert.equal(r.code, 1, r.output);
      const report = JSON.parse(r.stdout);
      assertSchema(report);
      assert.equal(report.ok, false);
      const freshness = check(report, "index_freshness");
      assert.equal(freshness.status, "fail");
      assert.equal(freshness.code, "index_lock_timeout");
      assert.match(freshness.detail, /locked.*5000 ms/);
      assert.ok(diagnosticMs >= 4900 && diagnosticMs <= 7000, `unexpected lock timeout: ${diagnosticMs}ms`);
    }
  });
}

test("doctor reports a listener that is not skillar", async (t) => {
  const sb = cliSandbox({ runtimes: [] });
  const other = await listen((req, res) => { res.writeHead(200); res.end("hello"); });
  t.after(async () => { await other.close(); sb.cleanup(); });
  prepareHome(sb, other.port);
  const r = await runCli(["doctor", "--json"], sb.env);
  assert.equal(r.code, 1);
  assert.equal(check(JSON.parse(r.stdout), "daemon").code, "not_skillar");
});

test("doctor flags a skillar hook timeout above 5 s as hook_timeout_too_long", async (t) => {
  const sb = cliSandbox({ runtimes: [".claude"] });
  const daemon = await fakeSkillar();
  t.after(async () => { await daemon.close(); sb.cleanup(); });
  prepareHome(sb, daemon.port);
  const hook = { type: "command", command: '"/usr/bin/node" "/x/packs/hook-post.mjs" claude-code', timeout: 600 };
  writeFileSync(join(sb.home, ".claude", "settings.json"), JSON.stringify({ hooks: { PostToolUse: [{ matcher: "Skill", hooks: [hook] }] } }));
  const r = await runCli(["doctor", "--json"], sb.env);
  assert.equal(r.code, 1);
  const c = check(JSON.parse(r.stdout), "hook_timeouts");
  assert.equal(c.status, "fail");
  assert.equal(c.code, "hook_timeout_too_long");
  assert.match(c.detail, /600s/);
});

test("a remote skillar registration is a warning, not a failure", async (t) => {
  const sb = cliSandbox({ runtimes: [".gemini"] });
  const daemon = await fakeSkillar();
  const herdr = await fakeHerdr(sb);
  t.after(async () => { await daemon.close(); await herdr.close(); sb.cleanup(); });
  prepareHome(sb, daemon.port);
  const init = await runCli(["init", "--no-service", "--runtime", "gemini"], sb.env);
  assert.equal(init.code, 0, init.output);
  const settingsPath = join(sb.home, ".gemini", "settings.json");
  const settings = JSON.parse(readFileSync(settingsPath, "utf8"));
  settings.mcpServers.gisul = { httpUrl: "https://deployment-9.example.test/mcp" };
  writeFileSync(settingsPath, JSON.stringify(settings, null, 2) + "\n");

  const r = await runCli(["doctor", "--json"], sb.env);
  assert.equal(r.code, 0, r.output);
  assert.ok(r.stdout, `doctor returned no JSON: ${r.stderr}`);
  const report = JSON.parse(r.stdout);
  const remote = check(report, "remote_skillar");
  assert.equal(remote.status, "warn");
  assert.equal(remote.code, "remote_skillar_registered");
  assert.match(remote.detail, /gemini/);
  assert.notEqual(check(report, "last_backup").detail, "none");
});

test("doctor fails with token_mismatch when /api/stats rejects this install's token", async (t) => {
  const sb = cliSandbox({ runtimes: [] });
  const seen = [];
  const foreign = await listen((req, res) => {
    seen.push(req.url);
    const healthy = req.url === "/healthz";
    res.writeHead(healthy ? 200 : 401, { "content-type": "application/json" });
    res.end(JSON.stringify(healthy ? { ok: true, version: VERSION } : { error: "unauthorized" }));
  });
  t.after(async () => { await foreign.close(); sb.cleanup(); });
  prepareHome(sb, foreign.port);
  const r = await runCli(["doctor", "--json"], sb.env);
  assert.equal(r.code, 1, r.output);
  const c = check(JSON.parse(r.stdout), "daemon");
  assert.equal(c.status, "fail");
  assert.equal(c.code, "token_mismatch");
  assert.match(c.detail, /another skillar instance|rotated/);
  assert.deepEqual(seen, ["/healthz", "/api/stats"]);
});

test("doctor sends this install's bearer token to /api/stats and reports ok on 200", async (t) => {
  const sb = cliSandbox({ runtimes: [] });
  let auth;
  const herdr = await fakeHerdr(sb);
  const daemon = await listen((req, res) => {
    if (req.url === "/api/stats") auth = req.headers.authorization;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, version: VERSION }));
  });
  t.after(async () => { await daemon.close(); await herdr.close(); sb.cleanup(); });
  prepareHome(sb, daemon.port);
  const r = await runCli(["doctor", "--json"], sb.env);
  assert.equal(r.code, 0, r.output);
  assert.equal(check(JSON.parse(r.stdout), "daemon").status, "ok");
  const token = readFileSync(join(sb.env.SKILLAR_HOME, "token"), "utf8").trim();
  assert.ok(token.length > 0);
  assert.equal(auth, "Bearer " + token);
});

test("doctor herdr check accepts a pong from the configured unix socket", async (t) => {
  const sb = cliSandbox({ runtimes: [] });
  const daemon = await fakeSkillar();
  const socketPath = join(sb.home, "herdr.sock");
  const herdr = await listenHerdr(socketPath, (socket) => {
    let request = "";
    socket.on("data", (chunk) => {
      request += chunk.toString();
      if (request.includes("\n")) socket.end('{"id":"1","result":{"type":"pong","protocol":"1"}}\n');
    });
  });
  t.after(async () => { await daemon.close(); await herdr.close(); sb.cleanup(); });
  prepareHome(sb, daemon.port);
  sb.env.SKILLAR_HERDR_SOCKET = socketPath;
  const r = await runCli(["doctor", "--json"], sb.env);
  assert.equal(r.code, 0, r.output);
  const c = check(JSON.parse(r.stdout), "herdr");
  assert.equal(c.status, "ok");
  assert.match(c.detail, /protocol 1/);
});

test("doctor herdr check fails for an unreachable configured socket", async (t) => {
  const sb = cliSandbox({ runtimes: [] });
  t.after(sb.cleanup);
  prepareHome(sb, await freePort());
  sb.env.SKILLAR_HERDR_SOCKET = "/nonexistent";
  const r = await runCli(["doctor"], sb.env);
  assert.equal(r.code, 1, r.output);
  assert.match(r.stdout, /\[fail\] herdr: install herdr and start it: herdr/);
});

test("doctor herdr check rejects a malformed socket reply", async (t) => {
  const sb = cliSandbox({ runtimes: [] });
  const socketPath = join(sb.home, "herdr.sock");
  const herdr = await listenHerdr(socketPath, (socket) => {
    socket.on("data", () => socket.end('{"id":"1","result":{"type":"unexpected"}}\n'));
  });
  t.after(async () => { await herdr.close(); sb.cleanup(); });
  prepareHome(sb, await freePort());
  sb.env.SKILLAR_HERDR_SOCKET = socketPath;
  const r = await runCli(["doctor"], sb.env);
  assert.equal(r.code, 1, r.output);
  assert.match(r.stdout, /\[fail\] herdr: install herdr and start it: herdr/);
});

test("doctor herdr check rejects a truncated reply followed by EOF", async (t) => {
  const sb = cliSandbox({ runtimes: [] });
  const socketPath = join(sb.home, "herdr.sock");
  const herdr = await listenHerdr(socketPath, (socket) => {
    socket.on("data", () => socket.end('{"id":"1","result":'));
  });
  t.after(async () => { await herdr.close(); sb.cleanup(); });
  prepareHome(sb, await freePort());
  sb.env.SKILLAR_HERDR_SOCKET = socketPath;
  const r = await runCli(["doctor"], sb.env);
  assert.equal(r.code, 1, r.output);
  assert.match(r.stdout, /\[fail\] herdr: install herdr and start it: herdr \(herdr closed the socket before replying\)/);
});

test("doctor herdr check rejects an empty socket close", async (t) => {
  const sb = cliSandbox({ runtimes: [] });
  const socketPath = join(sb.home, "herdr.sock");
  const herdr = await listenHerdr(socketPath, (socket) => {
    socket.on("data", () => socket.end());
  });
  t.after(async () => { await herdr.close(); sb.cleanup(); });
  prepareHome(sb, await freePort());
  sb.env.SKILLAR_HERDR_SOCKET = socketPath;
  const r = await runCli(["doctor"], sb.env);
  assert.equal(r.code, 1, r.output);
  assert.match(r.stdout, /\[fail\] herdr: install herdr and start it: herdr \(herdr closed the socket before replying\)/);
});

test("doctor herdr check fails when the socket never replies", async (t) => {
  const sb = cliSandbox({ runtimes: [] });
  const socketPath = join(sb.home, "herdr.sock");
  const herdr = await listenHerdr(socketPath, () => {});
  t.after(async () => { await herdr.close(); sb.cleanup(); });
  prepareHome(sb, await freePort());
  sb.env.SKILLAR_HERDR_SOCKET = socketPath;
  const started = Date.now();
  const r = await runCli(["doctor"], sb.env);
  assert.equal(r.code, 1, r.output);
  assert.match(r.stdout, /\[fail\] herdr: install herdr and start it: herdr/);
  assert.ok(Date.now() - started < 5000, "herdr socket check should respect its 2 second timeout");
});
