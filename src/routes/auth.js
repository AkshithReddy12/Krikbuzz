import { Router } from 'express';
import { logIn, requireUser, signUp } from '../auth.js';

export const authRouter = Router();

const isText = (value, min, max) =>
  typeof value === 'string' && value.length >= min && value.length <= max && !/\p{Cc}/u.test(value);
const trim = (value) => (typeof value === 'string' ? value.trim() : value);

// Only these fields are ever read, so a client can't choose its own role.
authRouter.post('/signup', async (req, res) => {
  const { password, ...body } = req.body ?? {};
  const email = trim(body.email);
  const name = trim(body.name);
  const problem =
    (!(isText(email, 3, 254) && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) && 'a valid email is required') ||
    (!isText(password, 8, 128) && 'password must be 8 to 128 characters') ||
    (!isText(name, 1, 60) && 'name must be 1 to 60 characters');
  if (problem) return res.status(400).json({ error: problem });
  const session = await signUp({ email, password, name });
  if (!session) return res.status(409).json({ error: 'email_taken' });
  res.status(201).json(session);
});

authRouter.post('/login', async (req, res) => {
  const { email, password } = req.body ?? {};
  if (!isText(email, 1, 254) || !isText(password, 1, 128)) {
    return res.status(400).json({ error: 'email and password are required' });
  }
  const session = await logIn({ email: email.trim(), password });
  if (!session) return res.status(401).json({ error: 'wrong_email_or_password' });
  res.json(session);
});

authRouter.get('/me', requireUser, (req, res) => res.json({ user: req.user }));
