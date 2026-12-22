import { createApp } from './app.js';
import { config } from './config.js';
import { createHub } from './hub.js';
import { createSimulator } from './simulator/runner.js';

const app = createApp();
const server = app.listen(config.port, () => {
  console.log(`Krikbuzz Live listening on http://localhost:${config.port}`);
});

const hub = createHub();
hub.attach(server);

const simulator = createSimulator({
  intervalMs: config.simulatorIntervalMs,
  onBall: (ball) => hub.wake(ball.match_id),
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
