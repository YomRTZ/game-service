const { randomUUID } = require('node:crypto');
const redis = require('../config/redis');
const pool = require('../config/database');
const { createBallSequence, getBallLetter } = require('../domain/bingoBalls');
const { hasWon } = require('../domain/winDetection');
const {
  createInitialSessionState,
  getPhaseDeadline,
  advanceExpiredEntryPhase,
  CARTELA_SELECTION_WINDOW_MS,
  ENTRY_WINDOW_MS,
} = require('../domain/sessionPhases');
const {
  insertGameSession,
  markSelecting,
  markPlaying,
  markFinished,
  markCancelled,
  getActiveSessions,
  getSessionPlayers,
} = require('../repositories/sessionRepository');

const ACTIVE_SESSIONS_KEY = 'game:active_sessions';
const SESSION_TTL_SECONDS = 60 * 60;
const BALL_INTERVAL_MS = 3500;
const instanceId = randomUUID();
let tickInProgress = false;

function stateKey(sessionId) {
  return `session:${sessionId}:state`;
}

function sessionRoom(sessionId) {
  return `session:${sessionId}`;
}

async function readState(sessionId) {
  const value = await redis.get(stateKey(sessionId));
  return value ? JSON.parse(value) : null;
}

async function writeState(sessionId, state) {
  await redis.set(stateKey(sessionId), JSON.stringify(state), { EX: SESSION_TTL_SECONDS });
}

async function getLobbySnapshot(sessionId) {
  const [state, reservations, players] = await Promise.all([
    readState(sessionId),
    redis.sMembers(`session:${sessionId}:cartelas`),
    redis.hVals(`session:${sessionId}:players`),
  ]);
  const occupiedCartelas = new Set(reservations.map(Number));

  let winners = null;
  if (state?.status === 'FINISHED') {
    // First try Redis (populated by settleWinners at game-end, fastest path).
    if (Array.isArray(state.winners) && state.winners.length > 0) {
      winners = state.winners;
    } else {
      // Fall back to DB — covers restarts where Redis TTL expired.
      try {
        const result = await pool.query(
          `SELECT winners FROM matches WHERE session_id = $1 AND status = 'FINISHED'`,
          [sessionId]
        );
        if (result.rows[0]?.winners) {
          winners = result.rows[0].winners;
        }
      } catch (e) {
        console.error(`[game-service] Could not load winners for session ${sessionId}:`, e.message);
      }
    }
  }

  return {
    sessionId: Number(sessionId),
    status: state?.status || 'WAITING',
    countdownEndsAt: state?.countdownEndsAt || null,
    entryEndsAt: state?.entryEndsAt || null,
    selectionEndsAt: state?.selectionEndsAt || null,
    playersCount: players.length,
    winners,
    cartelas: Array.from({ length: 100 }, (_, index) => ({
      number: index + 1,
      occupied: occupiedCartelas.has(index + 1),
    })),
    players: players.map((value) => {
      const player = JSON.parse(value);
      return {
        firstName: player.firstName,
        cartelaNumber: player.cartelaNumber,
      };
    }),
  };
}

async function broadcastLobby(io, sessionId) {
  const lobby = await getLobbySnapshot(sessionId);
  io.to(sessionRoom(sessionId)).emit('lobby:update', lobby);
  return lobby;
}

