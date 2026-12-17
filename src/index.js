const express = require('express');
const { createServer } = require('node:http');
const { Server } = require('socket.io');
const { createAdapter } = require('@socket.io/redis-adapter');
const pinoHttp = require('pino-http');
const redis = require('./config/redis');
const { createPubSubClient } = require('./config/redisPubSub');
const pool = require('./config/database');
const runMigrations = require('./config/runMigrations');
const createInternalRoutes = require('./routes/internalRoutes');
const { joinSession, watchSession, startScheduler } = require('./services/gameManager');

const logger = pinoHttp({
  name: 'game-service',
  level: process.env.LOG_LEVEL || 'info',
  autoLogging: { ignore: (req) => req.url === '/health' },
});

const app = express();
const server = createServer(app);
const PORT = Number(process.env.PORT || 3003);
const allowedOrigins = [...new Set([
  ...(process.env.WEB_APP_ORIGIN || '').split(','),
  'http://localhost:5173',
].map((value) => {
  try {
    return new URL(value.trim()).origin;
  } catch {
    return '';
  }
}).filter(Boolean))];

// Create pub/sub clients before constructing the Server so they can be
// passed to createAdapter(). They are connected in start() below.
const pubClient = createPubSubClient();
const subClient = pubClient.duplicate();

const io = new Server(server, {
  cors: { origin: allowedOrigins, methods: ['GET', 'POST'] },
  path: '/socket.io/',
  // Tune ping to give mobile clients on slow connections more headroom
  pingInterval: 25_000,
  pingTimeout:  30_000,
});

app.disable('x-powered-by');
app.use(logger);
app.use(express.json({ limit: '32kb' }));
app.use((req, res, next) => {
  const origin = req.get('Origin');
  if (origin && allowedOrigins.includes(origin)) {
    res.set('Access-Control-Allow-Origin', origin);
    res.set('Vary', 'Origin');
    res.set('Access-Control-Allow-Headers', 'Content-Type, X-Telegram-Init-Data');
    res.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  }
  if (req.method === 'OPTIONS') {
    return res.sendStatus(origin && !allowedOrigins.includes(origin) ? 403 : 204);
  }
  next();
});

app.get('/health', (_req, res) => res.json({ status: 'ok' }));
app.use('/internal', createInternalRoutes(io));

// Public leaderboard — returns top 10 players by win count for today / week / month.
app.get('/api/games/leaderboard', async (req, res, next) => {
  try {
    const period = req.query.period;
    const allowed = ['today', 'week', 'month'];
    if (!allowed.includes(period)) {
      return res.status(400).json({ error: 'period must be today, week, or month.' });
    }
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
    res.json({
      period,
      players: result.rows.map((row, i) => ({
        rank: i + 1,
        telegramId: row.telegram_id,
        name: row.first_name || 'Player',
        wins: row.wins,
        totalPrize: Number(row.total_prize),
      })),
    });
  } catch (error) {
    next(error);
  }
});
app.use((error, _req, res, _next) => {
  const status = error.status || 500;
  if (status === 500) console.error('[game-service] Request error:', error);
  res.status(status).json({ error: status === 500 ? 'Internal game-service error.' : error.message });
});

io.use(async (socket, next) => {
  try {
    const initData = socket.handshake.auth?.initData;
    if (typeof initData !== 'string' || !initData) {
      return next(new Error('Open the game from Telegram to connect.'));
    }
    const response = await fetch(`${process.env.PLAYER_SERVICE_URL}/internal/players/resolve`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Internal-Api-Key': process.env.INTERNAL_API_KEY,
      },
      body: JSON.stringify({ initData }),
    });
    const player = await response.json().catch(() => ({}));
    if (!response.ok) return next(new Error(player.error || 'Telegram authentication failed.'));
    socket.data.player = player;
    next();
  } catch (error) {
    next(error);
  }
});

io.on('connection', (socket) => {
  socket.emit('connected', { telegramId: socket.data.player.telegramId });
  socket.on('session:watch', async (payload, acknowledge) => {
    try {
      const sessionId = Number(payload?.sessionId);
      if (!Number.isInteger(sessionId) || sessionId <= 0) {
        throw new Error('Invalid game session.');
      }
      await watchSession(io, socket, sessionId, socket.data.player.telegramId);
      if (typeof acknowledge === 'function') acknowledge({ ok: true, sessionId });
    } catch (error) {
      if (typeof acknowledge === 'function') acknowledge({ ok: false, error: error.message });
    }
  });
  socket.on('session:join', async (payload, acknowledge) => {
    try {
      const sessionId = Number(payload?.sessionId);
      if (!Number.isInteger(sessionId) || sessionId <= 0) {
        throw new Error('Invalid game session.');
      }
      const player = await joinSession(io, socket, sessionId, socket.data.player.telegramId);
      if (typeof acknowledge === 'function') {
        acknowledge({ ok: true, sessionId, cartelaNumber: player.cartelaNumber });
      }
    } catch (error) {
      if (typeof acknowledge === 'function') acknowledge({ ok: false, error: error.message });
    }
  });
});

async function start() {
  for (const name of ['INTERNAL_API_KEY', 'PLAYER_SERVICE_URL', 'ROOM_SERVICE_URL']) {
    if (!process.env[name]) throw new Error(`${name} is required.`);
  }
  // Connect all three Redis clients concurrently
  await Promise.all([redis.connect(), pubClient.connect(), subClient.connect()]);
  // Attach the Redis adapter so Socket.IO events are broadcast across all
  // instances via Redis pub/sub
  io.adapter(createAdapter(pubClient, subClient));
  await runMigrations();
  server.listen(PORT, () => {
    console.log(`game-service running on port ${PORT}`);
    startScheduler(io);
  });
}

start().catch(async (error) => {
  console.error('[game-service] Startup error:', error);
  await Promise.all([
    redis.quit().catch(() => {}),
    pubClient.quit().catch(() => {}),
    subClient.quit().catch(() => {}),
    pool.end().catch(() => {}),
  ]);
  process.exit(1);
});

function shutdown(signal) {
  console.log(`[game-service] ${signal} received — shutting down gracefully`);
  server.close(() => {
    io.close();
    Promise.all([
      redis.quit().catch((err) => console.error('[game-service] Redis shutdown failed:', err)),
      pubClient.quit().catch((err) => console.error('[game-service] Redis pub shutdown failed:', err)),
      subClient.quit().catch((err) => console.error('[game-service] Redis sub shutdown failed:', err)),
      pool.end().catch((err) => console.error('[game-service] PostgreSQL shutdown failed:', err)),
    ]).then(() => process.exit(0));
  });
  setTimeout(() => process.exit(1), 10_000).unref();
}
process.once('SIGINT',  () => shutdown('SIGINT'));
process.once('SIGTERM', () => shutdown('SIGTERM'));
