// SPDX-License-Identifier: AGPL-3.0-only
import { ProtocolError, ProtocolErrorCode } from "@modelcontextprotocol/client";

export function privateResourceUnavailable(uri: string, error: unknown): boolean {
  // Skillar's private resources/read uses InvalidParams for other failures too.
  return uri.startsWith("skill://private/") && error instanceof ProtocolError &&
    error.code === ProtocolErrorCode.InvalidParams &&
    error.message.startsWith("Resource cannot be read. Repeating the same request will not help.");
}
