// SPDX-License-Identifier: AGPL-3.0-only

/** Device ids the server made for MCP connections, revoked connections included, with their connection ids. */
export async function mcpDevices(db: D1Database, accountId: string): Promise<ReadonlyMap<string, string>> {
  const rows = await db.prepare("SELECT device_id,connection_id FROM mcp_connections WHERE account_id=?")
    .bind(accountId).all<{ device_id: string; connection_id: string }>();
  return new Map((rows.results ?? []).map(row => [row.device_id, row.connection_id]));
}
