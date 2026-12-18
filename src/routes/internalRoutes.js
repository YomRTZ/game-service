'use strict';

// internalRoutes.js — internal HTTP glue for the game-service; logic lives in use-cases/repositories.

const express = require('express');
const requireInternalKey = require('../middleware/requireInternalKey');
const {
  registerSession,
  refreshSession,
  cancelSession,
  readState,
} = require('../use-cases/gameUseCases');
const { getSessionWinners } = require('../repositories/matchRepository');

function validSessionId(value) {
  const sessionId = Number(value);
  return Number.isInteger(sessionId) && sessionId > 0 ? sessionId : null;
}

function createInternalRoutes(io) {
  const router = express.Router();
  router.use(requireInternalKey);

  // Register (or re-confirm) a session pushed by the room-service.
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

  // Re-broadcast the lobby snapshot for a session.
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

  // Cancel a session that has not started playing yet.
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

  // Winners for a session: Redis state first, DB fallback.
  router.get('/sessions/:sessionId/winners', async (req, res, next) => {
    try {
      const sessionId = validSessionId(req.params.sessionId);
      if (!sessionId) return res.status(400).json({ error: 'Invalid session ID.' });
      const state = await readState(sessionId);
      const winners = state?.winners ?? await getSessionWinners(sessionId);
      res.json({ sessionId, winners });
    } catch (error) {
      next(error);
    }
  });

  return router;
}

module.exports = createInternalRoutes;
