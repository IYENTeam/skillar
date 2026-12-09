// SPDX-License-Identifier: AGPL-3.0-only
import { agentShelfPath, agentShelfSchema, assignmentKeySchema, assignmentSchema, shelfSaveSchema } from "../../../shared/agent-shelf.ts";
import { readBody } from "../http.ts";
import { authority, requireAuthority } from "../private-skills/authority.ts";
import { McpAuthError } from "./contracts.ts";
import type { McpAuthEnv, McpBrowserPrincipal } from "./contracts.ts";

const activeConnection = `SELECT 1 FROM mcp_connections c JOIN devices d
  ON d.account_id=c.account_id AND d.device_id=c.device_id
  WHERE c.account_id=? AND c.auth_generation=? AND c.connection_id=?
  AND c.revoked_at IS NULL AND d.revoked_at IS NULL AND c.expires_at>?`;

export async function manageAgentShelf(request: Request, { ACCOUNTS }: Pick<McpAuthEnv, "ACCOUNTS">,
  browser: McpBrowserPrincipal): Promise<Response> {
  const path = new URL(request.url).pathname;
  const scope = [browser.accountId, browser.generation] as const;
  const fence = authority(browser, "skills:read");
  const notFound = () => new McpAuthError(404, "not_found");
  if (path === agentShelfPath && request.method === "GET") {
    const [skills, assignments] = await ACCOUNTS.batch([
      ACCOUNTS.prepare(`SELECT skill_id AS skillId FROM agent_skill_shelf
        WHERE account_id=? AND generation=? AND EXISTS(${fence.sql}) ORDER BY skill_id`)
        .bind(...scope, ...fence.args),
      ACCOUNTS.prepare(`SELECT skill_id AS skillId, connection_id AS connectionId, digest FROM agent_skill_assignments
        WHERE account_id=? AND generation=? AND EXISTS(${fence.sql}) ORDER BY connection_id, skill_id`)
        .bind(...scope, ...fence.args),
    ]);
    await requireAuthority({ ACCOUNTS }, browser, "skills:read");
    return Response.json(agentShelfSchema.parse({ skills: skills?.results, assignments: assignments?.results }));
  }
  if (!((path === agentShelfPath || path === `${agentShelfPath}/assignments`) &&
      (request.method === "PUT" || request.method === "DELETE"))) {
    throw new McpAuthError(405, "method_not_allowed");
  }
  if (request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
    throw new McpAuthError(415, "invalid_request");
  }
  const body: unknown = JSON.parse(new TextDecoder().decode(await readBody(request, 4096)));
  let result: D1Result;
  if (path === agentShelfPath) {
    const { skillId } = shelfSaveSchema.parse(body);
    result = await (request.method === "PUT" ? ACCOUNTS.prepare(`INSERT INTO agent_skill_shelf
      SELECT account_id,generation,skill_id FROM private_skills WHERE account_id=? AND generation=? AND skill_id=?
      AND tombstoned=0 AND EXISTS(${fence.sql})
      ON CONFLICT(account_id,generation,skill_id) DO UPDATE SET skill_id=excluded.skill_id`) :
      ACCOUNTS.prepare(`DELETE FROM agent_skill_shelf WHERE account_id=? AND generation=? AND skill_id=?
      AND EXISTS(${fence.sql})`)).bind(...scope, skillId, ...fence.args).run();
  } else if (request.method === "PUT") {
    const { skillId, connectionId, digest } = assignmentSchema.parse(body);
    result = await ACCOUNTS.prepare(`INSERT INTO agent_skill_assignments
      SELECT sh.account_id,sh.generation,?,sh.skill_id,v.digest FROM agent_skill_shelf sh
      JOIN private_skill_versions v USING(account_id,generation,skill_id)
      WHERE sh.account_id=? AND sh.generation=? AND sh.skill_id=? AND v.digest=? AND v.deleting_revision IS NULL
      AND NOT EXISTS(SELECT 1 FROM private_skill_purges p WHERE p.account_id=v.account_id
        AND p.generation=v.generation AND p.skill_id=v.skill_id AND p.digest=v.digest)
      AND EXISTS(${activeConnection}) AND EXISTS(${fence.sql})
      ON CONFLICT(account_id,generation,connection_id,skill_id) DO UPDATE SET digest=excluded.digest`)
      .bind(connectionId, ...scope, skillId, digest, ...scope, connectionId, Date.now() / 1000, ...fence.args).run();
  } else {
    const { skillId, connectionId } = assignmentKeySchema.parse(body);
    result = await ACCOUNTS.prepare(`DELETE FROM agent_skill_assignments
      WHERE account_id=? AND generation=? AND connection_id=? AND skill_id=? AND EXISTS(${fence.sql})`)
      .bind(...scope, connectionId, skillId, ...fence.args).run();
  }
  if (result.meta.changes === 0) {
    await requireAuthority({ ACCOUNTS }, browser, "skills:read");
    throw notFound();
  }
  return Response.json({ ok: true });
}
