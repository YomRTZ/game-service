const { randomUUID } = require('node:crypto');
const redis = require('../config/redis');
const pool = require('../config/database');
const { createBallSequence, getBallLetter } = require('../domain/bingoBalls');

const ACTIVE_SESSIONS_KEY = 'game:active_sessions';
const SESSION_TTL_SECONDS = 60 * 60;
const COUNTDOWN_SECONDS = 30;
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
  return {
    sessionId: Number(sessionId),
    status: state?.status || 'WAITING',
    countdownEndsAt: state?.countdownEndsAt || null,
    playersCount: players.length,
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
  const initialState = {
    sessionId,
    roomId,
    stakeAmount,
    commissionPercent,
    status: 'WAITING',
    createdAt,
    countdownEndsAt: null,
  };
  await redis.set(stateKey(sessionId), JSON.stringify(initialState), {
    NX: true,
    EX: SESSION_TTL_SECONDS,
  });
  return readState(sessionId);
}

async function refreshSession(io, sessionId) {
  return broadcastLobby(io, sessionId);
}

async function startCountdown(io, sessionId) {
  const now = Date.now();
  const result = await redis.eval(
    `local value = redis.call('GET', KEYS[1])
     if not value then return 'SESSION_MISSING' end
     local state = cjson.decode(value)
     if state.status ~= 'WAITING' then return value end
     if redis.call('HLEN', KEYS[2]) == 0 then return 'NO_PLAYERS' end
     state.status = 'COUNTDOWN'
     state.startedAt = tonumber(ARGV[1])
     state.countdownEndsAt = tonumber(ARGV[1]) + tonumber(ARGV[2]) * 1000
     local updated = cjson.encode(state)
     redis.call('SET', KEYS[1], updated, 'EX', ARGV[3])
     redis.call('SADD', KEYS[3], ARGV[4])
     return updated`,
    {
      keys: [
        stateKey(sessionId),
        `session:${sessionId}:players`,
        ACTIVE_SESSIONS_KEY,
      ],
      arguments: [
        String(now),
        String(COUNTDOWN_SECONDS),
        String(SESSION_TTL_SECONDS),
        String(sessionId),
      ],
    }
  );
  if (result === 'SESSION_MISSING') {
    const error = new Error('Game session has not been registered.');
    error.status = 404;
    throw error;
  }
  if (result === 'NO_PLAYERS') {
    const error = new Error('A player must join before the countdown can start.');
    error.status = 409;
    throw error;
  }

  const updated = JSON.parse(result);
  await broadcastLobby(io, sessionId);
  return updated;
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
        `INSERT INTO match_tickets (match_id, telegram_id, cartela_number, card_data)
         VALUES ($1, $2, $3, $4::jsonb)
         ON CONFLICT (match_id, cartela_number) DO NOTHING`,
        [matchId, player.telegramId, player.cartelaNumber, JSON.stringify(player.card)]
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
}

async function lockAndStart(io, sessionId, state) {
  await lockInRoomService(sessionId);
  const playerValues = await redis.hVals(`session:${sessionId}:players`);
  if (!playerValues.length) {
    const closed = { ...state, status: 'CANCELLED', countdownEndsAt: null };
    await writeState(sessionId, closed);
    await redis.sRem(ACTIVE_SESSIONS_KEY, String(sessionId));
    io.to(sessionRoom(sessionId)).emit('session:cancelled', { sessionId });
    return;
  }

  const players = playerValues.map((value) => JSON.parse(value));
  const matchId = await saveMatch(state, players);
  const nextState = {
    ...state,
    status: 'PLAYING',
    lockedAt: Date.now(),
    matchId,
    ballSequence: createBallSequence(),
    nextBallIndex: 0,
    calledNumbers: [],
    nextBallAt: Date.now() + BALL_INTERVAL_MS,
  };
  await writeState(sessionId, nextState);

  const lobby = await getLobbySnapshot(sessionId);
  io.to(sessionRoom(sessionId)).emit('session:locked', lobby);
  io.to(sessionRoom(sessionId)).emit('game:started', {
    sessionId: Number(sessionId),
    matchId,
    cartelas: lobby.cartelas,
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
          if (!state || !['COUNTDOWN', 'PLAYING'].includes(state.status)) {
            await redis.sRem(ACTIVE_SESSIONS_KEY, sessionId);
            continue;
          }

          if (state.status === 'COUNTDOWN') {
            const secondsRemaining = Math.max(0, Math.ceil((state.countdownEndsAt - Date.now()) / 1000));
            if (state.lastCountdownSecond !== secondsRemaining) {
              const nextState = { ...state, lastCountdownSecond: secondsRemaining };
              await writeState(sessionId, nextState);
              io.to(sessionRoom(sessionId)).emit('lobby:countdown', {
                sessionId: Number(sessionId),
                secondsRemaining,
                countdownEndsAt: state.countdownEndsAt,
              });
            }
            if (secondsRemaining === 0) await lockAndStart(io, sessionId, state);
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

function startScheduler(io) {
  const timer = setInterval(() => tick(io), 250);
  timer.unref();
}

module.exports = {
  registerSession,
  refreshSession,
  startCountdown,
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
};
