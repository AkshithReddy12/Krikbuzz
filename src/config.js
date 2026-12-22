// Central place for settings read from the environment, so the rest of the
// code never touches process.env directly.
const env = process.env;

export const config = Object.freeze({
  port: Number(env.PORT) || 3000,
  nodeEnv: env.NODE_ENV || 'development',
  isProduction: env.NODE_ENV === 'production',
  databaseUrl: env.DATABASE_URL || 'postgres://krikbuzz:krikbuzz@localhost:5434/krikbuzz',
  dbPoolSize: Number(env.DB_POOL_SIZE) || 10,
  dbTimeoutMs: Number(env.DB_TIMEOUT_MS) || 5000,
  simulatorEnabled: env.SIMULATOR !== 'off',
  simulatorIntervalMs: Number(env.SIM_INTERVAL_MS) || 2500,
});
