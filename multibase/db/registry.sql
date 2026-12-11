-- Registry schema (spec 5.3). Run as multibase_cp on database `multibase`; idempotent.
CREATE TABLE IF NOT EXISTS projects (
  ref        text PRIMARY KEY CHECK (ref ~ '^[a-z]{10}$'),
  name       text NOT NULL,
  status     text NOT NULL CHECK (status IN
               ('CREATING','ACTIVE','PAUSING','PAUSED','RESUMING','DELETING','FAILED')),
  realtime   text NOT NULL CHECK (realtime  IN ('off','shared','dedicated')),
  storage    text NOT NULL CHECK (storage   IN ('off','shared','dedicated')),
  functions  text NOT NULL CHECK (functions IN ('off','dedicated')),
  pooler     text NOT NULL CHECK (pooler    IN ('off','shared')),
  secrets    bytea NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE projects ENABLE ROW LEVEL SECURITY;
