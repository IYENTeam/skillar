-- Wrangler applies this file as one batch. Recheck the version compatibility
-- gate in that batch, not just in the operator's preceding read-only query.
CREATE TABLE agent_shelf_backfill_guard (
  conflicting_pins INTEGER NOT NULL CONSTRAINT head_must_match_pinned CHECK (conflicting_pins = 0)
);
INSERT INTO agent_shelf_backfill_guard
SELECT COUNT(*) FROM private_skills s
JOIN private_skill_versions v USING (account_id, generation, skill_id)
WHERE s.tombstoned = 0 AND v.pinned = 1 AND v.digest <> s.digest;
DROP TABLE agent_shelf_backfill_guard;

CREATE VIEW agent_shelf_backfill_candidates AS
SELECT c.account_id, c.auth_generation AS generation, c.connection_id, s.skill_id, s.digest
FROM mcp_connections c
JOIN accounts a ON a.account_id = c.account_id AND a.auth_generation = c.auth_generation
JOIN devices d ON d.account_id = c.account_id AND d.device_id = c.device_id
JOIN private_skills s ON s.account_id = c.account_id AND s.generation = c.auth_generation
JOIN private_skill_versions v ON v.account_id = s.account_id AND v.generation = s.generation
  AND v.skill_id = s.skill_id AND v.digest = s.digest
WHERE a.state = 'active' AND c.revoked_at IS NULL AND d.revoked_at IS NULL
  AND c.expires_at > unixepoch() AND s.tombstoned = 0 AND v.deleting_revision IS NULL;

INSERT INTO agent_skill_shelf (account_id, generation, skill_id)
SELECT DISTINCT account_id, generation, skill_id FROM agent_shelf_backfill_candidates WHERE true
ON CONFLICT (account_id, generation, skill_id) DO NOTHING;

INSERT INTO agent_skill_assignments (account_id, generation, connection_id, skill_id, digest)
SELECT account_id, generation, connection_id, skill_id, digest FROM agent_shelf_backfill_candidates WHERE true
ON CONFLICT (account_id, generation, connection_id, skill_id) DO NOTHING;

DROP VIEW agent_shelf_backfill_candidates;
