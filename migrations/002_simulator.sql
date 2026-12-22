-- The demo match loops forever under one id. last_seq is its seq counter and
-- game says which loop is being played. Balls of finished games stay in place,
-- so a fan who reconnects across a match end still replays every missed ball.
ALTER TABLE matches
  ADD COLUMN last_seq INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN game INTEGER NOT NULL DEFAULT 1;

ALTER TABLE balls ADD COLUMN game INTEGER NOT NULL DEFAULT 1;
DROP INDEX balls_match_over_idx;
CREATE INDEX balls_match_over_idx ON balls (match_id, game, innings, over_no);

-- One prediction per fan per over, per game. The unique index also serves
-- lookups by fan; predictions_over_idx serves scoring a finished over.
ALTER TABLE predictions ADD COLUMN game INTEGER NOT NULL DEFAULT 1;
ALTER TABLE predictions DROP CONSTRAINT predictions_match_id_user_id_innings_over_no_key;
ALTER TABLE predictions ADD CONSTRAINT predictions_one_per_over
  UNIQUE (match_id, user_id, game, innings, over_no);
DROP INDEX predictions_over_idx;
CREATE INDEX predictions_over_idx ON predictions (match_id, game, innings, over_no);
