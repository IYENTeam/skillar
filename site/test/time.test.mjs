import assert from "node:assert/strict";
import test from "node:test";
import { formatActivity, kstDay, shortKstDate } from "../src/time.ts";

for (const [timestamp, expected] of [
  ["2026-11-04T14:59:59.999Z", "2026-11-04"],
  ["2026-11-04T15:00:00.000Z", "2026-11-05"],
  ["2026-12-31T14:59:59.999Z", "2026-12-31"],
  ["2026-12-31T15:00:00.000Z", "2027-01-01"],
  ["2028-02-28T15:00:00.000Z", "2028-02-29"],
]) {
  test(`KST day is ${expected} at ${timestamp}`, () => {
    // Given
    const milliseconds = Date.parse(timestamp);
    // When
    const day = kstDay(milliseconds);
    // Then
    assert.equal(day, expected);
  });
}

test("short KST date rolls over with the day key rather than the browser timezone", () => {
  // Given
  const milliseconds = Date.parse("2026-12-31T15:00:00.000Z");
  // When
  const date = shortKstDate(milliseconds);
  // Then
  assert.equal(date, "1/1");
});

for (const [now, at, expected] of [
  ["2026-12-24T17:00:00+09:00", "2026-12-24T16:58:00+09:00", "2분 전"],
  ["2026-12-24T17:00:00+09:00", "2026-12-24T00:00:00+09:00", "17시간 전"],
  ["2026-12-24T17:00:00+09:00", "2026-12-23T23:59:59+09:00", "어제 23:59"],
  ["2026-12-24T17:00:00+09:00", "2026-12-23T22:14:00+09:00", "어제 22:14"],
  ["2026-12-24T17:00:00+09:00", "2026-12-23T00:00:00+09:00", "어제 00:00"],
  ["2026-12-24T10:00:00+09:00", "2026-12-22T22:00:00+09:00", "그저께 22:00"],
  ["2026-12-24T10:00:00+09:00", "2026-12-21T09:05:00+09:00", "3일 전 09:05"],
  ["2026-12-24T00:05:00+09:00", "2026-12-23T23:58:00+09:00", "7분 전"],
  ["2026-12-24T01:00:00+09:00", "2026-12-23T23:58:00+09:00", "어제 23:58"],
  ["2026-12-24T17:00:00+09:00", "2026-12-24T17:03:00+09:00", "방금"],
  ["2027-01-01T09:00:00+09:00", "2026-12-31T22:14:00+09:00", "어제 22:14"],
]) {
  test(`activity at ${at} reads "${expected}" at ${now}`, () => {
    assert.equal(formatActivity(Date.parse(at), Date.parse(now)), expected);
  });
}
