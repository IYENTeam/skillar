-- A device disconnect fences historical writes in the same D1 as the projection.
CREATE TABLE historical_projection_blocks (
  account_id TEXT NOT NULL,
  generation INTEGER NOT NULL,
  device_id TEXT NOT NULL,
  PRIMARY KEY (account_id,generation,device_id)
);
