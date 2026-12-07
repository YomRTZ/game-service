CREATE TABLE IF NOT EXISTS matches (
    id SERIAL PRIMARY KEY,
    session_id INT UNIQUE NOT NULL,
    room_id INT NOT NULL,
    prize_pool DECIMAL(12, 2) NOT NULL CHECK (prize_pool >= 0),
    called_numbers INT[] DEFAULT '{}',
    winner_telegram_id VARCHAR(64),
    winning_cartela INT CHECK (winning_cartela BETWEEN 1 AND 100),
    status VARCHAR(20) DEFAULT 'PLAYING' CHECK (status IN ('PLAYING', 'FINISHED')),
    started_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    finished_at TIMESTAMP
);

CREATE TABLE IF NOT EXISTS match_tickets (
    id SERIAL PRIMARY KEY,
    match_id INT NOT NULL REFERENCES matches(id) ON DELETE CASCADE,
    telegram_id VARCHAR(64) NOT NULL,
    cartela_number INT NOT NULL CHECK (cartela_number BETWEEN 1 AND 100),
    UNIQUE (match_id, cartela_number)
);

CREATE INDEX IF NOT EXISTS idx_match_tickets_telegram_id
ON match_tickets (telegram_id);
