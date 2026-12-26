-- Recent uses of anything with a limit, such as chat, one row per key. Kept in
-- the database so every instance counts together. UNLOGGED is faster, and losing
-- the counts in a crash does no harm.
CREATE UNLOGGED TABLE rate_limits (
  key        TEXT PRIMARY KEY,
  hits       TIMESTAMPTZ[] NOT NULL, -- oldest first, never more than the limit
  expires_at TIMESTAMPTZ NOT NULL
);
