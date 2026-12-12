const ENTRY_WINDOW_MS = 120_000;
const CARTELA_SELECTION_WINDOW_MS = 30_000;

function createInitialSessionState(session, now = Date.now()) {
  const parsedCreatedAt = session.createdAt == null
    ? Number.NaN
    : new Date(session.createdAt).getTime();
  const entryStartsAt = Number.isFinite(parsedCreatedAt) ? parsedCreatedAt : now;
  // If the session was created in the past (e.g. service was sleeping), reset the
  // entry window from now so it is never already-expired on first registration.
  const effectiveStart = entryStartsAt < now ? now : entryStartsAt;
  const entryEndsAt = effectiveStart + ENTRY_WINDOW_MS;

  return {
    sessionId: session.sessionId,
    roomId: session.roomId,
    stakeAmount: session.stakeAmount,
    commissionPercent: session.commissionPercent,
    status: 'WAITING',
    createdAt: session.createdAt,
    entryEndsAt,
    countdownEndsAt: entryEndsAt,
  };
}

function getPhaseDeadline(state) {
  if (state.status === 'WAITING' && Number.isFinite(state.entryEndsAt)) return state.entryEndsAt;
  if (state.status === 'SELECTING' && Number.isFinite(state.selectionEndsAt)) return state.selectionEndsAt;
  return null;
}

function advanceExpiredEntryPhase(state, now = Date.now()) {
  if (state.status !== 'WAITING' || !Number.isFinite(state.entryEndsAt) || now < state.entryEndsAt) return null;
  const selectionEndsAt = state.entryEndsAt + CARTELA_SELECTION_WINDOW_MS;
  return {
    ...state,
    status: 'SELECTING',
    selectionEndsAt,
    countdownEndsAt: selectionEndsAt,
    lastCountdownSecond: null,
  };
}

module.exports = {
  ENTRY_WINDOW_MS,
  CARTELA_SELECTION_WINDOW_MS,
  createInitialSessionState,
  getPhaseDeadline,
  advanceExpiredEntryPhase,
};
