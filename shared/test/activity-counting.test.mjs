import assert from "node:assert/strict";
import { test } from "node:test";
import { consentSchema } from "../dist/activity-consent.js";
import { parseCountingEvent, selectCountingEvent } from "../dist/activity-counting.js";

const alias = "96182a0a-6311-4130-a630-05c6eacdb75b";
const search = { kind: "search", ts: 1234, text_length: 5, text: "private", session_id: "original-session" };
const load = { ...search, kind: "load" };
const grant = {
  mode: "managed-content", version: 1, grantedAtMs: 1000,
  scope: { deviceId: "device", projectIds: ["project"], rootIds: [] },
  contentKinds: ["query"], serverProcessingAcknowledged: true,
};

test("explicit counting consent selects only matching activities and drops raw content", () => {
  const resolve = session => {
    assert.equal(session, "original-session");
    return alias;
  };
  const project = kinds => [search, load].flatMap(event => selectCountingEvent(event, kinds, resolve) ?? []);
  assert.deepEqual(project(["search"]), [{ kind: "search", ts: 1234, sessionRef: alias, textLength: 5 }]);
  assert.deepEqual(project(["load"]), [{ kind: "load", ts: 1234, sessionRef: alias, textLength: null }]);
});

test("legacy grants and non-countable activities never resolve a session alias", () => {
  const resolve = () => assert.fail("must not resolve an alias");
  assert.equal(selectCountingEvent(search, consentSchema.parse(grant).countingKinds, resolve), null);
  assert.equal(selectCountingEvent({ ...load, kind: "read_file" }, ["load"], resolve), null);
  assert.deepEqual(selectCountingEvent({ ...load, session_id: "unattributed" }, ["load"], resolve),
    { kind: "load", ts: 1234, sessionRef: null, textLength: null });
  assert.deepEqual(consentSchema.parse({ ...grant, countingKinds: ["search"] }).countingKinds, ["search"]);
  assert.equal(consentSchema.safeParse({ ...grant, countingKinds: ["search", "search"] }).success, false);
});

test("receiver validator admits only the selected kind and rejects unapproved fields", () => {
  const event = selectCountingEvent(search, ["search"], () => alias);
  assert.deepEqual(parseCountingEvent(event, ["search"]), event);
  assert.throws(() => parseCountingEvent(event, undefined), { code: "content_not_allowed" });
  assert.throws(() => parseCountingEvent(event, ["load"]), { code: "content_not_allowed" });
  assert.throws(() => parseCountingEvent({ ...event, text: search.text }, ["search"]));
  assert.throws(() => parseCountingEvent({ ...event, session_id: search.session_id }, ["search"]));
  assert.throws(() => parseCountingEvent({ ...event, sessionRef: search.session_id }, ["search"]));
});