async function registerSession({ sessionId, roomId, stakeAmount, commissionPercent, createdAt }) {
  const initialState = createInitialSessionState({
    sessionId,
    roomId,
    stakeAmount,
    commissionPercent: Number(commissionPercent),
    createdAt,
  });
  await redis.set(stateKey(sessionId), JSON.stringify(initialState), {
    NX: true,
    EX: SESSION_TTL_SECONDS,
  });
  let state = await readState(sessionId);
  if (state?.status === 'COUNTDOWN') {
    state = {
      ...state,
      status: 'SELECTING',
      selectionEndsAt: state.countdownEndsAt,
    };
    await writeState(sessionId, state);
  } else if (state?.status === 'WAITING' && !Number.isFinite(state.entryEndsAt)) {
    state = createInitialSessionState({
      sessionId: state.sessionId,
      roomId: state.roomId,
      stakeAmount: state.stakeAmount,
      commissionPercent: state.commissionPercent,
      createdAt: null, // force reset from now
    });
    await writeState(sessionId, state);
  } else if (state?.status === 'WAITING' && Number.isFinite(state.entryEndsAt) && state.entryEndsAt < Date.now()) {
    // Timer already expired before any player joined — reset from now
    state = createInitialSessionState({
      sessionId: state.sessionId,
      roomId: state.roomId,
      stakeAmount: state.stakeAmount,
      commissionPercent: state.commissionPercent,
      createdAt: null,
    });
    await writeState(sessionId, state);
  }
  if (state && ['WAITING', 'SELECTING', 'PLAYING'].includes(state.status)) {
    await redis.sAdd(ACTIVE_SESSIONS_KEY, String(sessionId));
  }
  // Persist to DB (NX — only inserts if not already there).
  await insertGameSession({
    sessionId: state.sessionId,
    roomId: state.roomId,
    stakeAmount: state.stakeAmount,
    commissionPercent: state.commissionPercent,
    entryEndsAt: state.entryEndsAt,
  });
  // Push entry window timestamps back to room-service (fire-and-forget).
  pushPhaseToRoomService(state.sessionId, { entryEndsAt: state.entryEndsAt });
  return state;
}

async function refreshSession(io, sessionId) {
  return broadcastLobby(io, sessionId);
}

async function saveMatch(state, players) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    const totalStake = players.reduce((sum, player) => sum + Number(player.stakeAmount), 0);
    const prizePool = totalStake * (1 - Number(state.commissionPercent) / 100);
    await client.query(
      `INSERT INTO matches (session_id, room_id, prize_pool, status)
       VALUES ($1, $2, $3, 'PLAYING')
       ON CONFLICT (session_id) DO NOTHING`,
      [state.sessionId, state.roomId, prizePool]
    );
    const match = await client.query('SELECT id FROM matches WHERE session_id = $1', [state.sessionId]);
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

async function lockInRoomService(sessionId) {
  const response = await fetch(
    `${process.env.ROOM_SERVICE_URL}/internal/sessions/${sessionId}/lock`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Internal-Api-Key': process.env.INTERNAL_API_KEY,
      },
      body: '{}',
    }
  );
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(body.error || `Room service returned ${response.status}.`);
    error.status = response.status;
    throw error;
  }
  return body;
}

async function completeInRoomService(sessionId) {
  try {
    const response = await fetch(
      `${process.env.ROOM_SERVICE_URL}/internal/sessions/${sessionId}/complete`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Internal-Api-Key': process.env.INTERNAL_API_KEY,
        },
        body: '{}',
      }
    );
    if (!response.ok) {
      const body = await response.json().catch(() => ({}));
      console.error(`[game-service] Could not complete session ${sessionId} in room-service: ${body.error || response.status}`);
    }
  } catch (error) {
    console.error(`[game-service] Complete-session request failed for ${sessionId}:`, error);
  }
}

async function reopenInRoomService(sessionId) {
  try {
    const response = await fetch(
      `${process.env.ROOM_SERVICE_URL}/internal/sessions/${sessionId}/reopen`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Internal-Api-Key': process.env.INTERNAL_API_KEY,
        },
        body: '{}',
      }
    );
    if (!response.ok) {
      const body = await response.json().catch(() => ({}));
      console.error(`[game-service] Could not reopen session ${sessionId} in room-service: ${body.error || response.status}`);
    }
  } catch (error) {
    console.error(`[game-service] Reopen-session request failed for ${sessionId}:`, error);
  }
}

function pushPhaseToRoomService(sessionId, phase) {
  fetch(
    `${process.env.ROOM_SERVICE_URL}/internal/sessions/${sessionId}/phase`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Internal-Api-Key': process.env.INTERNAL_API_KEY,
      },
      body: JSON.stringify(phase),
    }
  ).catch((err) =>
    console.error(`[game-service] pushPhase failed for session ${sessionId}:`, err.message)
  );
}

