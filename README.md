# Krikbuzz Live

A real-time cricket match centre with AI commentary, predictions, fan chat and "Ask the match".

Work in progress: built in small pull requests.

## Run locally

Requires Node 22 or newer.

```sh
npm install
npm start      # http://localhost:3000/api/health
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

The server bowls a ball every 2.5 seconds in the `demo` match, forever. With
several instances running, one bowls and the others stand by to take over. Set
`SIMULATOR=off` or `SIM_INTERVAL_MS` in the environment to change this.
