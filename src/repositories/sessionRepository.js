'use strict';

// sessionRepository.js — game_sessions phase transitions and crash-recovery reads.

const pool = require('../config/database');

// Insert a new game_session row (NX — skipped when it already exists).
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

// Transition WAITING → SELECTING and persist the selection window end.
async function markSelecting(sessionId, selectionEndsAt) {
  await pool.query(
    `UPDATE game_sessions
     SET status = 'SELECTING',
         selection_ends_at = $2
     WHERE session_id = $1 AND status = 'WAITING'`,
    [sessionId, new Date(selectionEndsAt)]
  );
}

// Transition SELECTING → PLAYING and persist the ball sequence for recovery.
async function markPlaying(sessionId, ballSequence) {
  await pool.query(
    `UPDATE game_sessions
     SET status = 'PLAYING',
         locked_at = CURRENT_TIMESTAMP
     WHERE session_id = $1 AND status = 'SELECTING'`,
    [sessionId]
  );
  await pool.query(
    `UPDATE matches
     SET ball_sequence = $2
     WHERE session_id = $1`,
    [sessionId, ballSequence]
  );
}

// Transition the session to FINISHED.
async function markFinished(sessionId) {
  await pool.query(
    `UPDATE game_sessions
     SET status = 'FINISHED',
         finished_at = CURRENT_TIMESTAMP
     WHERE session_id = $1 AND status <> 'FINISHED'`,
    [sessionId]
  );
}

// Transition the session to CANCELLED.
async function markCancelled(sessionId) {
  await pool.query(
    `UPDATE game_sessions
     SET status = 'CANCELLED',
         cancelled_at = CURRENT_TIMESTAMP
     WHERE session_id = $1 AND status NOT IN ('FINISHED', 'CANCELLED')`,
    [sessionId]
  );
}

// Sessions that were live at the last shutdown, for Redis rehydration.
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

// Players of a PLAYING session at restart, for card re-injection into Redis.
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
