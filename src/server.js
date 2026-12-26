import { createApp } from './app.js';
import { createBus } from './bus.js';
import { createCommentator, SUMMARY_WORDS } from './commentary.js';
import { config } from './config.js';
import { createGemini } from './gemini.js';
import { createHub } from './hub.js';
import { afterBall } from './live.js';
import { clearOldGames } from './matches.js';
import { leaderboard } from './predictions.js';
import { clearExpiredLimits } from './rate-limit.js';
import { finishAndExit } from './shutdown.js';
import { createSimulator } from './simulator/runner.js';
import { createSummarizer } from './summary.js';

const ai = createGemini();
const app = createApp({ ai });
const server = app.listen(config.port, () => {
  console.log(`Krikbuzz Live listening on http://localhost:${config.port}`);
});

const hub = createHub();
hub.attach(server);
const bus = createBus({ url: config.redisUrl, hub }); // tells the other copies too

// Runs after an over is scored, whether the match or an admin bowled it.
const sendLeaderboard = async (matchId) => {
  bus.broadcast(matchId, { type: 'leaderboard', leaderboard: await leaderboard(matchId) });
};
app.locals.onScored = sendLeaderboard;
app.locals.broadcast = bus.broadcast;

const comment = createCommentator({ ask: ai, onLine: bus.broadcast, isWatched: bus.isWatched });
const summarize = createSummarizer({ ask: ai, onSummary: bus.broadcast, isWatched: bus.isWatched, words: SUMMARY_WORDS });
app.locals.onBall = afterBall({ wake: bus.wake, comment, summarize, tidy: clearOldGames });

setInterval(() => {
  clearExpiredLimits().catch((err) => console.error('could not clear old limits:', err.message));
}, 10 * 60_000).unref();

const simulator = createSimulator({
  intervalMs: config.simulatorIntervalMs,
  onBall: app.locals.onBall,
  onScored: sendLeaderboard,
});
if (config.simulatorEnabled) simulator.start();

// Let in-flight requests finish when the host (e.g. Render) stops the process.
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    simulator.stop();
    hub.close();
    bus.close();
    finishAndExit(server);
  });
}
