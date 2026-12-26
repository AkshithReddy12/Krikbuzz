# Krikbuzz Live

A real-time cricket match centre with AI commentary, predictions, fan chat and "Ask the match".

Work in progress: built in small pull requests.

## Run locally

Requires Node 22 or newer.

```sh
npm install
npm start      # http://localhost:3000
npm test       # runs the test suite with node:test
```

## Database

Postgres and Redis run in Docker for local development (host ports 5434 and 6380):

```sh
npm run db:up     # start Postgres and Redis
npm run migrate   # apply migrations/*.sql (safe to re-run)
```

The schema enforces one ball per `(match_id, seq)` and one prediction per fan per
over. `over_no` is 0-based. DB tests are skipped when Postgres is not running.

## Demo match simulator

The server bowls a ball every 2.5 seconds in the `demo` match, forever. With several
instances, one bowls and the others stand by. After each game, only the last 6 games (about an
hour) of balls are kept. Points on the leaderboard stay. Settings are listed in `.env.example`.

## API

| Endpoint | Returns |
|---|---|
| `GET /api/health` | `{ "status": "ok" }` |
| `GET /api/matches` | `{ matches }`, live first, each with its current score |
| `GET /api/matches/:id` | `{ match, scorecard }` for the current game |
| `GET /api/matches/:id/balls?since=<seq>` | `{ balls }`, every stored ball after `seq` in order. Without `since`, the current game |
| `GET /api/matches/:id/summaries` | `{ summaries }`, a headline and 3 highlights for each finished innings of this game and the last, newest first. Also sent live as `{ "type": "summary" }` |
| `POST /api/auth/signup` with `{ email, password, name }` | `{ token, user }` |
| `POST /api/auth/login` with `{ email, password }` | `{ token, user }`, or `429` after too many failed tries |
| `GET /api/auth/me` | `{ user }` |
| `POST /api/matches/:id/predictions` with `{ innings, over, bucket }` | `{ prediction }`, or `409` if the over isn't open or you already predicted it. During innings 2, add `game` with the next game's number to predict its innings 1 |
| `GET /api/matches/:id/predictions` | `{ predictions }`, your own, newest first |
| `GET /api/matches/:id/leaderboard` | `{ leaderboard }`, also sent live as `{ "type": "leaderboard" }` after each scored over |
| `POST /api/matches/:id/chat` with `{ text }` | `{ message }`, also sent live as `{ "type": "chat" }`. `422` if the message is abusive, `429` after 5 messages in 10 seconds |
| `GET /api/matches/:id/chat` | `{ messages }`, the latest 50, oldest first |
| `POST /api/matches/:id/ask` with `{ question }` | `{ answer }`. `429` after 10 questions in a minute |
| `POST /api/matches/:id/simulate` with `{ balls }` | Admins only: bowls 1 to 36 balls now |

Send the token as `Authorization: Bearer <token>`. New accounts are fans; make an admin
with `npm run set-role -- someone@example.com admin`.

A `429` says how many seconds to wait, in `retryAfter` and the `Retry-After` header. Behind a
proxy, set `TRUST_PROXY_HOPS` so log in limits see each fan's own address.

A ball's `over` is 0-based. `seq` never restarts, even when the demo match loops.

`/ws?matchId=demo&since=<seq>` sends every ball after `seq` in order, then live balls, each
as `{ "type": "ball", "seq": 126, ... }`. To reconnect, send the last `seq` you received.
Without `since`, only new balls are sent.

## Running more than one copy

Set the same `DATABASE_URL`, `JWT_SECRET` and `REDIS_URL` on every copy. Redis pub/sub carries chat,
commentary, leaderboards, summaries and "a ball was bowled" between them, so every fan sees the same match:

```sh
export REDIS_URL=redis://localhost:6380 JWT_SECRET=local-only
PORT=3000 npm start
PORT=3001 npm start   # in a second terminal, with the same settings
```

Without Redis, or while it is down, balls still reach every fan within half a second, because each copy
also checks Postgres. Other messages reach only fans of the copy they were sent on. When Redis is back,
every page gets `{ "type": "refresh" }` and loads what it missed.

## AI

Every ball has a `commentary` line, built from its own facts. With `GEMINI_API_KEY` set in `.env`,
AI adds a few words of colour to each line after the over, sent live as
`{ "type": "commentary", "seq": 126, "text": "..." }`. Its words must all be on a list with no numbers,
names or results, so it can't state a false fact.

When an innings ends, our code writes its highlights from the balls, and AI picks the best 3.

"Ask the match" answers are written by our code from the stored balls. AI only picks
which topic a freely worded question is about. Unclear questions are refused.

Chat messages are checked before anyone sees them, first by a word filter and then by AI. Without a key,
or over the free limits, a stricter word list decides instead of AI.

With a key on Gemini's free tier, chat messages and freely worded questions go to Google, which may use
them to improve its products. Names, emails and ids are never sent.
