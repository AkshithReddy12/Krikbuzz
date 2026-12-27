import { Router } from 'express';
import { logIn, requireUser, signUp } from '../auth.js';
import { clientAddress } from '../client-address.js';
import { hasBlockedWord } from '../moderation.js';
import { take, tooMany } from '../rate-limit.js';

export const authRouter = Router();

const isText = (value, min, max) =>
  typeof value === 'string' && value.length >= min && value.length <= max && !/\p{Cc}/u.test(value);
const trim = (value) => (typeof value === 'string' ? value.trim() : value);

// Sign ups allowed in an hour from one address. It is high because a whole office or
// college can share one. A taken email counts too, or anyone could check without end
// which emails have an account.
const SIGNUPS_PER_HOUR = 1000;

// Only these fields are ever read, so a client can't choose its own role.
authRouter.post('/signup', async (req, res) => {
  const { password, ...body } = req.body ?? {};
  const email = trim(body.email);
  const name = trim(body.name);
  const problem =
    (!(isText(email, 3, 254) && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) && 'a valid email is required') ||
    (!isText(password, 8, 128) && 'password must be 8 to 128 characters') ||
    (!isText(name, 1, 60) && 'name must be 1 to 60 characters') ||
    (hasBlockedWord(name) && 'please choose another name'); // names show in chat and on the leaderboard
  if (problem) return res.status(400).json({ error: problem });
  const { retryAfter } = await take([[`signup:${clientAddress(req)}`, SIGNUPS_PER_HOUR]], 3600);
  if (retryAfter) return tooMany(res, 'too_many_attempts', retryAfter);
  const session = await signUp({ email, password, name });
  if (!session) return res.status(409).json({ error: 'email_taken' });
  res.status(201).json(session);
});

// Failed log ins allowed in 15 minutes. Both limits are per account, so nothing a
// stranger does can lock out everyone who shares an address. The tight one is for
// one address, so guessing from elsewhere doesn't quickly lock the owner out.
const loginLimits = (ip, email) => [
  [`login-pair:${ip}:${email}`, 10],
  [`login-account:${email}`, 100],
];

// The try is counted before the password is checked, so guesses sent together
// can't slip past the limit. A correct password gives it back.
async function limitedLogIn(ip, email, password) {
  const { release, retryAfter } = await take(loginLimits(ip, email), 15 * 60);
  if (retryAfter) return { retryAfter };
  const session = await logIn({ email, password });
  if (session) await release();
  return { session };
}

// The same log in sent many times at once, as in a load test, is one try.
const inProgress = new Map();
function logInOnce(...args) {
  const key = JSON.stringify(args);
  if (!inProgress.has(key)) inProgress.set(key, limitedLogIn(...args).finally(() => inProgress.delete(key)));
  return inProgress.get(key);
}

authRouter.post('/login', async (req, res) => {
  const { password } = req.body ?? {};
  const email = trim(req.body?.email);
  if (!isText(email, 1, 254) || !isText(password, 1, 128)) {
    return res.status(400).json({ error: 'email and password are required' });
  }
  const { session, retryAfter } = await logInOnce(clientAddress(req), email, password);
  if (retryAfter) return tooMany(res, 'too_many_attempts', retryAfter);
  if (!session) return res.status(401).json({ error: 'wrong_email_or_password' });
  res.json(session);
});

authRouter.get('/me', requireUser, (req, res) => res.json({ user: req.user }));
