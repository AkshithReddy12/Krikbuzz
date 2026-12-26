import { Router } from 'express';
import { requireAdmin, requireUser } from '../auth.js';
import { ballsSince, gameBalls, getMatch, isSeq, listMatches, matchDetail, publicBall } from '../matches.js';
import { addMessage, cleanText, recentMessages } from '../chat.js';
import { BUCKETS, leaderboard, myPredictions, predict } from '../predictions.js';
import { take, tooMany } from '../rate-limit.js';
import { TEAMS } from '../simulator/engine.js';
import { createSimulator } from '../simulator/runner.js';
import { summaries } from '../summary.js';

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

matchesRouter.get('/:id/summaries', async (req, res) => {
  res.json({ summaries: await summaries(req.match) });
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
  const simulator = createSimulator({
    matchId: req.match.id, onBall: req.app.locals.onBall, onScored: req.app.locals.onScored,
  });
  const balls = [];
  try {
    while (balls.length < count) {
      balls.push(publicBall(await simulator.tick().catch(() => simulator.tick())));
    }
  } catch (err) {
    // Report balls that were stored, so nobody retries and bowls them twice.
    if (!balls.length && err.code === 'MATCH_BUSY') return res.status(409).json({ error: 'match_busy' });
    if (!balls.length) throw err;
  } finally {
    simulator.stop();
  }
  res.json({ balls });
});

// Takes any over that has not started yet. `game` is optional: during innings 2,
// the next game's number opens its innings 1.
matchesRouter.post('/:id/predictions', requireUser, async (req, res) => {
  const { game, innings, over, bucket } = req.body ?? {};
  const lastOver = req.match.overs_per_innings - 1;
  const problem =
    (game !== undefined && !(Number.isInteger(game) && game >= 1 && game < 2 ** 31) && 'game must be a positive whole number') ||
    (innings !== 1 && innings !== 2 && 'innings must be 1 or 2') ||
    (!(Number.isInteger(over) && over >= 0 && over <= lastOver) && `over must be 0 to ${lastOver}`) ||
    (!BUCKETS.includes(bucket) && `bucket must be one of ${BUCKETS.join(', ')}`);
  if (problem) return res.status(400).json({ error: problem });
  const { prediction, refused } = await predict({ match: req.match, userId: req.user.id, game, innings, over, bucket });
  if (refused) return res.status(409).json({ error: refused });
  res.status(201).json({ prediction });
});

matchesRouter.get('/:id/predictions', requireUser, async (req, res) => {
  res.json({ predictions: await myPredictions(req.match.id, req.user.id) });
});

matchesRouter.get('/:id/leaderboard', async (req, res) => {
  res.json({ leaderboard: await leaderboard(req.match.id) });
});

matchesRouter.get('/:id/chat', async (req, res) => {
  res.json({ messages: await recentMessages(req.match.id) });
});

// Each fan may send 5 messages in any 10 seconds, across all matches.
matchesRouter.post('/:id/chat', requireUser, async (req, res) => {
  const text = cleanText(req.body?.text);
  if (!text) return res.status(400).json({ error: 'text must be 1 to 280 characters' });
  const { retryAfter } = await take([[`chat:${req.user.id}`, 5]], 10);
  if (retryAfter) return tooMany(res, 'too_many_messages', retryAfter);
  // A blocked message is never stored or sent, but it still counts toward the limit.
  if (!await req.app.locals.isAllowed(req.user.id, text)) return res.status(422).json({ error: 'message_not_allowed' });
  const message = await addMessage(req.match.id, req.user.id, text);
  req.app.locals.broadcast?.(req.match.id, { type: 'chat', message });
  res.status(201).json({ message });
});

// A question the match data can't answer gets a polite refusal, not an error.
matchesRouter.post('/:id/ask', requireUser, async (req, res) => {
  const question = cleanText(req.body?.question);
  if (!question) return res.status(400).json({ error: 'question must be 1 to 280 characters' });
  const { retryAfter } = await take([[`ask:${req.user.id}`, 10]], 60);
  if (retryAfter) return tooMany(res, 'too_many_questions', retryAfter);
  res.json({ answer: await req.app.locals.askMatch(req.match, req.user.id, question) });
});
