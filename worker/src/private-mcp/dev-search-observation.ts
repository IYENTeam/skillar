// SPDX-License-Identifier: AGPL-3.0-only
import { inlineRequiredEnabled } from './inline-required.ts';

export function devSearchReceipt(callId: unknown, origin: string, issuer: string,
  configured: string | undefined, connection: string) {
  if (!inlineRequiredEnabled(origin, issuer, configured, connection) || typeof callId !== 'string' ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(callId)) return;
  return { event: 'mcp_dev_search_received', callId, receivedAtMs: Date.now() };
}
