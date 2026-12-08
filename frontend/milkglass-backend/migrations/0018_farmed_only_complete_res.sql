-- Indeks komposit untuk mempercepat lookup episode dengan 3 resolusi lengkap (480p + 720p + 1080p).
CREATE INDEX IF NOT EXISTS idx_episode_hosters_complete_lookup
  ON episode_hosters(anime_id, is_live, quality, episode_number);
