import express from 'express';

// Builds the Express app without starting a server, so tests can mount it
// on a random port and production can attach the WebSocket hub to it later.
export function createApp() {
  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '16kb' }));

  app.get('/api/health', (_req, res) => {
    res.json({ status: 'ok' });
  });

  // Unknown API routes answer in JSON instead of Express's HTML page.
  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'not_found' });
  });

  // Last-resort error handler: log the details, never leak them to clients.
  app.use((err, _req, res, _next) => {
    const status = err.status || err.statusCode || 500;
    if (status >= 500) console.error(err);
    res.status(status).json({ error: status >= 500 ? 'internal_error' : err.message });
  });

  return app;
}
