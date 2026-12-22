// Usage: npm run set-role -- someone@example.com admin
// The only way to make an admin: it needs direct access to the database.
import { pool, query } from '../src/db.js';

const [email, role] = process.argv.slice(2);
try {
  const { rows } = await query(
    'UPDATE users SET role = $2 WHERE lower(email) = lower($1) RETURNING email, role', [email, role],
  );
  if (!rows[0]) throw new Error(`no user with email ${email}`);
  console.log(`${rows[0].email} is now ${rows[0].role}`);
} catch (err) {
  console.error('could not set the role:', err.message);
  process.exitCode = 1;
}
await pool.end();