/**
 * creditWinnersInPlayerService
 *
 * Calls the player-service /internal/wallet/wins endpoint to credit
 * WIN_CREDIT transactions.  Returns the array of credit results.
 */
async function creditWinnersInPlayerService(matchId, winners) {
  const response = await fetch(
    `${process.env.PLAYER_SERVICE_URL}/internal/wallet/wins`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Internal-Api-Key': process.env.INTERNAL_API_KEY,
      },
      body: JSON.stringify({ matchId, winners }),
    }
  );
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(body.error || `Player service returned ${response.status} crediting winners.`);
    error.status = response.status;
    throw error;
  }
  return body.results || [];
}

/**
 * settleWinners
 *
 * Given a match and the list of winning players, splits the prize pool
 * equally, credits every winner's wallet, records the winners on the
 * matches row, emits game:winners, and closes the session.
 */
async function settleWinners(io, sessionId, state, matchId, prizePool, winningPlayers, calledNumbers) {
  const count = winningPlayers.length;
  // Split to 2 decimal places; first winner gets any remainder cent.
  const shareBase = Math.floor((prizePool / count) * 100) / 100;
  const remainder = Math.round((prizePool - shareBase * count) * 100) / 100;

  const winners = winningPlayers.map((player, i) => ({
    telegramId: player.telegramId,
    amount: i === 0 ? shareBase + remainder : shareBase,
    idempotencyKey: `win:${matchId}:${player.telegramId}`,
  }));

  // Credit wallets (idempotent — safe to retry).
  let creditResults = [];
  try {
    creditResults = await creditWinnersInPlayerService(matchId, winners);
  } catch (err) {
    console.error(`[game-service] Failed to credit winners for match ${matchId}:`, err);
    // Still close the game; a manual reconciliation can retry later.
  }

  // Build the public winner payload (balances come from credit results).
  const balanceMap = Object.fromEntries(
    creditResults.map((r) => [r.telegramId, r.balance])
  );
  const winnersPayload = winners.map((w) => {
    const player = winningPlayers.find((p) => p.telegramId === w.telegramId);
    return {
      telegramId: w.telegramId,
      firstName: player?.firstName || '',
      cartelaNumber: player?.cartelaNumber,
      prize: w.amount,
      newBalance: balanceMap[w.telegramId] ?? null,
    };
  });

  // The DB-safe shape (no newBalance — that's ephemeral wallet data).
  const winnersForDb = winnersPayload.map(({ telegramId, firstName, cartelaNumber, prize }) => ({
    telegramId, firstName, cartelaNumber, prize,
  }));

  // Persist winners to the matches table — full array in JSONB + legacy single-winner columns.
  const winnerTelegramIds = winningPlayers.map((p) => p.telegramId);
  const winnerCartelas   = winningPlayers.map((p) => p.cartelaNumber);
  await pool.query(
    `UPDATE matches
     SET status              = 'FINISHED',
         finished_at         = CURRENT_TIMESTAMP,
         called_numbers      = $2,
         winner_telegram_id  = $3,
         winning_cartela     = $4,
         winners             = $5::jsonb
     WHERE session_id = $1`,
    [
      sessionId,
      calledNumbers,
      winnerTelegramIds[0],
      winnerCartelas[0],
      JSON.stringify(winnersForDb),
    ]
  );

  // Mark session closed in DB and room-service.
  const finishedState = { ...state, status: 'FINISHED', finishedAt: Date.now(), winners: winnersForDb };
  delete finishedState.ballSequence;
  await writeState(sessionId, finishedState);
  await redis.sRem(ACTIVE_SESSIONS_KEY, String(sessionId));
  await completeInRoomService(sessionId);
  await markFinished(sessionId).catch((e) =>
    console.error(`[game-service] markFinished DB error session ${sessionId}:`, e)
  );

  // Emit to the whole room first, then personalised to each winner.
  io.to(sessionRoom(sessionId)).emit('game:winners', {
    sessionId: Number(sessionId),
    matchId,
    calledNumbers,
    winners: winnersForDb,
  });
  for (const w of winnersPayload) {
    io.to(`player:${w.telegramId}`).emit('game:you-won', {
      sessionId: Number(sessionId),
      matchId,
      prize: w.prize,
      newBalance: w.newBalance,
      cartelaNumber: w.cartelaNumber,
    });
  }

  io.to(sessionRoom(sessionId)).emit('game:finished', {
    sessionId: Number(sessionId),
    calledNumbers,
  });
}

