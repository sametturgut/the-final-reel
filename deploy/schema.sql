-- Cloudflare D1 (SQLite) Production Schema for THE FINAL REEL
-- Paste and run this once inside Cloudflare Dashboard -> D1 -> Console!

CREATE TABLE IF NOT EXISTS seasons (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  current_round INTEGER NOT NULL DEFAULT 1,
  round_date TEXT NOT NULL DEFAULT (date('now')),
  started_at TEXT NOT NULL DEFAULT (datetime('now')),
  champion_film_id TEXT
);

CREATE TABLE IF NOT EXISTS ballots (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  season_id INTEGER NOT NULL,
  round_num INTEGER NOT NULL,
  voter_hash TEXT NOT NULL,
  ip_hash TEXT,
  stance TEXT NOT NULL CHECK(stance IN ('save', 'cut')),
  film_id TEXT NOT NULL,
  note TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(season_id, round_num, voter_hash, stance)
);

CREATE TABLE IF NOT EXISTS cutting_room (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  season_id INTEGER NOT NULL,
  round_num INTEGER NOT NULL,
  cut_film_id TEXT NOT NULL,
  most_saved_film_id TEXT,
  most_saved_shields INTEGER NOT NULL DEFAULT 0,
  total_ballots INTEGER NOT NULL DEFAULT 0,
  top5_json TEXT NOT NULL,
  revealed_at TEXT NOT NULL DEFAULT (datetime('now')),
  UNIQUE(season_id, round_num)
);

CREATE TABLE IF NOT EXISTS note_applause (
  ballot_id INTEGER NOT NULL,
  voter_hash TEXT NOT NULL,
  ip_hash TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (ballot_id, voter_hash)
);

CREATE INDEX IF NOT EXISTS idx_ballots_round ON ballots (season_id, round_num, stance, film_id);
CREATE INDEX IF NOT EXISTS idx_ballots_ip ON ballots (season_id, round_num, ip_hash, stance);
CREATE INDEX IF NOT EXISTS idx_cutting_season ON cutting_room (season_id, round_num);
CREATE INDEX IF NOT EXISTS idx_applause_ballot ON note_applause (ballot_id);
CREATE INDEX IF NOT EXISTS idx_applause_ip ON note_applause (ballot_id, ip_hash);

INSERT INTO seasons (current_round, round_date)
SELECT 1, date('now')
WHERE NOT EXISTS (SELECT 1 FROM seasons);
