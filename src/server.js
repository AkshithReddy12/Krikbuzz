import { createApp } from './app.js';
import { config } from './config.js';
import { createHub } from './hub.js';
import { leaderboard } from './predictions.js';
import { createSimulator } from './simulator/runner.js';

const app = createApp();
const server = app.listen(config.port, () => {
  console.log(`Krikbuzz Live listening on http://localhost:${config.port}`);
});

const hub = createHub();
hub.attach(server);

async function sendLeaderboard(matchId) {
  try {
    hub.broadcast(matchId, { type: 'leaderboard', leaderboard: await leaderboard(matchId) });
  } catch (err) {
    console.error('leaderboard update failed:', err.message);
  }
}
app.locals.onScored = sendLeaderboard; // for overs finished by an admin's simulate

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
