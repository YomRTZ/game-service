-- Store the full winner list as a JSONB array on the match row so it can be
-- served back to any client that loads a finished session from the DB.
-- Each element: { telegramId, firstName, cartelaNumber, prize }
ALTER TABLE matches
ADD COLUMN IF NOT EXISTS winners JSONB;

-- Store the player's display name on their ticket so it can be recovered
-- after a restart without hitting the player-service.
ALTER TABLE match_tickets
ADD COLUMN IF NOT EXISTS first_name VARCHAR(128) DEFAULT '';