async function lockAndStart(io, sessionId, state) {
  const { expiredPlayers = [] } = await lockInRoomService(sessionId);
  for (const player of expiredPlayers) {
    const { telegramId, refunded } = player;
    io.to(`player:${telegramId}`).emit('session:entry-expired', {
      sessionId: Number(sessionId),
      refunded,
    });
  }
  const playerValues = await redis.hVals(`session:${sessionId}:players`);
  if (!playerValues.length) {
    const closed = { ...state, status: 'CANCELLED', countdownEndsAt: null };
    await writeState(sessionId, closed);
    await redis.sRem(ACTIVE_SESSIONS_KEY, String(sessionId));
    await completeInRoomService(sessionId);
    await markCancelled(sessionId).catch((e) =>
      console.error(`[game-service] markCancelled DB error session ${sessionId}:`, e)
    );
    pushPhaseToRoomService(sessionId, { cancelledAt: Date.now() });
    io.to(sessionRoom(sessionId)).emit('session:cancelled', { sessionId });
    return;
  }

  const players = playerValues.map((value) => JSON.parse(value));

  // ── Solo-player guard ────────────────────────────────────────────────────
  // A game needs at least 2 players with a cartela selected. If only 1 made it
  // through, restart the SELECTING window so more players can join, and notify
  // the lone player so they can decide to wait or leave.
  const selectedPlayers = players.filter((p) => p.cartelaNumber !== null && p.card !== null);
  if (selectedPlayers.length < 2) {
    const selectionEndsAt = Date.now() + CARTELA_SELECTION_WINDOW_MS;
    const extendedState = {
      ...state,
      status: 'SELECTING',
      selectionEndsAt,
      countdownEndsAt: selectionEndsAt,
      lastCountdownSecond: null,
    };
    await writeState(sessionId, extendedState);
    await markSelecting(sessionId, selectionEndsAt).catch((e) =>
      console.error(`[game-service] markSelecting (solo retry) DB error session ${sessionId}:`, e)
    );
    pushPhaseToRoomService(sessionId, { selectionEndsAt });
    await broadcastLobby(io, sessionId);
    // Notify the solo player personally so they can choose to wait or leave.
    if (selectedPlayers.length === 1) {
      io.to(`player:${selectedPlayers[0].telegramId}`).emit('session:solo-player', {
        sessionId: Number(sessionId),
        selectionEndsAt,
      });
    } else {
      // No one selected — cancel.
      const closed = { ...state, status: 'CANCELLED', countdownEndsAt: null };
      await writeState(sessionId, closed);
      await redis.sRem(ACTIVE_SESSIONS_KEY, String(sessionId));
      await completeInRoomService(sessionId);
      await markCancelled(sessionId).catch((e) =>
        console.error(`[game-service] markCancelled DB error session ${sessionId}:`, e)
      );
      pushPhaseToRoomService(sessionId, { cancelledAt: Date.now() });
      io.to(sessionRoom(sessionId)).emit('session:cancelled', { sessionId });
    }
    return;
  }
  const matchId = await saveMatch(state, players);
  const ballSequence = createBallSequence();
  const nextState = {
    ...state,
    status: 'PLAYING',
    lockedAt: Date.now(),
    matchId,
    ballSequence,
    nextBallIndex: 0,
    calledNumbers: [],
    nextBallAt: Date.now() + BALL_INTERVAL_MS,
  };
  await writeState(sessionId, nextState);
  // Persist PLAYING transition + ball sequence to DB.
  await markPlaying(sessionId, ballSequence).catch((e) =>
    console.error(`[game-service] markPlaying DB error session ${sessionId}:`, e)
  );
  pushPhaseToRoomService(sessionId, { lockedAt: Date.now(), playerCount: players.length });

  const lobby = await getLobbySnapshot(sessionId);
  io.to(sessionRoom(sessionId)).emit('session:locked', lobby);
  io.to(sessionRoom(sessionId)).emit('game:started', {
    sessionId: Number(sessionId),
    matchId,
    cartelas: lobby.cartelas,
    playerIds: players.map((player) => player.telegramId),
  });
  for (const player of players) {
    io.to(`player:${player.telegramId}`).emit('game:card', {
      sessionId: Number(sessionId),
      cartelaNumber: player.cartelaNumber,
      card: player.card,
    });
  }
}

