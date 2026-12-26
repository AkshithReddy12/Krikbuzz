// Fan chat. Messages are stored first, then sent live.
import { query } from './db.js';

const MAX_LENGTH = 280;
const COLUMNS = 'c.id::int, u.id::int AS user_id, u.name, c.text, c.created_at';

// Returns the text to store, or null when it is blank, too long or not text.
export function cleanText(value) {
  if (typeof value !== 'string') return null;
  const text = value.replace(/\s+/g, ' ').trim();
  const visible = /[\p{L}\p{N}\p{P}\p{S}]/u.test(text) && !/\p{Cc}/u.test(text);
  // Counts characters as Postgres does, so an emoji is one, not two.
  return visible && [...text].length <= MAX_LENGTH ? text : null;
}

export async function addMessage(matchId, userId, text) {
  const { rows } = await query(
    `WITH c AS (INSERT INTO chat_messages (match_id, user_id, text) VALUES ($1, $2, $3) RETURNING *)
     SELECT ${COLUMNS} FROM c JOIN users u ON u.id = c.user_id`,
    [matchId, userId, text],
  );
  return rows[0];
}

// The latest messages, oldest first, for a fan who has just opened the match.
export async function recentMessages(matchId, limit = 50) {
  const { rows } = await query(
    `SELECT ${COLUMNS} FROM chat_messages c JOIN users u ON u.id = c.user_id
     WHERE c.match_id = $1 ORDER BY c.id DESC LIMIT $2`,
    [matchId, limit],
  );
  return rows.reverse();
}
