import { Router } from 'express';
import { ballsSince, gameBalls, getMatch, listMatches, matchDetail, publicBall } from '../matches.js';

export const matchesRouter = Router();

// Loads :id once for every /:id route, so an unknown match is always a 404.
matchesRouter.param('id', async (req, res, next, id) => {
  req.match = /^[\w-]{1,64}$/.test(id) ? await getMatch(id) : null;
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
  if (since !== undefined && !/^\d{1,15}$/.test(since)) {
    return res.status(400).json({ error: 'since must be a non-negative integer' });
  }
  const rows = since === undefined ? await gameBalls(req.match) : await ballsSince(req.match.id, since);
  res.json({ balls: rows.map(publicBall) });
});