async function callNextBall(io, sessionId, state) {
  const index = state.nextBallIndex || 0;
  const number = state.ballSequence[index];
  if (!number) {
    await finishMatch(io, sessionId, state);
    return;
  }

  const calledNumbers = [...(state.calledNumbers || []), number];
  const isFinalBall = calledNumbers.length === 75;

  // ── Win detection ────────────────────────────────────────────────────────
  // Load every player's card from Redis (already there from lockAndStart).
  const playerValues = await redis.hVals(`session:${sessionId}:players`);
  const calledSet = new Set(calledNumbers);

  const winningPlayers = playerValues
    .map((v) => JSON.parse(v))
    .filter((p) => p.card && hasWon(p.card, calledSet));

  if (winningPlayers.length) {
    // Fetch the prize pool from the match row.
    const matchRow = await pool.query(
      'SELECT id, prize_pool FROM matches WHERE session_id = $1',
      [sessionId]
    );
    const matchId   = matchRow.rows[0]?.id;
    const prizePool = Number(matchRow.rows[0]?.prize_pool ?? 0);

    // Persist the final called-numbers list before settling.
    await pool.query(
      `UPDATE matches SET called_numbers = $1 WHERE session_id = $2`,
      [calledNumbers, sessionId]
    );

    // Emit the last ball before announcing winners.
    io.to(sessionRoom(sessionId)).emit('game:ball-called', {
      sessionId: Number(sessionId),
      number,
      letter: getBallLetter(number),
      index: calledNumbers.length,
      total: 75,
      calledNumbers,
    });

    const nextState = {
      ...state,
      calledNumbers,
      currentBall: number,
      nextBallIndex: index + 1,
      status: 'FINISHED',
      finishedAt: Date.now(),
    };
    delete nextState.ballSequence;
    await writeState(sessionId, nextState);

    await settleWinners(io, sessionId, nextState, matchId, prizePool, winningPlayers, calledNumbers);
    return;
  }
  // ── No winners this ball ─────────────────────────────────────────────────

  await pool.query(
    `UPDATE matches
     SET called_numbers = $1,
         status = CASE WHEN $2 THEN 'FINISHED' ELSE status END,
         finished_at = CASE WHEN $2 THEN CURRENT_TIMESTAMP ELSE finished_at END
     WHERE session_id = $3`,
    [calledNumbers, isFinalBall, sessionId]
  );

  const nextState = {
    ...state,
    calledNumbers,
    currentBall: number,
    nextBallIndex: index + 1,
    nextBallAt: isFinalBall ? null : Date.now() + BALL_INTERVAL_MS,
    status: isFinalBall ? 'FINISHED' : 'PLAYING',
    ...(isFinalBall ? { finishedAt: Date.now() } : {}),
  };
  if (isFinalBall) delete nextState.ballSequence;
  await writeState(sessionId, nextState);

  io.to(sessionRoom(sessionId)).emit('game:ball-called', {
    sessionId: Number(sessionId),
    number,
    letter: getBallLetter(number),
    index: calledNumbers.length,
    total: 75,
    calledNumbers,
  });

  if (isFinalBall) {
    await redis.sRem(ACTIVE_SESSIONS_KEY, String(sessionId));
    await completeInRoomService(sessionId);
    await markFinished(sessionId).catch((e) =>
      console.error(`[game-service] markFinished DB error session ${sessionId}:`, e)
    );
    io.to(sessionRoom(sessionId)).emit('game:finished', {
      sessionId: Number(sessionId),
      calledNumbers,
    });
  }
}

