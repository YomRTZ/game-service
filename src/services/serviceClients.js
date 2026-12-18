'use strict';

// serviceClients.js — every outbound HTTP call made by the game-service.

const ROOM_SERVICE_URL   = () => process.env.ROOM_SERVICE_URL;
const PLAYER_SERVICE_URL = () => process.env.PLAYER_SERVICE_URL;
const INTERNAL_API_KEY   = () => process.env.INTERNAL_API_KEY;

const REQUEST_TIMEOUT_MS = 15_000;
const MAX_ATTEMPTS       = 3;
const RETRY_DELAY_MS     = 1_000;

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// POST JSON with retry on 5xx; throws a status-tagged error on failure.
async function postJson(url, body) {
  let response = null;

  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
    try {
      response = await fetch(url, {
        method:  'POST',
        headers: {
          'Content-Type':       'application/json',
          'X-Internal-Api-Key': INTERNAL_API_KEY(),
        },
        body:   JSON.stringify(body),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });

      if (response.status < 500 || attempt === MAX_ATTEMPTS - 1) break;
      await response.body?.cancel();
    } catch (cause) {
      if (attempt === MAX_ATTEMPTS - 1) {
        const error = new Error('A required internal service is unavailable.');
        error.status = 503;
        error.cause  = cause;
        throw error;
      }
    }
    await wait(RETRY_DELAY_MS);
  }

  const result = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(result.error || `Service request failed with status ${response.status}.`);
    error.status = response.status;
    error.code   = result.code;
    throw error;
  }
  return result;
}

// POST without awaiting or surfacing errors (phase push-backs that must not block the loop).
function fireAndForget(url, body, label) {
  fetch(url, {
    method:  'POST',
    headers: {
      'Content-Type':       'application/json',
      'X-Internal-Api-Key': INTERNAL_API_KEY(),
    },
    body: JSON.stringify(body),
  }).catch((err) => console.error(`[game-service] ${label} failed:`, err.message));
}

// Room-service calls

// Lock a session and get the players whose selection window expired.
async function lockRoomSession(sessionId) {
  return postJson(`${ROOM_SERVICE_URL()}/internal/sessions/${sessionId}/lock`, {});
}

// Reopen a session that was prematurely locked (solo-player restart).
async function reopenRoomSession(sessionId) {
  return postJson(`${ROOM_SERVICE_URL()}/internal/sessions/${sessionId}/reopen`, {});
}

// Mark a session completed in the room-service after the game ends.
async function completeRoomSession(sessionId) {
  return postJson(`${ROOM_SERVICE_URL()}/internal/sessions/${sessionId}/complete`, {});
}

// Push a phase-boundary update to the room-service (fire-and-forget).
function pushPhaseToRoom(sessionId, phase) {
  fireAndForget(
    `${ROOM_SERVICE_URL()}/internal/sessions/${sessionId}/phase`,
    phase,
    `pushPhase session=${sessionId}`
  );
}

// Player-service calls

// Credit prize money to one or more winners; returns the credit results.
async function creditWinners(matchId, winners) {
  const body = await postJson(`${PLAYER_SERVICE_URL()}/internal/wallet/wins`, {
    matchId,
    winners,
  });
  return body.results || [];
}

module.exports = {
  lockRoomSession,
  reopenRoomSession,
  completeRoomSession,
  pushPhaseToRoom,
  creditWinners,
};
