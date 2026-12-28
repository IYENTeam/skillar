// SPDX-License-Identifier: AGPL-3.0-only
import assert from "node:assert/strict";
import { test } from "node:test";
import { ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/client";
import { privateResourceUnavailable } from "../src/read-error.ts";

const uri = "skill://private/account/version/SKILL.md";
const unavailable = "Resource cannot be read. Repeating the same request will not help.";

test("recognizes Skillar's private resource response, but not for a public URI", () => {
  const error = ProtocolError.fromError(ProtocolErrorCode.InvalidParams, unavailable);
  assert.equal(privateResourceUnavailable(uri, error), true);
  assert.equal(privateResourceUnavailable("skill://public/example/SKILL.md", error), false);
  const withRule = ProtocolError.fromError(ProtocolErrorCode.InvalidParams,
    `${unavailable} If this was for a skill set, pack or read plan: apply none of it, including skills already read, and tell the user it failed.`);
  assert.equal(privateResourceUnavailable(uri, withRule), true);
});

test("does not mistake invalid requests, internal errors, or transport failures for denial", () => {
  for (const error of [
    ProtocolError.fromError(ProtocolErrorCode.InvalidParams, "Invalid private skill URI"),
    ProtocolError.fromError(ProtocolErrorCode.InternalError, unavailable),
    new TypeError("fetch failed"),
    new Error(unavailable),
  ]) assert.equal(privateResourceUnavailable(uri, error), false);
});
