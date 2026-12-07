-- Farmed-Only Catalog & Complete 3-Resolution (480p + 720p + 1080p) visibility flags.
ALTER TABLE animes ADD COLUMN has_complete_farmed INTEGER NOT NULL DEFAULT 0;
ALTER TABLE animes ADD COLUMN farmed_complete_eps INTEGER NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS idx_animes_farmed_pop
  ON animes(has_complete_farmed, popularity DESC, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_animes_farmed_status_pop
  ON animes(has_complete_farmed, status, popularity DESC, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_episode_hosters_complete_lookup
  ON episode_hosters(anime_id, is_live, quality, episode_number);

-- Backfill awal berdasarkan episode_hosters yang sudah memiliki 480p, 720p, dan 1080p aktif.
UPDATE animes
SET farmed_complete_eps = COALESCE((
      SELECT COUNT(*) FROM (
        SELECT eh.episode_number
        FROM episode_hosters eh
        WHERE eh.anime_id = animes.id
          AND eh.is_live = 1
          AND eh.quality IN ('480p', '720p', '1080p')
        GROUP BY eh.episode_number
        HAVING COUNT(DISTINCT eh.quality) = 3
      )
    ), 0),
    has_complete_farmed = CASE WHEN EXISTS (
      SELECT 1
      FROM episode_hosters eh
      WHERE eh.anime_id = animes.id
        AND eh.is_live = 1
        AND eh.quality IN ('480p', '720p', '1080p')
      GROUP BY eh.episode_number
      HAVING COUNT(DISTINCT eh.quality) = 3
    ) THEN 1 ELSE 0 END;