async function finishMatch(io, sessionId, state) {
  await pool.query(
    `UPDATE matches SET status = 'FINISHED', finished_at = CURRENT_TIMESTAMP
     WHERE session_id = $1 AND status = 'PLAYING'`,
    [sessionId]
  );
  const finishedState = { ...state, status: 'FINISHED', finishedAt: Date.now() };
  delete finishedState.ballSequence;
  await writeState(sessionId, finishedState);
  await redis.sRem(ACTIVE_SESSIONS_KEY, String(sessionId));
  await completeInRoomService(sessionId);
  await markFinished(sessionId).catch((e) =>
    console.error(`[game-service] markFinished DB error session ${sessionId}:`, e)
  );
  io.to(sessionRoom(sessionId)).emit('game:finished', {
    sessionId: Number(sessionId),
    calledNumbers: state.calledNumbers || [],
  });
}

async function withSchedulerLock(callback) {
  const lockKey = 'game:scheduler:lock';
  const locked = await redis.set(lockKey, instanceId, { NX: true, PX: 5000 });
  if (!locked) return;
  try {
    await callback();
  } finally {
    await redis.eval(
      `if redis.call('GET', KEYS[1]) == ARGV[1] then
         return redis.call('DEL', KEYS[1])
       end
       return 0`,
      { keys: [lockKey], arguments: [instanceId] }
    );
  }
}

async function tick(io) {
  if (tickInProgress) return;
  tickInProgress = true;
  try {
    await withSchedulerLock(async () => {
      const sessions = await redis.sMembers(ACTIVE_SESSIONS_KEY);
      for (const sessionId of sessions) {
        try {
          const state = await readState(sessionId);
          if (!state || !['WAITING', 'SELECTING', 'PLAYING'].includes(state.status)) {
            await redis.sRem(ACTIVE_SESSIONS_KEY, sessionId);
            continue;
          }

          if (state.status === 'WAITING' || state.status === 'SELECTING') {
            const phaseDeadline = getPhaseDeadline(state);
            if (!Number.isFinite(phaseDeadline)) {
              await redis.sRem(ACTIVE_SESSIONS_KEY, sessionId);
              continue;
            }
            const secondsRemaining = Math.max(0, Math.ceil((phaseDeadline - Date.now()) / 1000));
            if (state.status === 'WAITING' && secondsRemaining === 0) {
              // Check if only 1 player is in the room before opening cartela selection.
              const playerValues = await redis.hVals(`session:${sessionId}:players`);
              if (playerValues.length < 2) {
                if (playerValues.length === 1) {
                  // Restart the WAITING timer and notify the solo player.
                  const entryEndsAt = Date.now() + ENTRY_WINDOW_MS;
                  const soloState = {
                    ...state,
                    entryEndsAt,
                    countdownEndsAt: entryEndsAt,
                    lastCountdownSecond: null,
                  };
                  await writeState(sessionId, soloState);
                  await reopenInRoomService(sessionId);
                  await broadcastLobby(io, sessionId);
                  const solo = JSON.parse(playerValues[0]);
                  io.to(`player:${solo.telegramId}`).emit('session:solo-player', {
                    sessionId: Number(sessionId),
                    entryEndsAt,
                  });
                } else {
                  // No players — cancel.
                  const closed = { ...state, status: 'CANCELLED', countdownEndsAt: null };
                  await writeState(sessionId, closed);
                  await redis.sRem(ACTIVE_SESSIONS_KEY, String(sessionId));
                  await completeInRoomService(sessionId);
                  await markCancelled(sessionId).catch((e) =>
                    console.error(`[game-service] markCancelled DB error session ${sessionId}:`, e)
                  );
                  pushPhaseToRoomService(sessionId, { cancelledAt: Date.now() });
                  io.to(sessionRoom(sessionId)).emit('session:cancelled', { sessionId: Number(sessionId) });
                }
                continue;
              }
              const nextState = advanceExpiredEntryPhase(state);
              await writeState(sessionId, nextState);
              await markSelecting(sessionId, nextState.selectionEndsAt).catch((e) =>
                console.error(`[game-service] markSelecting DB error session ${sessionId}:`, e)
              );
              pushPhaseToRoomService(sessionId, { selectionEndsAt: nextState.selectionEndsAt });
              await broadcastLobby(io, sessionId);
              continue;
            }
            if (state.status === 'SELECTING' && secondsRemaining === 0) {
              await lockAndStart(io, sessionId, state);
              continue;
            }
            if (state.lastCountdownSecond !== secondsRemaining) {
              const nextState = { ...state, lastCountdownSecond: secondsRemaining };
              await writeState(sessionId, nextState);
              io.to(sessionRoom(sessionId)).emit('lobby:countdown', {
                sessionId: Number(sessionId),
                status: state.status,
                secondsRemaining,
                countdownEndsAt: phaseDeadline,
              });
            }
          } else if (Date.now() >= state.nextBallAt) {
            await callNextBall(io, sessionId, state);
          }
        } catch (error) {
          console.error(`[game-service] Could not advance session ${sessionId}:`, error);
        }
      }
    });
  } catch (error) {
    console.error('[game-service] Countdown scheduler error:', error);
  } finally {
    tickInProgress = false;
  }
}

