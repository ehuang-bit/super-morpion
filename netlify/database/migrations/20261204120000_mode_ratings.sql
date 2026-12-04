-- Elo par cadence (Classique / Rapide / Blitz) en plus de l'Elo global.
-- Sur Vercel / Neon, le serveur crée aussi ces colonnes au premier appel (ensureRatingSchema).
ALTER TABLE elo_profiles ADD COLUMN IF NOT EXISTS mode_ratings JSONB NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE match_history
  ADD COLUMN IF NOT EXISTS mode_elo_before INTEGER,
  ADD COLUMN IF NOT EXISTS mode_elo_after INTEGER,
  ADD COLUMN IF NOT EXISTS mode_elo_delta INTEGER;
