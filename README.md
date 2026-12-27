# Krikbuzz Live

A real-time cricket match centre with AI commentary, predictions, fan chat and "Ask the match".

Live at <https://krikbuzz-live-mdju.onrender.com>. It sleeps when nobody visits, so the first visit can take a minute.

## Three questions

**How does a fan who reconnects get the balls they missed?** Every ball is stored in Postgres with the next
number, `seq`, before anyone is told about it. The page remembers the last `seq` it showed and reconnects with
`?since=<seq>`. The server reads every later ball from Postgres and sends them in order. Live balls wait in a
queue until that is done, and any already sent are skipped, so there is no gap and no repeat. See `replay` in
`src/hub.js`. This works for balls from the last 6 games. After longer away, the fan starts at the oldest kept ball.

**What stops the AI from inventing stats?** It never gets to write one. Our code writes every number, name and
result from the stored balls:

- Commentary: AI may only add words from a fixed list, which has no numbers, names or results. One word off the
  list and the whole phrase is thrown away (`checkWords` in `src/commentary.js`).
- Ask the match: AI only picks the topic. Our code works out the answer (`src/ask.js`).
- Innings summaries: our code writes the highlights and the headline. AI picks the best 3 highlights and may add a
  short phrase to the headline, from another fixed list with no numbers or names (`readPick` in `src/summary.js`).

Without AI, or when it fails, commentary and summaries use our own lines. Ask the match then answers only plainly
worded questions and asks for simpler wording otherwise, and a stricter word list checks the chat.

**What breaks first at 100,000 fans?** The processor, because one Node process sends every ball to each fan
separately. We measured it on a laptop, in a container with the 0.1 CPU and 512 MB that
[Render's docs](https://render.com/docs/compute-plans) give for a free server:

| Fans watching | Ball bowled until the last fan has it: usual, worst | CPU used |
|---|---|---|
| 1,000 | 0.3 s, 0.6 s | 0.05 |
| 2,000 | 0.9 s, 1.1 s | 0.09 |
| 4,000 | 1.4 s, 2.5 s. 35 connections were refused on the way | 0.10, all of it |
| 5,600 | 4.3 s, longer than the 2.5 s between balls. 83 more refused, 135 dropped | 0.10 |

So a free server is good for somewhat under 2,000 fans. The Node process used only 82 MB at the most.

The rest is an estimate from those figures, not a measurement. At 100,000 fans, each ball would need 2 to 5 seconds
of a full core, depending on the machine, so even one large server would struggle to keep up. After that come:

- the network, at about 35 MB for each ball;
- everyone reconnecting at once after a restart, because each one costs database reads. Fans already wait a random
  time before they retry, and share what is read, but 100,000 would probably still queue for minutes.

The way there is more copies behind a load balancer, about 8 full cores for some room to spare. Redis already keeps
copies in step (see "Running more than one copy"), and only one copy bowls. Beyond that, a hosted service
built for sending live messages to many people should do the sending.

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
| `GET /api/health` | `{ "status": "ok", "proxyHops": 0 }` |
| `GET /api/matches` | `{ matches }`, live first, each with its current score |
| `GET /api/matches/:id` | `{ match, scorecard }` for the current game |
| `GET /api/matches/:id/balls?since=<seq>` | `{ balls }`, every stored ball after `seq` in order. Without `since`, the current game |
| `GET /api/matches/:id/summaries` | `{ summaries }`, a headline and 3 highlights for each finished innings of this game and the last, newest first. Also sent live as `{ "type": "summary" }` |
| `POST /api/auth/signup` with `{ email, password, name }` | `{ token, user }`. `429` after 1,000 in an hour from one address |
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
proxy, set `TRUST_PROXY_HOPS`, or `CLIENT_IP_HEADER` if the number of proxies varies, so the log in and
sign up limits see each fan's own address.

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

## Load test

```sh
npm run load-test -- https://<your-app>.onrender.com 50   # or a local address
```

It connects 50 fans, drops and reconnects half of them, then has 50 more ask for every stored ball at
once. It fails on a gap, a repeat, a closed connection, or a ball that takes over a second to reach a fan who
is up to date. Fans catching up get live balls after the ones they missed; that time is shown separately.

A slow or busy internet connection can fail the test by itself. To run it on the live site from GitHub's
computers instead, open **Actions > Load test** on GitHub and choose **Run workflow**. It never starts by itself.

## Without internet

The page can be installed, and opens without internet after one visit. It shows the last game this device
saw, with the time it was saved, and goes live by itself once connected. `public/sw.js` keeps the page's files
and `public/main.js` keeps the match. Browsers allow this only on `https` or `localhost`.

## Deploy to Render

`render.yaml` describes one web service and one Postgres database, both free, in Singapore.

1. In the Render Dashboard, choose **New > Blueprint** and pick this repo. Check the plan it shows, then apply it.
2. Render asks for `GEMINI_API_KEY`. Leave it empty to run without AI. `JWT_SECRET` is generated for you.
3. Open `https://<your-app>.onrender.com/api/health` and check that it says `"clientIpHeader": true`. If not,
   fans may share one address in the log in and sign up limits, and one of them could use up the limit for others.
4. To make an admin, sign up on the page, then set the role with a `psql` or `npm run set-role` run against the
   database. It accepts no outside connections, so first add your own address to its access list, and remove it after.

Every push to `main` deploys again, and migrations run before the server starts. On the free plan:

- the app sleeps after 15 minutes without visitors, takes about a minute to wake, and no balls are bowled meanwhile;
- the database expires 30 days after it is created, has no backups, and only one is allowed per workspace;
- only one copy of the app can run, so Redis isn't used.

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
