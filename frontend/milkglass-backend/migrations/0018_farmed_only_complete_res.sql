-- Farmed-Only Catalog & Complete 3-Resolution (480p + 720p + 1080p) visibility flags.
ALTER TABLE animes ADD COLUMN has_complete_farmed INTEGER NOT NULL DEFAULT 0;
ALTER TABLE animes ADD COLUMN farmed_complete_eps INTEGER NOT NULL DEFAULT 0;

CREATE INDEX IF NOT EXISTS idx_animes_farmed_pop
  ON animes(has_complete_farmed, popularity DESC, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_animes_farmed_status_pop
  ON animes(has_complete_farmed, status, popularity DESC, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_episode_hosters_complete_lookup
  ON episode_hosters(anime_id, is_live, quality, episode_number);

-- Backfill awal hanya untuk anime yang sudah memiliki 480p, 720p, dan 1080p aktif pada episode yang sama.
UPDATE animes
SET has_complete_farmed = 1,
    farmed_complete_eps = (
      SELECT COUNT(DISTINCT eh1.episode_number)
      FROM episode_hosters eh1
      WHERE eh1.anime_id = animes.id
        AND eh1.is_live = 1
        AND eh1.quality = '480p'
        AND EXISTS (
          SELECT 1 FROM episode_hosters eh2
          WHERE eh2.anime_id = animes.id
            AND eh2.episode_number = eh1.episode_number
            AND eh2.is_live = 1
            AND eh2.quality = '720p'
        )
        AND EXISTS (
          SELECT 1 FROM episode_hosters eh3
          WHERE eh3.anime_id = animes.id
            AND eh3.episode_number = eh1.episode_number
            AND eh3.is_live = 1
            AND eh3.quality = '1080p'
        )
    )
WHERE EXISTS (
  SELECT 1
  FROM episode_hosters eh1
  WHERE eh1.anime_id = animes.id
    AND eh1.is_live = 1
    AND eh1.quality = '480p'
    AND EXISTS (
      SELECT 1 FROM episode_hosters eh2
      WHERE eh2.anime_id = animes.id
        AND eh2.episode_number = eh1.episode_number
        AND eh2.is_live = 1
        AND eh2.quality = '720p'
    )
    AND EXISTS (
      SELECT 1 FROM episode_hosters eh3
      WHERE eh3.anime_id = animes.id
        AND eh3.episode_number = eh1.episode_number
        AND eh3.is_live = 1
        AND eh3.quality = '1080p'
    )
);
