import { createApp } from './app.js';
import { config } from './config.js';
import { createSimulator } from './simulator/runner.js';

const app = createApp();
const server = app.listen(config.port, () => {
  console.log(`Krikbuzz Live listening on http://localhost:${config.port}`);
});

const simulator = createSimulator({ intervalMs: config.simulatorIntervalMs });
if (config.simulatorEnabled) simulator.start();

// Let in-flight requests finish when the host (e.g. Render) stops the process.
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    simulator.stop();
    server.close(() => process.exit(0));
  });
}
