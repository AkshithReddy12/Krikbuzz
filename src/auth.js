// Accounts, passwords and tokens. Tokens say who a user is, never what they
// may do: the role is read from the database on every request.
import { randomBytes } from 'node:crypto';
import { hash, verify } from '@node-rs/argon2';
import jwt from 'jsonwebtoken';
import { config } from './config.js';
import { query } from './db.js';

const PUBLIC_COLUMNS = 'id::int, email, name, role';

// Argon2id with the settings OWASP recommends (19 MB, 2 passes). It runs off
// the main thread, so logins don't hold up live balls.
//
// Checked when the email is unknown, so a login takes the same time either way
// and doesn't reveal who has an account.
const DUMMY_HASH = await hash(randomBytes(16));

const session = (user) => ({
  token: jwt.sign({}, config.jwtSecret, { subject: String(user.id), expiresIn: '7d' }),
  user,
});

// Returns null when the email is taken. New accounts are always fans.
export async function signUp({ email, password, name }) {
  const { rows } = await query(
    `INSERT INTO users (email, password_hash, name) VALUES ($1, $2, $3)
     ON CONFLICT DO NOTHING RETURNING ${PUBLIC_COLUMNS}`,
    [email, await hash(password), name],
  );
  return rows[0] ? session(rows[0]) : null;
}

// Returns null for a wrong password and an unknown email alike.
export async function logIn({ email, password }) {
  const { rows } = await query(
    `SELECT ${PUBLIC_COLUMNS}, password_hash FROM users WHERE lower(email) = lower($1)`, [email],
  );
  const { password_hash: stored = DUMMY_HASH, ...user } = rows[0] ?? {};
  return (await verify(stored, password)) && rows[0] ? session(user) : null;
}

// Middleware: sets req.user, or answers 401.
export async function requireUser(req, res, next) {
  const [scheme, token] = (req.get('authorization') ?? '').split(' ');
  let id;
  try {
    if (/^bearer$/i.test(scheme)) id = jwt.verify(token, config.jwtSecret, { algorithms: ['HS256'] }).sub;
  } catch { /* expired, forged or malformed */ }
  const { rows } = id ? await query(`SELECT ${PUBLIC_COLUMNS} FROM users WHERE id = $1`, [id]) : { rows: [] };
  if (!rows[0]) return res.status(401).json({ error: 'login_required' });
  req.user = rows[0];
  next();
}

// Middleware, used after requireUser.
export function requireAdmin(req, res, next) {
  if (req.user.role !== 'admin') return res.status(403).json({ error: 'admin_only' });
  next();
}
