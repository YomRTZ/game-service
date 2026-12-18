'use strict';

// publicRoutes.js — public HTTP glue for the game-service; SQL lives in repositories.

const express = require('express');
const { getLeaderboard } = require('../repositories/matchRepository');

const router = express.Router();
const ALLOWED_PERIODS = ['today', 'week', 'month'];

// Top-10 leaderboard by win count for the requested period.
router.get('/games/leaderboard', async (req, res, next) => {
  try {
    const period = req.query.period;
    if (!ALLOWED_PERIODS.includes(period)) {
      return res.status(400).json({ error: 'period must be today, week, or month.' });
    }
    res.json({ period, players: await getLeaderboard(period) });
  } catch (error) {
    next(error);
  }
});

module.exports = router;
