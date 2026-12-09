CREATE TABLE agent_skill_shelf (
  account_id TEXT NOT NULL,
  generation INTEGER NOT NULL,
  skill_id TEXT NOT NULL,
  PRIMARY KEY (account_id, generation, skill_id),
  FOREIGN KEY (account_id, generation, skill_id)
    REFERENCES private_skills(account_id, generation, skill_id) ON DELETE CASCADE
);

CREATE TABLE agent_skill_assignments (
  account_id TEXT NOT NULL,
  generation INTEGER NOT NULL,
  connection_id TEXT NOT NULL REFERENCES mcp_connections(connection_id) ON DELETE CASCADE,
  skill_id TEXT NOT NULL,
  digest TEXT NOT NULL CHECK (length(digest)=64 AND digest NOT GLOB '*[^0-9a-f]*'),
  PRIMARY KEY (account_id, generation, connection_id, skill_id),
  FOREIGN KEY (account_id, generation, skill_id)
    REFERENCES agent_skill_shelf(account_id, generation, skill_id) ON DELETE CASCADE
);
CREATE INDEX agent_skill_assignments_skill ON agent_skill_assignments(account_id, generation, skill_id, digest);

-- A missing version invalidates use, not the remembered approval. A removed
-- skill or account generation, by contrast, must not retain shelf metadata.
CREATE TRIGGER agent_shelf_skill_removed AFTER UPDATE OF tombstoned ON private_skills
WHEN NEW.tombstoned=1 AND OLD.tombstoned=0 BEGIN
  DELETE FROM agent_skill_shelf WHERE account_id=NEW.account_id
    AND generation=NEW.generation AND skill_id=NEW.skill_id;
END;
CREATE TRIGGER agent_shelf_account_removed AFTER UPDATE OF state, auth_generation ON accounts
WHEN NEW.state='revoked' OR NEW.auth_generation!=OLD.auth_generation BEGIN
  DELETE FROM agent_skill_shelf WHERE account_id=NEW.account_id
    AND (generation!=NEW.auth_generation OR NEW.state='revoked');
END;
CREATE TRIGGER agent_shelf_connection_revoked AFTER UPDATE OF revoked_at ON mcp_connections
WHEN NEW.revoked_at IS NOT NULL AND OLD.revoked_at IS NULL BEGIN
  DELETE FROM agent_skill_assignments WHERE account_id=NEW.account_id
    AND generation=NEW.auth_generation AND connection_id=NEW.connection_id;
END;
