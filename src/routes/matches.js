import { Router } from 'express';
import { requireAdmin, requireUser } from '../auth.js';
import { ballsSince, gameBalls, getMatch, isSeq, listMatches, matchDetail, publicBall } from '../matches.js';
import { TEAMS } from '../simulator/engine.js';
import { createSimulator } from '../simulator/runner.js';

export const matchesRouter = Router();

// Loads :id once for every /:id route, so an unknown match is always a 404.
matchesRouter.param('id', async (req, res, next, id) => {
  req.match = await getMatch(id);
  if (!req.match) return res.status(404).json({ error: 'match_not_found' });
  next();
});

matchesRouter.get('/', async (_req, res) => {
  res.json({ matches: await listMatches() });
});

matchesRouter.get('/:id', async (req, res) => {
  res.json(await matchDetail(req.match));
});

matchesRouter.get('/:id/balls', async (req, res) => {
  const { since } = req.query;
  if (since !== undefined && !isSeq(since)) {
    return res.status(400).json({ error: 'since must be a non-negative integer' });
  }
  const rows = since === undefined ? await gameBalls(req.match) : await ballsSince(req.match.id, since);
  res.json({ balls: rows.map(publicBall) });
});

// Bowls extra balls now. On the demo match this can collide with the running
// simulator; whichever loses reloads the score and tries again.
matchesRouter.post('/:id/simulate', requireUser, requireAdmin, async (req, res) => {
  const count = req.body?.balls ?? 1;
  if (!Number.isInteger(count) || count < 1 || count > 36) {
    return res.status(400).json({ error: 'balls must be a whole number from 1 to 36' });
  }
  if (!TEAMS[req.match.team_a] || !TEAMS[req.match.team_b]) {
    return res.status(422).json({ error: 'no_players_for_this_match' });
  }
  const simulator = createSimulator({ matchId: req.match.id });
  const balls = [];
  try {
    while (balls.length < count) {
      balls.push(publicBall(await simulator.tick().catch(() => simulator.tick())));
    }
  } finally {
    simulator.stop();
  }
  res.json({ balls });
});
