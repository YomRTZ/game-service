/**
 * sessionRepository.js
 *
 * All durable reads/writes for game_sessions and the ball-sequence column
 * on matches.  Redis still owns the hot real-time state; this module is the
 * source of truth for history, admin reporting, and crash recovery.
 */

const pool = require('../config/database');

// ─── upsert / phase transitions ──────────────────────────────────────────────

/**
 * Create a new game_session row (NX – do nothing if already exists).
 * Called by registerSession when the room-service notifies us of a new
 * session for the first time.
 */
async function insertGameSession({ sessionId, roomId, stakeAmount, commissionPercent, entryEndsAt }) {
  await pool.query(
    `INSERT INTO game_sessions
       (session_id, room_id, stake_amount, commission_percent, status, entry_ends_at)
     VALUES ($1, $2, $3, $4, 'WAITING', $5)
     ON CONFLICT (session_id) DO NOTHING`,
    [sessionId, roomId, stakeAmount, commissionPercent,
     entryEndsAt ? new Date(entryEndsAt) : null]
  );
}

/**
 * Transition WAITING → SELECTING and persist the selection window end time.
 */
async function markSelecting(sessionId, selectionEndsAt) {
  await pool.query(
    `UPDATE game_sessions
     SET status = 'SELECTING',
         selection_ends_at = $2
     WHERE session_id = $1 AND status = 'WAITING'`,
    [sessionId, new Date(selectionEndsAt)]
  );
}

/**
 * Transition SELECTING → PLAYING and persist the ball sequence for recovery.
 * Called once at game start before the first ball is drawn.
 */
async function markPlaying(sessionId, ballSequence) {
  await pool.query(
    `UPDATE game_sessions
     SET status = 'PLAYING',
         locked_at = CURRENT_TIMESTAMP
     WHERE session_id = $1 AND status = 'SELECTING'`,
    [sessionId]
  );
  // Store the ball sequence on the match row so it survives a restart.
  await pool.query(
    `UPDATE matches
     SET ball_sequence = $2
     WHERE session_id = $1`,
    [sessionId, ballSequence]
  );
}

/**
 * Transition → FINISHED.
 */
async function markFinished(sessionId) {
  await pool.query(
    `UPDATE game_sessions
     SET status = 'FINISHED',
         finished_at = CURRENT_TIMESTAMP
     WHERE session_id = $1 AND status <> 'FINISHED'`,
    [sessionId]
  );
}

/**
 * Transition → CANCELLED.
 */
async function markCancelled(sessionId) {
  await pool.query(
    `UPDATE game_sessions
     SET status = 'CANCELLED',
         cancelled_at = CURRENT_TIMESTAMP
     WHERE session_id = $1 AND status NOT IN ('FINISHED', 'CANCELLED')`,
    [sessionId]
  );
}

// ─── recovery ────────────────────────────────────────────────────────────────

/**
 * Load all sessions that were WAITING, SELECTING, or PLAYING at the time of
 * the last shutdown.  Returns the data needed to rebuild Redis state and re-add
 * sessions to the active set.
 */
async function getActiveSessions() {
  const result = await pool.query(
    `SELECT
       gs.session_id,
       gs.room_id,
       gs.stake_amount,
       gs.commission_percent,
       gs.status,
       gs.entry_ends_at,
       gs.selection_ends_at,
       gs.locked_at,
       gs.created_at,
       m.id            AS match_id,
       m.called_numbers,
       m.ball_sequence
     FROM game_sessions gs
     LEFT JOIN matches m ON m.session_id = gs.session_id
     WHERE gs.status IN ('WAITING', 'SELECTING', 'PLAYING')
     ORDER BY gs.created_at`
  );
  return result.rows;
}

/**
 * Load the players for a session that was PLAYING at restart, so their
 * card data can be re-injected into Redis.
 */
async function getSessionPlayers(sessionId) {
  const result = await pool.query(
    `SELECT mt.telegram_id, mt.cartela_number, mt.card_data, mt.first_name, rsp.stake_amount
     FROM match_tickets mt
     JOIN matches m ON m.id = mt.match_id
     LEFT JOIN room_session_players rsp
       ON rsp.session_id = m.session_id AND rsp.telegram_id = mt.telegram_id
     WHERE m.session_id = $1`,
    [sessionId]
  );
  return result.rows.map((r) => ({
    telegramId: r.telegram_id,
    firstName: r.first_name || '',
    cartelaNumber: r.cartela_number,
    card: r.card_data,
    stakeAmount: Number(r.stake_amount),
  }));
}

module.exports = {
  insertGameSession,
  markSelecting,
  markPlaying,
  markFinished,
  markCancelled,
  getActiveSessions,
  getSessionPlayers,
};
