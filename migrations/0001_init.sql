-- One row per synced record (workout, template, custom exercise, settings).
CREATE TABLE records (
  user TEXT NOT NULL,
  kind TEXT NOT NULL,
  id TEXT NOT NULL,
  data TEXT,
  updated_at INTEGER NOT NULL,
  deleted INTEGER NOT NULL DEFAULT 0,
  seq INTEGER NOT NULL,
  PRIMARY KEY (user, kind, id)
);
CREATE INDEX records_user_seq ON records (user, seq);

-- Per-user change counter; clients pull everything after the last seq they saw.
CREATE TABLE counters (
  user TEXT PRIMARY KEY,
  seq INTEGER NOT NULL DEFAULT 0
);

-- AI generations per user per UTC day.
CREATE TABLE usage (
  user TEXT NOT NULL,
  day TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (user, day)
);
