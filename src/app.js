import { fileURLToPath } from 'node:url';
import express from 'express';
import { createAsk } from './ask.js';
import { headerAddress } from './client-address.js';
import { config } from './config.js';
import { createGemini } from './gemini.js';
import { createModerator } from './moderation.js';
import { serviceWorker } from './offline.js';
import { authRouter } from './routes/auth.js';
import { matchesRouter } from './routes/matches.js';

const file = (path) => fileURLToPath(new URL(`../${path}`, import.meta.url));

// Builds the Express app without starting a server, so tests can mount it
// on a random port and production can attach the WebSocket hub to it later.
export function createApp({
  ai = createGemini(),
  // Its own pause and a shorter wait, because a fan is waiting to see their message.
  chatAi = createGemini({ timeoutMs: 6000, pauseMs: 30_000 }),
} = {}) {
  const app = express();
  app.locals.askMatch = createAsk({ ai });
  app.locals.isAllowed = createModerator({ ai: chatAi });
  app.disable('x-powered-by');
  app.set('trust proxy', config.trustProxyHops);
  app.use(express.json({ limit: '16kb' }));

  // proxyHops is what TRUST_PROXY_HOPS should be, when asked without an X-Forwarded-For of your own.
  // clientIpHeader says if the header named in CLIENT_IP_HEADER arrives.
  app.get('/api/health', (req, res) => {
    const forwarded = req.get('x-forwarded-for');
    res.json({ status: 'ok', proxyHops: forwarded ? forwarded.split(',').length : 0,
      ...(config.clientIpHeader && { clientIpHeader: Boolean(headerAddress(req)) }) });
  });

  app.use('/api/auth', authRouter);
  app.use('/api/matches', matchesRouter);

  // Unknown API routes answer in JSON instead of Express's HTML page.
  app.use('/api', (_req, res) => {
    res.status(404).json({ error: 'not_found' });
  });

  // The page loads nothing from other sites, and can't be put in a frame.
  app.use((req, res, next) => {
    // Safari before 16 doesn't count the live connection as 'self', so its address is named.
    const host = /^[\w.:[\]-]+$/.test(req.headers.host ?? '') ? req.headers.host : '';
    res.set('Content-Security-Policy', `default-src 'self'; connect-src 'self'${host && ` ws://${host} wss://${host}`}; frame-ancestors 'none'`);
    next();
  });
  const scorecard = file('src/scorecard.js'); // the same rules as the server
  const font = file('node_modules/@fontsource-variable/archivo/files/archivo-latin-wdth-normal.woff2');
  app.get('/scorecard.js', (_req, res) => res.sendFile(scorecard));
  app.get('/fonts/archivo.woff2', (_req, res) => res.sendFile(font, { maxAge: '1y' }));
  const worker = serviceWorker(file('public'), { '/scorecard.js': scorecard, '/fonts/archivo.woff2': font });
  app.get('/sw.js', (_req, res) => res.set('Cache-Control', 'no-cache').type('js').send(worker.script));
  // sw.js compares this with its own version. See openPage there.
  app.use(express.static(file('public'), { setHeaders: (res) => res.set('X-Page-Version', worker.version) }));

  // Last-resort error handler: log the details, never leak them to clients.
  app.use((err, _req, res, _next) => {
    const status = err.status || err.statusCode || 500;
    if (status >= 500) console.error(err);
    res.status(status).json({ error: status >= 500 ? 'internal_error' : err.message });
  });

  return app;
}
