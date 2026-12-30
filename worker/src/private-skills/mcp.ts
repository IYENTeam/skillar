import { z } from "zod";
import {
  privateSkillIdSchema, privateSkillManifestSchema, privateSkillUri,
} from "../../../shared/private-skills.ts";
import { mcpCatalogSchema } from "../private-mcp/catalog-contracts.ts";
import { PrivateSkillError, searchEntrySchema, versionRowSchema } from "./contracts.ts";
import type { PrivateSkillStore } from "./store.ts";

/** One primary D1 snapshot; metadata listing never opens resource bodies in R2. */
export async function mcpCatalog(store: PrivateSkillStore) {
  await store.live();
  const { accountId, generation } = store.principal;
  const connection = store.principal.kind === "mcp" ? store.principal.connectionId : null;
  const result = await store.env.ACCOUNTS.batch([
    store.env.ACCOUNTS.prepare(`SELECT revision FROM private_skill_catalogs WHERE account_id=? AND generation=?`)
      .bind(accountId, generation),
    store.env.ACCOUNTS.prepare(`SELECT s.skill_id,s.digest AS head_digest,s.revision,s.updated_at,
      s.name AS head_name,s.description AS head_description,v.*
      FROM private_skills s JOIN private_skill_versions v USING(account_id,generation,skill_id)
      LEFT JOIN agent_skill_assignments a ON a.account_id=v.account_id AND a.generation=v.generation
        AND a.skill_id=v.skill_id AND a.digest=v.digest AND a.connection_id=?
      WHERE s.account_id=? AND s.generation=? AND s.tombstoned=0
      AND v.deleting_revision IS NULL AND ((? IS NULL AND (v.digest=s.digest OR v.pinned=1)) OR a.connection_id IS NOT NULL)
      ORDER BY s.skill_id,v.digest`).bind(connection, accountId, generation, connection),
  ]);
  const rows = z.array(versionRowSchema.unwrap().extend({
    skill_id: privateSkillIdSchema, head_digest: z.string(), revision: z.number(),
    updated_at: z.number(), head_name: z.string(), head_description: z.string(),
  })).parse(result[1]?.results);
  const skills = new Map<string, {
    skillId: z.infer<typeof privateSkillIdSchema>; name: string; description: string;
    head: { digest: string; revision: number }; updatedAt: number;
    versions: z.infer<typeof mcpCatalogSchema>["skills"][number]["versions"][number][];
  }>();
  for (const row of rows) {
    const entry = searchEntrySchema.parse(JSON.parse(row.entry_json));
    let skill = skills.get(row.skill_id);
    if (skill === undefined) {
      skill = { skillId: row.skill_id, name: connection === null ? row.head_name : entry.name,
        description: connection === null ? row.head_description : entry.description,
        head: { digest: row.head_digest, revision: row.revision }, updatedAt: row.updated_at, versions: [] };
      skills.set(row.skill_id, skill);
    }
    const manifest = privateSkillManifestSchema.parse(JSON.parse(row.manifest_json));
    skill.versions.push({
      digest: row.digest, createdAt: row.created_at, pinned: row.pinned === 1,
      current: row.digest === row.head_digest, entry,
      manifest, resources: manifest.resources.map(resource => ({
        ...resource, uri: privateSkillUri(row.skill_id, row.digest, resource.path),
      })),
    });
  }
  return mcpCatalogSchema.parse({
    revision: z.object({ revision: z.number() }).optional().parse(result[0]?.results[0])?.revision ?? 0,
    skills: [...skills.values()],
  });
}


export async function requireAssignedVersion(store: PrivateSkillStore, skillId: string, digest: string) {
  const p = store.principal;
  if (p.kind !== "mcp") return;
  const row = await store.env.ACCOUNTS.prepare(`SELECT 1 FROM agent_skill_assignments
    WHERE account_id=? AND generation=? AND connection_id=? AND skill_id=? AND digest=?`)
    .bind(p.accountId, p.generation, p.connectionId, skillId, digest).first();
  if (row === null) throw new PrivateSkillError(404, "not_found");
}

/** requireAssignedVersion for many versions in one query. */
export async function requireAssignedVersions(store: PrivateSkillStore,
  versions: readonly { readonly skillId: string; readonly digest: string }[]) {
  const p = store.principal;
  if (p.kind !== "mcp") return;
  const rows = await store.env.ACCOUNTS.prepare(`SELECT skill_id,digest FROM agent_skill_assignments
    WHERE account_id=? AND generation=? AND connection_id=?`)
    .bind(p.accountId, p.generation, p.connectionId).all<{ skill_id: string; digest: string }>();
  const assigned = new Set(rows.results.map(row => `${row.skill_id}/${row.digest}`));
  if (versions.some(({ skillId, digest }) => !assigned.has(`${skillId}/${digest}`))) {
    throw new PrivateSkillError(404, "not_found");
  }
}

export async function mcpSearchAssignments(store: PrivateSkillStore) {
  const p = store.principal;
  if (p.kind !== "mcp") return null;
  const rows = await store.env.ACCOUNTS.prepare(`SELECT a.skill_id,v.entry_json
    FROM agent_skill_assignments a JOIN private_skills s USING(account_id,generation,skill_id)
    JOIN private_skill_versions v ON v.account_id=a.account_id AND v.generation=a.generation
      AND v.skill_id=a.skill_id AND v.digest=a.digest
    WHERE a.account_id=? AND a.generation=? AND a.connection_id=? AND s.tombstoned=0
    AND v.deleting_revision IS NULL ORDER BY a.skill_id`).bind(p.accountId, p.generation, p.connectionId).all();
  return z.array(z.object({ skill_id: privateSkillIdSchema, entry_json: z.string() })).parse(rows.results)
    .map(row => [row.skill_id, searchEntrySchema.parse(JSON.parse(row.entry_json))] as const);
}
