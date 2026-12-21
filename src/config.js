// Central place for settings read from the environment, so the rest of the
// code never touches process.env directly.
const env = process.env;

export const config = Object.freeze({
  port: Number(env.PORT) || 3000,
  nodeEnv: env.NODE_ENV || 'development',
  isProduction: env.NODE_ENV === 'production',
});
