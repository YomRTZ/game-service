const express = require('express');
const pool = require('../config/database');
const requireInternalKey = require('../middleware/requireInternalKey');
const {
  registerSession,
  refreshSession,
  cancelSession,
  readState,
} = require('../services/gameManager');

function validSessionId(value) {
  const sessionId = Number(value);
  return Number.isInteger(sessionId) && sessionId > 0 ? sessionId : null;
}

function createInternalRoutes(io) {
  const router = express.Router();
  router.use(requireInternalKey);

  router.post('/sessions/register', async (req, res, next) => {
    try {
      const { sessionId, roomId, stakeAmount, createdAt } = req.body;
      const commissionPercent = Number(req.body.commissionPercent);
      if (!Number.isInteger(sessionId) || !Number.isInteger(roomId) ||
          ![10, 20, 50, 100].includes(stakeAmount) ||
          !Number.isFinite(commissionPercent) || commissionPercent < 0 || commissionPercent > 100) {
        return res.status(400).json({ error: 'Invalid game session registration.' });
      }
      const state = await registerSession({
        sessionId,
        roomId,
        stakeAmount,
        commissionPercent,
        createdAt,
      });
      res.json({ sessionId, status: state.status });
    } catch (error) {
      next(error);
    }
  });

  router.post('/sessions/:sessionId/refresh', async (req, res, next) => {
    try {
      const sessionId = validSessionId(req.params.sessionId);
      if (!sessionId) return res.status(400).json({ error: 'Invalid session ID.' });
      const lobby = await refreshSession(io, sessionId);
      res.json({ sessionId, playersCount: lobby.playersCount });
    } catch (error) {
      next(error);
    }
  });

  router.post('/sessions/:sessionId/cancel', async (req, res, next) => {
    try {
      const sessionId = validSessionId(req.params.sessionId);
      if (!sessionId) return res.status(400).json({ error: 'Invalid session ID.' });
      await cancelSession(io, sessionId);
      res.json({ sessionId, status: 'CANCELLED' });
    } catch (error) {
      next(error);
    }
  });

  router.get('/sessions/:sessionId/winners', async (req, res, next) => {
    try {
      const sessionId = validSessionId(req.params.sessionId);
      if (!sessionId) return res.status(400).json({ error: 'Invalid session ID.' });
      // Try Redis first (fast path), then fall back to DB.
      const state = await readState(sessionId);
      if (state?.winners) {
        return res.json({ sessionId, winners: state.winners });
      }
      const result = await pool.query(
        `SELECT winners FROM matches WHERE session_id = $1 AND status = 'FINISHED'`,
        [sessionId]
      );
      res.json({ sessionId, winners: result.rows[0]?.winners || null });
    } catch (error) {
      next(error);
    }
  });

  return router;
}

module.exports = createInternalRoutes;
