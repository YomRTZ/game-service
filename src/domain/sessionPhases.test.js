const test = require('node:test');
const assert = require('node:assert/strict');
const {
  ENTRY_WINDOW_MS,
  CARTELA_SELECTION_WINDOW_MS,
  createInitialSessionState,
  getPhaseDeadline,
  advanceExpiredEntryPhase,
} = require('./sessionPhases');

test('creates a 120-second room entry deadline from room creation', () => {
  const createdAt = new Date(1_800_000_000_000).toISOString();
  const state = createInitialSessionState({
    sessionId: 7,
    roomId: 2,
    stakeAmount: 10,
    commissionPercent: 20,
    createdAt,
  });

  assert.equal(state.status, 'WAITING');
  assert.equal(state.entryEndsAt, 1_800_000_000_000 + ENTRY_WINDOW_MS);
  assert.equal(getPhaseDeadline(state), state.entryEndsAt);
});

test('uses the current time when a session has no creation timestamp', () => {
  const state = createInitialSessionState({
    sessionId: 7,
    roomId: 2,
    stakeAmount: 10,
    commissionPercent: 20,
  }, 1_800_000_000_000);

  assert.equal(state.entryEndsAt, 1_800_000_000_000 + ENTRY_WINDOW_MS);
});

test('opens the number-selection phase for 30 seconds after the entry deadline', () => {
  const state = {
    status: 'WAITING',
    entryEndsAt: 1_800_000_120_000,
  };

  assert.equal(advanceExpiredEntryPhase(state, state.entryEndsAt - 1), null);
  const selecting = advanceExpiredEntryPhase(state, state.entryEndsAt);

  assert.equal(selecting.status, 'SELECTING');
  assert.equal(selecting.selectionEndsAt, state.entryEndsAt + CARTELA_SELECTION_WINDOW_MS);
  assert.equal(getPhaseDeadline(selecting), selecting.selectionEndsAt);
});
