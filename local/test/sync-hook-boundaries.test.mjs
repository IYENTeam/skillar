import { expect, spyOn, test } from "bun:test";
import { join } from "node:path";
import { distImport, makeTempDir, removeDir } from "./_helpers.mjs";

const { openDb } = await distImport("store/db.js");
const { createStore } = await distImport("store/index.js");
const { createIngestDeps, ingestHook } = await distImport("ingest/pipeline.js");
const { CloudBlobs } = await distImport("sync/cloud-blobs.js");
const { CloudHttp } = await distImport("sync/cloud-http.js");
const spool = await distImport("sync/spool-request.js");
const outbox = await distImport("sync/outbox.js");

// Spy at the I/O entry points so a call is visible even when a helper makes it
// or it would fail before writing a spool row or reaching the network.
test("CDC hook journals the event without calling the spool or network", () => {
  const dir = makeTempDir();
  const db = openDb(join(dir, "hook.db"));
  const deps = createIngestDeps(createStore(db), { now: () => 1000 });
  const eventChanges = db.prepare("SELECT COUNT(*) AS n FROM sync_journal WHERE table_name = 'events'");
  const before = eventChanges.get().n;
  const spoolSpies = [
    spyOn(CloudBlobs.prototype, "enqueue").mockReturnValue(null),
    spyOn(spool, "initializeQueue").mockReturnValue(undefined),
    spyOn(spool, "spoolRequest").mockReturnValue(null),
    spyOn(outbox, "spoolBatch").mockReturnValue(null),
  ];
  const networkSpies = [
    spyOn(CloudHttp.prototype, "request").mockImplementation(async () => new Response("{}")),
    spyOn(globalThis, "fetch").mockImplementation(async () => new Response("{}")),
  ];

  try {
    const result = ingestHook("claude-code", {
      hook_event_name: "UserPromptSubmit", session_id: "hook", cwd: "/fixture", prompt: "check CDC boundaries",
    }, deps);
    expect(spoolSpies.reduce((count, spy) => count + spy.mock.calls.length, 0), "spool calls").toBe(0);
    expect(networkSpies.reduce((count, spy) => count + spy.mock.calls.length, 0), "network calls").toBe(0);
    expect(result.accepted).toBe(1);
    expect(eventChanges.get().n).toBeGreaterThan(before);
    expect(db.prepare("SELECT COUNT(*) AS n FROM sync_outbox").get().n).toBe(0);
    expect(db.prepare("SELECT COUNT(*) AS n FROM sync_streams").get().n).toBe(0);
  } finally {
    for (const spy of [...spoolSpies, ...networkSpies]) spy.mockRestore();
    db.close();
    removeDir(dir);
  }
});
