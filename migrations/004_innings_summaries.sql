-- The AI's summary of a finished innings. Without a row, the app builds a
-- ready-made one from the balls.
CREATE TABLE innings_summaries (
  match_id   TEXT NOT NULL REFERENCES matches (id) ON DELETE CASCADE,
  game       INTEGER NOT NULL,
  innings    SMALLINT NOT NULL CHECK (innings IN (1, 2)),
  headline   TEXT NOT NULL,
  highlights TEXT[] NOT NULL CHECK (cardinality(highlights) = 3),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (match_id, game, innings)
);
