-- game_sessions stores the durable lifecycle of every session managed by
-- the game-service scheduler.  Redis still holds the hot real-time state
-- (countdown tick, ball sequence, lobby snapshots); this table is the
-- source of truth for history, recovery, and admin reporting.

CREATE TABLE IF NOT EXISTS game_sessions (
    session_id        INT          PRIMARY KEY,  -- same id as room_sessions.id
    room_id           INT          NOT NULL,
    stake_amount      DECIMAL(10,2) NOT NULL,
    commission_percent DECIMAL(5,2) NOT NULL,
    status            VARCHAR(20)  NOT NULL DEFAULT 'WAITING'
                        CHECK (status IN ('WAITING','SELECTING','PLAYING','FINISHED','CANCELLED')),
    entry_ends_at     TIMESTAMPTZ,
    selection_ends_at TIMESTAMPTZ,
    locked_at         TIMESTAMPTZ,
    finished_at       TIMESTAMPTZ,
    cancelled_at      TIMESTAMPTZ,
    created_at        TIMESTAMPTZ  NOT NULL DEFAULT CURRENT_TIMESTAMP
);

-- Persist the shuffled ball sequence once the game starts so the scheduler
-- can rebuild Redis state after a restart without re-shuffling.
ALTER TABLE matches
ADD COLUMN IF NOT EXISTS ball_sequence INT[] DEFAULT '{}';

-- Record the winner once bingo is claimed / game ends.
ALTER TABLE matches
ADD COLUMN IF NOT EXISTS winner_telegram_id VARCHAR(64);

ALTER TABLE matches
ADD COLUMN IF NOT EXISTS winning_cartela INT
  CHECK (winning_cartela IS NULL OR winning_cartela BETWEEN 1 AND 100);

CREATE INDEX IF NOT EXISTS idx_game_sessions_status
ON game_sessions (status)
WHERE status IN ('WAITING', 'SELECTING', 'PLAYING');