/**
 * recoverSessions
 *
 * On startup, load any WAITING / SELECTING / PLAYING sessions from the DB and
 * re-hydrate Redis so the scheduler can resume without missing a beat.
 * This makes the game-service resilient to restarts — Redis is rebuilt from
 * the durable DB record rather than being treated as the source of truth.
 */
async function recoverSessions() {
  const rows = await getActiveSessions();
  if (!rows.length) return;

  console.log(`[game-service] Recovering ${rows.length} active session(s) from DB…`);

  for (const row of rows) {
    const sessionId = row.session_id;
    try {
      // Only write to Redis if no state exists yet (NX) — avoids clobbering
      // a state that another instance already wrote during a rolling restart.
      const existing = await readState(sessionId);
      if (!existing) {
        let state;
        if (row.status === 'PLAYING' && row.ball_sequence?.length) {
          // Re-build PLAYING state from the persisted ball sequence.
          state = {
            sessionId: row.session_id,
            roomId: row.room_id,
            stakeAmount: Number(row.stake_amount),
            commissionPercent: Number(row.commission_percent),
            status: 'PLAYING',
            matchId: row.match_id,
            ballSequence: row.ball_sequence,
            nextBallIndex: (row.called_numbers || []).length,
            calledNumbers: row.called_numbers || [],
            currentBall: (row.called_numbers || []).slice(-1)[0] || null,
            nextBallAt: Date.now() + BALL_INTERVAL_MS,
            lockedAt: row.locked_at ? new Date(row.locked_at).getTime() : Date.now(),
          };

          // Re-populate the Redis player hash so socket joins work.
          const players = await getSessionPlayers(sessionId);
          for (const player of players) {
            await redis.hSet(
              `session:${sessionId}:players`,
              player.telegramId,
              JSON.stringify({
                telegramId: player.telegramId,
                firstName: player.firstName || '',
                username: player.username || '',
                stakeAmount: player.stakeAmount,
                cartelaNumber: player.cartelaNumber,
                card: player.card,
              })
            );
            await redis.sAdd(`session:${sessionId}:cartelas`, String(player.cartelaNumber));
          }
          await redis.expire(`session:${sessionId}:players`, SESSION_TTL_SECONDS);
          await redis.expire(`session:${sessionId}:cartelas`, SESSION_TTL_SECONDS);
        } else if (row.status === 'SELECTING') {
          const selectionEndsAt = row.selection_ends_at
            ? new Date(row.selection_ends_at).getTime()
            : Date.now() + 30_000;
          state = {
            sessionId: row.session_id,
            roomId: row.room_id,
            stakeAmount: Number(row.stake_amount),
            commissionPercent: Number(row.commission_percent),
            status: 'SELECTING',
            selectionEndsAt,
            countdownEndsAt: selectionEndsAt,
            entryEndsAt: row.entry_ends_at ? new Date(row.entry_ends_at).getTime() : null,
          };
        } else {
          // WAITING — rebuild from stored entry window.
          const entryEndsAt = row.entry_ends_at
            ? new Date(row.entry_ends_at).getTime()
            : Date.now() + 120_000;
          state = {
            sessionId: row.session_id,
            roomId: row.room_id,
            stakeAmount: Number(row.stake_amount),
            commissionPercent: Number(row.commission_percent),
            status: 'WAITING',
            entryEndsAt,
            countdownEndsAt: entryEndsAt,
          };
        }
        await writeState(sessionId, state);
      }

      await redis.sAdd(ACTIVE_SESSIONS_KEY, String(sessionId));
      console.log(`[game-service] Recovered session ${sessionId} (${row.status})`);
    } catch (err) {
      console.error(`[game-service] Failed to recover session ${sessionId}:`, err);
    }
  }
}

