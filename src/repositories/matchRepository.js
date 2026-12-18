'use strict';

// matchRepository.js — all SQL for the matches and match_tickets tables.

const pool = require('../config/database');

// Winners JSONB for a finished session, or null when absent.
async function getSessionWinners(sessionId) {
  const result = await pool.query(
    `SELECT winners FROM matches WHERE session_id = $1 AND status = 'FINISHED'`,
    [sessionId]
  );
  return result.rows[0]?.winners || null;
}

// Match id and prize pool for a session (used at win-settlement time).
async function getMatchPrizePool(sessionId) {
  const result = await pool.query(
    'SELECT id, prize_pool FROM matches WHERE session_id = $1',
    [sessionId]
  );
  return {
    matchId:   result.rows[0]?.id ?? null,
    prizePool: Number(result.rows[0]?.prize_pool ?? 0),
  };
}

// Create the match row and its tickets atomically when a game starts.
async function saveMatchWithTickets({ sessionId, roomId, prizePool, players }) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `INSERT INTO matches (session_id, room_id, prize_pool, status)
       VALUES ($1, $2, $3, 'PLAYING')
       ON CONFLICT (session_id) DO NOTHING`,
      [sessionId, roomId, prizePool]
    );
    const match = await client.query('SELECT id FROM matches WHERE session_id = $1', [sessionId]);
    const matchId = match.rows[0].id;

    for (const player of players) {
      await client.query(
        `INSERT INTO match_tickets (match_id, telegram_id, cartela_number, card_data, first_name)
         VALUES ($1, $2, $3, $4::jsonb, $5)
         ON CONFLICT (match_id, cartela_number) DO NOTHING`,
        [matchId, player.telegramId, player.cartelaNumber, JSON.stringify(player.card), player.firstName || '']
      );
    }
    await client.query('COMMIT');
    return matchId;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

// Persist the full called-numbers list just before winner settlement.
async function saveCalledNumbers(sessionId, calledNumbers) {
  await pool.query(
    `UPDATE matches SET called_numbers = $1 WHERE session_id = $2`,
    [calledNumbers, sessionId]
  );
}

// Ball-by-ball called-numbers persistence; optionally flips the row to FINISHED.
async function recordCalledNumbers(sessionId, calledNumbers, finished) {
  await pool.query(
    `UPDATE matches
     SET called_numbers = $1,
         status = CASE WHEN $2 THEN 'FINISHED' ELSE status END,
         finished_at = CASE WHEN $2 THEN CURRENT_TIMESTAMP ELSE finished_at END
     WHERE session_id = $3`,
    [calledNumbers, finished, sessionId]
  );
}

// Persist the finished match with its winners (JSONB plus legacy columns).
async function recordWinners({ sessionId, calledNumbers, winnerTelegramId, winningCartela, winners }) {
  await pool.query(
    `UPDATE matches
     SET status              = 'FINISHED',
         finished_at         = CURRENT_TIMESTAMP,
         called_numbers      = $2,
         winner_telegram_id  = $3,
         winning_cartela     = $4,
         winners             = $5::jsonb
     WHERE session_id = $1`,
    [sessionId, calledNumbers, winnerTelegramId, winningCartela, JSON.stringify(winners)]
  );
}

// Close a match that ran out of balls with no winner detected.
async function finishMatchRow(sessionId) {
  await pool.query(
    `UPDATE matches SET status = 'FINISHED', finished_at = CURRENT_TIMESTAMP
     WHERE session_id = $1 AND status = 'PLAYING'`,
    [sessionId]
  );
}

// Top-10 leaderboard by win count within a period ('today' | 'week' | 'month').
async function getLeaderboard(period) {
  const interval = period === 'today' ? '1 day' : period === 'week' ? '7 days' : '30 days';
  const result = await pool.query(
    `SELECT
       w->>'telegramId'    AS telegram_id,
       w->>'firstName'     AS first_name,
       COUNT(*)::int       AS wins,
       SUM((w->>'prize')::numeric)::numeric AS total_prize
     FROM matches m,
          jsonb_array_elements(m.winners) AS w
     WHERE m.status    = 'FINISHED'
       AND m.winners   IS NOT NULL
       AND m.finished_at >= NOW() - $1::interval
     GROUP BY w->>'telegramId', w->>'firstName'
     ORDER BY wins DESC, total_prize DESC
     LIMIT 10`,
    [interval]
  );
  return result.rows.map((row, index) => ({
    rank:        index + 1,
    telegramId:  row.telegram_id,
    name:        row.first_name || 'Player',
    wins:        row.wins,
    totalPrize:  Number(row.total_prize),
  }));
}

module.exports = {
  getSessionWinners,
  getMatchPrizePool,
  saveMatchWithTickets,
  saveCalledNumbers,
  recordCalledNumbers,
  recordWinners,
  finishMatchRow,
  getLeaderboard,
};
