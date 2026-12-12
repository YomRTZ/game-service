const express = require('express');
const { createServer } = require('node:http');
const { Server } = require('socket.io');
const redis = require('./config/redis');
const pool = require('./config/database');
const runMigrations = require('./config/runMigrations');
const createInternalRoutes = require('./routes/internalRoutes');
const { joinSession, watchSession, startScheduler } = require('./services/gameManager');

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

const io = new Server(server, {
  cors: { origin: allowedOrigins, methods: ['GET', 'POST'] },
  path: '/socket.io/',
});

app.disable('x-powered-by');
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

function startKeepAlive(port) {
  const interval = 4 * 60 * 1000; // ping every 4 minutes
  setInterval(() => {
    fetch(`http://127.0.0.1:${port}/health`).catch(() => {});
  }, interval);
}

async function start() {
  for (const name of ['INTERNAL_API_KEY', 'PLAYER_SERVICE_URL', 'ROOM_SERVICE_URL']) {
    if (!process.env[name]) throw new Error(`${name} is required.`);
  }
  await redis.connect();
  await runMigrations();
  server.listen(PORT, () => {
    console.log(`game-service running on port ${PORT}`);
    startScheduler(io);
    startKeepAlive(PORT);
  });
}

start().catch(async (error) => {
  console.error('[game-service] Startup error:', error);
  await redis.quit().catch(() => {});
  await pool.end().catch(() => {});
  process.exit(1);
});

process.once('SIGINT', () => {
  io.close();
  redis.quit().catch((error) => console.error('[game-service] Redis shutdown failed:', error));
  pool.end().catch((error) => console.error('[game-service] PostgreSQL shutdown failed:', error));
});
process.once('SIGTERM', () => {
  io.close();
  redis.quit().catch((error) => console.error('[game-service] Redis shutdown failed:', error));
  pool.end().catch((error) => console.error('[game-service] PostgreSQL shutdown failed:', error));
});
