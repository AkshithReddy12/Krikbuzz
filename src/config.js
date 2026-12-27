import { randomBytes } from 'node:crypto';

// Central place for settings read from the environment, so the rest of the
// code never touches process.env directly.
const env = process.env;

if (env.NODE_ENV === 'production' && !env.JWT_SECRET) throw new Error('JWT_SECRET must be set in production');
// A guess would be unsafe: see trustProxyHops below.
if (env.NODE_ENV === 'production' && !/^\d+$/.test(env.TRUST_PROXY_HOPS ?? '')) {
  throw new Error('TRUST_PROXY_HOPS must be set in production (0 when there is no proxy)');
}

export const config = Object.freeze({
  port: Number(env.PORT) || 3000,
  nodeEnv: env.NODE_ENV || 'development',
  isProduction: env.NODE_ENV === 'production',
  databaseUrl: env.DATABASE_URL || 'postgres://krikbuzz:krikbuzz@localhost:5434/krikbuzz',
  dbPoolSize: Number(env.DB_POOL_SIZE) || 10,
  dbTimeoutMs: Number(env.DB_TIMEOUT_MS) || 5000,
  // Proxies in front of the app. Too high, and clients can fake their address.
  // Too low, and everyone seems to share the proxy's.
  trustProxyHops: Number(env.TRUST_PROXY_HOPS) || 0,
  // A header in which the proxy puts each fan's address, for hosts where the number of
  // proxies varies. Only safe when the proxy refuses or replaces one sent by a client.
  clientIpHeader: (env.CLIENT_IP_HEADER || '').toLowerCase(),
  // Only needed to run more than one copy of the server.
  redisUrl: env.REDIS_URL || '',
  // Without a secret, logins end at every restart, but tokens can't be forged.
  jwtSecret: env.JWT_SECRET || randomBytes(32).toString('hex'),
  // AI is optional. Without a key, every ball keeps its ready-made line.
  geminiApiKey: env.GEMINI_API_KEY || '',
  geminiModel: env.GEMINI_MODEL || 'gemini-3.5-flash-lite',
  geminiUrl: env.GEMINI_URL || 'https://generativelanguage.googleapis.com',
  simulatorEnabled: env.SIMULATOR !== 'off',
  simulatorIntervalMs: Number(env.SIM_INTERVAL_MS) || 2500,
});
