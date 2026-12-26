import { createApp } from './app.js';
import { config } from './config.js';
import { createHub } from './hub.js';
import { leaderboard } from './predictions.js';
import { clearExpiredLimits } from './rate-limit.js';
import { createSimulator } from './simulator/runner.js';

const app = createApp();
const server = app.listen(config.port, () => {
  console.log(`Krikbuzz Live listening on http://localhost:${config.port}`);
});

const hub = createHub();
hub.attach(server);

// Runs after an over is scored, whether the match or an admin bowled it.
const sendLeaderboard = async (matchId) => {
  hub.broadcast(matchId, { type: 'leaderboard', leaderboard: await leaderboard(matchId) });
};
app.locals.onScored = sendLeaderboard;
app.locals.broadcast = hub.broadcast;

setInterval(() => {
  clearExpiredLimits().catch((err) => console.error('could not clear old limits:', err.message));
}, 10 * 60_000).unref();

const simulator = createSimulator({
  intervalMs: config.simulatorIntervalMs,
  onBall: (ball) => hub.wake(ball.match_id),
  onScored: sendLeaderboard,
});
if (config.simulatorEnabled) simulator.start();

// Let in-flight requests finish when the host (e.g. Render) stops the process.
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    simulator.stop();
    hub.close();
    server.close(() => process.exit(0));
  });
}
