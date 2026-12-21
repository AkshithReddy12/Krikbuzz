-- Krikbuzz Live core schema. Invariants live here, not only in app code:
-- one ball per (match, seq), one prediction per fan per over, valid enums.

CREATE TABLE users (
  id            BIGSERIAL PRIMARY KEY,
  email         TEXT NOT NULL,
  password_hash TEXT NOT NULL,
  name          TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 60),
  role          TEXT NOT NULL DEFAULT 'fan' CHECK (role IN ('fan', 'admin')),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- Emails are unique regardless of case.
CREATE UNIQUE INDEX users_email_lower_key ON users (lower(email));

CREATE TABLE matches (
  id                TEXT PRIMARY KEY,
  title             TEXT NOT NULL,
  team_a            TEXT NOT NULL,
  team_b            TEXT NOT NULL,
  overs_per_innings SMALLINT NOT NULL DEFAULT 20 CHECK (overs_per_innings > 0),
  status            TEXT NOT NULL DEFAULT 'scheduled'
                    CHECK (status IN ('scheduled', 'live', 'completed')),
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Every delivery, legal or not. seq is the match-wide ordering used for
-- replay: clients ask for "everything after seq N".
-- over_no is 0-based (the first over is over 0, shown as 0.1 .. 0.6).
CREATE TABLE balls (
  match_id     TEXT NOT NULL REFERENCES matches (id) ON DELETE CASCADE,
  seq          INTEGER NOT NULL CHECK (seq > 0),
  innings      SMALLINT NOT NULL CHECK (innings IN (1, 2)),
  over_no      SMALLINT NOT NULL CHECK (over_no >= 0),
  ball_in_over SMALLINT NOT NULL CHECK (ball_in_over >= 1),
  batting_team TEXT NOT NULL,
  batter       TEXT NOT NULL,
  non_striker  TEXT NOT NULL,
  bowler       TEXT NOT NULL,
  runs_bat     SMALLINT NOT NULL DEFAULT 0 CHECK (runs_bat BETWEEN 0 AND 7),
  extras       SMALLINT NOT NULL DEFAULT 0 CHECK (extras BETWEEN 0 AND 7),
  extra_type   TEXT CHECK (extra_type IN ('wide', 'noball', 'bye', 'legbye')),
  is_legal     BOOLEAN NOT NULL,
  wicket_kind  TEXT,
  dismissed    TEXT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (match_id, seq),
  -- Wides and no-balls are the only illegal deliveries.
  CHECK (is_legal = (extra_type IS NULL OR extra_type IN ('bye', 'legbye'))),
  CHECK ((wicket_kind IS NULL) = (dismissed IS NULL))
);
CREATE INDEX balls_match_over_idx ON balls (match_id, innings, over_no);

-- One AI (or template) line per ball, written after the ball is broadcast.
CREATE TABLE commentary (
  match_id   TEXT NOT NULL,
  seq        INTEGER NOT NULL,
  text       TEXT NOT NULL,
  source     TEXT NOT NULL CHECK (source IN ('llm', 'template')),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (match_id, seq),
  FOREIGN KEY (match_id, seq) REFERENCES balls (match_id, seq) ON DELETE CASCADE
);

CREATE TABLE predictions (
  id         BIGSERIAL PRIMARY KEY,
  match_id   TEXT NOT NULL REFERENCES matches (id) ON DELETE CASCADE,
  user_id    BIGINT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  innings    SMALLINT NOT NULL CHECK (innings IN (1, 2)),
  over_no    SMALLINT NOT NULL CHECK (over_no >= 0),
  bucket     TEXT NOT NULL CHECK (bucket IN ('0-5', '6-10', '11+')),
  points     SMALLINT CHECK (points IN (0, 3, 10)), -- NULL until the over is scored
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  -- The database itself refuses a second prediction for the same over.
  UNIQUE (match_id, user_id, innings, over_no)
);
CREATE INDEX predictions_over_idx ON predictions (match_id, innings, over_no);

CREATE TABLE chat_messages (
  id         BIGSERIAL PRIMARY KEY,
  match_id   TEXT NOT NULL REFERENCES matches (id) ON DELETE CASCADE,
  user_id    BIGINT NOT NULL REFERENCES users (id) ON DELETE CASCADE,
  text       TEXT NOT NULL CHECK (length(text) BETWEEN 1 AND 280),
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX chat_messages_match_idx ON chat_messages (match_id, id);

-- The always-live demo match driven by the simulator.
INSERT INTO matches (id, title, team_a, team_b, status)
VALUES ('demo', 'Krikbuzz XI vs Simulator XI', 'Krikbuzz XI', 'Simulator XI', 'live');
