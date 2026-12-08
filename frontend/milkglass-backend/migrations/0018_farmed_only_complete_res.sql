-- Farmed-Only Catalog & Complete 3-Resolution (480p + 720p + 1080p) indexes.
-- Columns has_complete_farmed and farmed_complete_eps were already added during initial 0018 execution.
CREATE INDEX IF NOT EXISTS idx_animes_farmed_pop
  ON animes(has_complete_farmed, popularity DESC, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_animes_farmed_status_pop
  ON animes(has_complete_farmed, status, popularity DESC, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_episode_hosters_complete_lookup
  ON episode_hosters(anime_id, is_live, quality, episode_number);