function startScheduler(io) {
  recoverSessions().catch((err) =>
    console.error('[game-service] Session recovery error:', err)
  );
  const timer = setInterval(() => tick(io), 250);
  timer.unref();
}
module.exports = {
  registerSession,
  refreshSession,
  cancelSession: async (io, sessionId) => {
    const state = await readState(sessionId);
    if (!state) {
      const err = new Error('Game session does not exist.');
      err.status = 404;
      throw err;
    }
    if (!['WAITING', 'SELECTING'].includes(state.status)) {
      const err = new Error('Session cannot be cancelled once the game is in progress.');
      err.status = 409;
      throw err;
    }
    const closed = { ...state, status: 'CANCELLED', countdownEndsAt: null };
    await writeState(sessionId, closed);
    await redis.sRem(ACTIVE_SESSIONS_KEY, String(sessionId));
    await completeInRoomService(sessionId);
    await markCancelled(sessionId).catch((e) =>
      console.error(`[game-service] markCancelled DB error session ${sessionId}:`, e)
    );
    pushPhaseToRoomService(sessionId, { cancelledAt: Date.now() });
    io.to(sessionRoom(sessionId)).emit('session:cancelled', {
      sessionId: Number(sessionId),
      reason: 'player_left',
    });
  },
  joinSession: async (io, socket, sessionId, telegramId) => {
    const state = await readState(sessionId);
    if (!state) throw new Error('Game session does not exist.');

    const playerValue = await redis.hGet(`session:${sessionId}:players`, telegramId);
    if (!playerValue) throw new Error('Join this game from the Mini App before connecting.');
    const player = JSON.parse(playerValue);

    await socket.join(sessionRoom(sessionId));
    await socket.join(`player:${telegramId}`);
    socket.emit('session:state', state);
    socket.emit('lobby:update', await getLobbySnapshot(sessionId));
    if (state.status === 'PLAYING') {
      socket.emit('game:card', {
        sessionId: Number(sessionId),
        cartelaNumber: player.cartelaNumber,
        card: player.card,
      });
    }
    return player;
  },
  watchSession: async (io, socket, sessionId, telegramId) => {
    const state = await readState(sessionId);
    if (!state) throw new Error('Game session does not exist.');
    await socket.join(sessionRoom(sessionId));
    const { ballSequence, ...publicState } = state;
    socket.emit('session:state', publicState);
    socket.emit('lobby:update', await getLobbySnapshot(sessionId));
    const playerValue = await redis.hGet(`session:${sessionId}:players`, telegramId);
    if (playerValue) {
      const player = JSON.parse(playerValue);
      await socket.join(`player:${telegramId}`);
      if (state.status === 'PLAYING') {
        socket.emit('game:card', {
          sessionId: Number(sessionId),
          cartelaNumber: player.cartelaNumber,
          card: player.card,
        });
      }
    }
    return state;
  },
  startScheduler,
  readState,
};
