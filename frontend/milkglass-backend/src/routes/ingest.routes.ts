import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { z } from 'zod';
import { fetchAniSkipTimes } from '../services/aniskip.service';
import {
  backfillIncompleteAnime,
  enrichSingleAnimeFromAniListAsync,
  importAniListMedia,
  ensureAnimeExistsFastInD1,
  invalidateSourceBaseUrlsCache,
} from '../services/anilist.service';
import {
  purgeEdgeCacheForIngest,
  purgeHomeCache,
  purgeSourcesCache,
} from '../middleware/edgeCache';
import { AppBindings } from '../index';
import { isAcceptableDirect } from '../utils/directMedia';
import { SOURCE_ID_SCHEMA } from '../utils/sources';
import {
  MAX_ALLOWED_EPISODES,
  ensureCuratedCatalogPatchApplied,
  isExcludedAnimeRecord,
} from '../services/curatedPatch.service';

export const ingestRoutes = new Hono<{ Bindings: AppBindings }>();

const ALLOWED_CATALOG_PROVIDERS = new Set(['ylnime', 'otakudesu']);

const FORBIDDEN_DEFAULT_SECRETS = new Set([
  'dev-secret-key-min-16-chars',
  'changeme',
  'your_admin_secret_here',
]);

ingestRoutes.use('*', async (c, next) => {
  const providedSecret = c.req.header('X-Admin-Secret') || '';
  const expectedSecret = c.env.ADMIN_SECRET || '';

  if (
    !expectedSecret ||
    expectedSecret.length < 16 ||
    FORBIDDEN_DEFAULT_SECRETS.has(expectedSecret.trim())
  ) {
    return c.json({ status: 'error', message: 'Forbidden' }, 403);
  }

  const enc = new TextEncoder();
  const [hashA, hashB] = await Promise.all([
    crypto.subtle.digest('SHA-256', enc.encode(providedSecret)),
    crypto.subtle.digest('SHA-256', enc.encode(expectedSecret)),
  ]);

  const a = new Uint8Array(hashA);
  const b = new Uint8Array(hashB);
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i] ^ b[i];
  }
  if (diff !== 0 || providedSecret.length === 0) {
    return c.json({ status: 'error', message: 'Forbidden' }, 403);
  }

  await next();
});

export function isSafeHttpsUrlForType(
  rawUrl: string,
  type: 'pdrain' | 'kfiles' | 'direct'
): boolean {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== 'https:') return false;
    const host = u.hostname.toLowerCase();

    if (
      host === 'localhost' ||
      host.endsWith('.local') ||
      host.includes(':') ||
      /^(127\.|10\.|192\.168\.|169\.254\.|0\.|172\.(1[6-9]|2[0-9]|3[0-1])\.)/.test(host)
    ) {
      return false;
    }

    if (type === 'pdrain') {
      return host === 'pixeldrain.com' || host.endsWith('.pixeldrain.com');
    }
    if (type === 'kfiles') {
      return host === 'krakenfiles.com' || host.endsWith('.krakenfiles.com');
    }
    return true;
  } catch {
    return false;
  }
}

const streamSourceInputSchema = z
  .object({
    type: z.enum(['pdrain', 'kfiles', 'direct']),
    quality: z.number().int().min(1).max(4),
    url_payload: z.string().url().max(2048),
    release_group: z.string().trim().min(1).max(64).default('default'),
    sub_kind: z.string().trim().min(1).max(32).default('hardsub-id'),
    duration_sec: z.number().int().nonnegative().max(86400).default(1440),
    file_size_bytes: z.number().int().nonnegative().default(0),
  })
  .refine((s) => isSafeHttpsUrlForType(s.url_payload, s.type), {
    message: 'url_payload wajib https:// publik yang sesuai dengan domain hoster.',
  });

const ingestEpisodeBodySchema = z
  .object({
    anime_id: z.number().int().positive(),
    anime_title: z.string().optional(),
    mal_id: z.number().int().positive().optional(),
    episode_number: z.number().int().nonnegative(),
    name: z.string().min(1).max(255),
    op_start: z.number().int().nonnegative().nullable().optional(),
    op_end: z.number().int().nonnegative().nullable().optional(),
    ed_start: z.number().int().nonnegative().nullable().optional(),
    ed_end: z.number().int().nonnegative().nullable().optional(),
    sources: z.array(streamSourceInputSchema).min(1).max(30),
  })
  .refine(
    (d) =>
      (d.op_start == null && d.op_end == null) ||
      (d.op_start != null && d.op_end != null && d.op_end > d.op_start),
    { message: 'op_end harus lebih besar dari op_start.' }
  )
  .refine(
    (d) =>
      (d.ed_start == null && d.ed_end == null) ||
      (d.ed_start != null && d.ed_end != null && d.ed_end > d.ed_start),
    { message: 'ed_end harus lebih besar dari ed_start.' }
  );

ingestRoutes.post('/ingest', zValidator('json', ingestEpisodeBodySchema), async (c) => {
  const payload = c.req.valid('json');
  const db = c.env.DB;
  const nowSec = Math.floor(Date.now() / 1000);

  if (
    isExcludedAnimeRecord({
      id: payload.anime_id,
      title: payload.anime_title,
      episodes_total: payload.episode_number,
    })
  ) {
    return c.json({ status: 'error', message: 'Anime termasuk daftar dikecualikan (>500 episode atau franchise diblokir).' }, 403);
  }

  const ensured = await ensureAnimeExistsFastInD1(
    db,
    payload.anime_id,
    payload.mal_id,
    payload.anime_title || `Anime #${payload.anime_id}`
  );
  if (!ensured.exists) {
    return c.json(
      { status: 'error', message: 'Wadah anime tidak ditemukan di katalog YLnime/Otakudesu.' },
      404
    );
  }

  const epRow = await db
    .prepare(
      `INSERT INTO episodes (
         anime_id, episode_number, name, op_start, op_end, ed_start, ed_end, created_at, updated_at
       ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?8)
       ON CONFLICT(anime_id, episode_number) DO UPDATE SET
         name = excluded.name,
         op_start = COALESCE(excluded.op_start, episodes.op_start),
         op_end = COALESCE(excluded.op_end, episodes.op_end),
         ed_start = COALESCE(excluded.ed_start, episodes.ed_start),
         ed_end = COALESCE(excluded.ed_end, episodes.ed_end),
         updated_at = excluded.updated_at
       RETURNING id, op_start, op_end, ed_start, ed_end`
    )
    .bind(
      payload.anime_id,
      payload.episode_number,
      payload.name,
      payload.op_start ?? null,
      payload.op_end ?? null,
      payload.ed_start ?? null,
      payload.ed_end ?? null,
      nowSec
    )
    .first<{
      id: number;
      op_start: number | null;
      op_end: number | null;
      ed_start: number | null;
      ed_end: number | null;
    }>();

  if (!epRow) {
    return c.json({ status: 'error', message: 'Gagal menyimpan episode.' }, 500);
  }

  const dedupedSourcesMap = new Map<string, z.infer<typeof streamSourceInputSchema>>();
  for (const src of payload.sources) {
    const key = `${src.type}:${src.quality}:${src.release_group}`;
    dedupedSourcesMap.set(key, src);
  }
  const uniqueSources = Array.from(dedupedSourcesMap.values());

  const statements: D1PreparedStatement[] = [
    db.prepare(`UPDATE stream_sources SET is_active = 0 WHERE episode_id = ?1`).bind(epRow.id),
  ];

  for (const src of uniqueSources) {
    statements.push(
      db
        .prepare(
          `INSERT INTO stream_sources (
             episode_id, type, quality, url_payload, release_group,
             sub_kind, duration_sec, file_size_bytes, is_active
           ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 1)
           ON CONFLICT(episode_id, type, quality, release_group) DO UPDATE SET
             fail_count = CASE WHEN stream_sources.url_payload != excluded.url_payload THEN 0 ELSE stream_sources.fail_count END,
             cooldown_until = CASE WHEN stream_sources.url_payload != excluded.url_payload THEN 0 ELSE stream_sources.cooldown_until END,
             url_payload = excluded.url_payload,
             sub_kind = excluded.sub_kind,
             duration_sec = excluded.duration_sec,
             file_size_bytes = excluded.file_size_bytes,
             is_active = 1`
        )
        .bind(
          epRow.id,
          src.type,
          src.quality,
          src.url_payload,
          src.release_group,
          src.sub_kind,
          src.duration_sec,
          src.file_size_bytes
        )
    );
  }

  await db.batch(statements);

  c.executionCtx.waitUntil(
    (async () => {
      if (ensured.needsEnrichment) {
        await enrichSingleAnimeFromAniListAsync(db, payload.anime_id);
      }

      if (epRow.op_start === null && epRow.ed_start === null) {
        const malId = payload.mal_id ?? ensured.malId;
        if (malId) {
          const durationHint = uniqueSources[0]?.duration_sec ?? 0;
          const skip = await fetchAniSkipTimes(malId, payload.episode_number, durationHint);
          if (skip.opStart !== null || skip.edStart !== null) {
            await db
              .prepare(
                `UPDATE episodes
                 SET op_start = COALESCE(op_start, ?1),
                     op_end = COALESCE(op_end, ?2),
                     ed_start = COALESCE(ed_start, ?3),
                     ed_end = COALESCE(ed_end, ?4)
                 WHERE id = ?5`
              )
              .bind(skip.opStart, skip.opEnd, skip.edStart, skip.edEnd, epRow.id)
              .run();
          }
        }
      }

      await purgeEdgeCacheForIngest(c.req.url, payload.anime_id, epRow.id);
    })()
  );

  return c.json({
    status: 'ok',
    data: {
      episode_id: epRow.id,
      sources_count: uniqueSources.length,
      skip_times: {
        opStart: epRow.op_start,
        opEnd: epRow.op_end,
        edStart: epRow.ed_start,
        edEnd: epRow.ed_end,
      },
    },
  });
});

ingestRoutes.post('/sync-anilist', async (c) => {
  await ensureCuratedCatalogPatchApplied(c.env.DB);
  const enriched = await backfillIncompleteAnime(c.env.DB, 50);
  await purgeHomeCache(c.req.url);
  return c.json({ status: 'ok', enriched_count: enriched, mode: 'enrichment_only' });
});

ingestRoutes.post('/catalog-import', async (c) => {
  await ensureCuratedCatalogPatchApplied(c.env.DB);
  const body = (await c.req.json().catch(() => null)) as {
    media?: unknown;
    scope?: unknown;
  } | null;
  if (!body || !Array.isArray(body.media) || body.media.length === 0 || body.media.length > 100) {
    return c.json({ status: 'error', message: 'media harus array 1-100 item.' }, 400);
  }
  if (body.scope !== undefined && body.scope !== 'ongoing' && body.scope !== 'full') {
    return c.json({ status: 'error', message: "scope harus 'ongoing' atau 'full'." }, 400);
  }
  const enriched = await importAniListMedia(
    c.env.DB,
    body.media as Parameters<typeof importAniListMedia>[1],
    body.scope
  );
  await purgeHomeCache(c.req.url);
  return c.json({ status: 'ok', imported: enriched, mode: 'enrichment_only' });
});

const sourceDomainSchema = z.object({
  source: SOURCE_ID_SCHEMA.default('ylnime'),
  base_url: z.string().url().refine((u) => u.startsWith('https://'), {
    message: 'Harus HTTPS',
  }),
});

ingestRoutes.post('/source-domain', zValidator('json', sourceDomainSchema), async (c) => {
  const { source, base_url } = c.req.valid('json');
  const key = `${source}_base_url`;
  const cleanUrl = base_url.trim().replace(/\/+$/, '');
  const now = Math.floor(Date.now() / 1000);
  await c.env.DB.prepare(
    `INSERT INTO catalog_meta (key, value, updated_at)
     VALUES (?1, ?2, ?3)
     ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`
  )
    .bind(key, cleanUrl, now)
    .run();
  invalidateSourceBaseUrlsCache();
  await purgeSourcesCache(c.req.url);
  return c.json({ status: 'ok', source, key, base_url: cleanUrl });
});

async function executeBatchResilient(
  db: D1Database,
  stmts: D1PreparedStatement[],
  chunkSize = 20
): Promise<{ ok: number; failed: number; lastError: string }> {
  let ok = 0;
  let failed = 0;
  let lastError = '';
  for (let i = 0; i < stmts.length; i += chunkSize) {
    const chunk = stmts.slice(i, i + chunkSize);
    try {
      await db.batch(chunk);
      ok += chunk.length;
    } catch (batchErr: unknown) {
      lastError = batchErr instanceof Error ? batchErr.message : String(batchErr);
      for (const stmt of chunk) {
        try {
          await stmt.run();
          ok++;
        } catch (rowErr: unknown) {
          failed++;
          lastError = rowErr instanceof Error ? rowErr.message : String(rowErr);
        }
      }
    }
  }
  return { ok, failed, lastError };
}

function normalizeHosterTitleKey(title: string): string {
  return title.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim().replace(/\s+/g, ' ').slice(0, 120);
}

ingestRoutes.get('/catalog-list', async (c) => {
  await ensureCuratedCatalogPatchApplied(c.env.DB);
  const [animeRes, coverageRes, completeRes] = await Promise.all([
    c.env.DB.prepare(
      `SELECT id, title, title_alt, synonyms_json, status, popularity, episodes_total, score, poster_url, genres_json, has_live_source, source_urls_json
       FROM animes
       WHERE has_live_source = 1
         AND episodes_total <= ?1
         AND (source_urls_json LIKE '%"ylnime"%' OR source_urls_json LIKE '%"otakudesu"%')
       ORDER BY popularity DESC
       LIMIT 8000`
    )
      .bind(MAX_ALLOWED_EPISODES)
      .all<Record<string, unknown>>(),
    c.env.DB.prepare(
      `SELECT anime_id,
              COUNT(DISTINCT episode_number) AS indexed_eps,
              COUNT(DISTINCT CASE WHEN quality = '1080p' THEN episode_number END) AS eps_1080,
              COUNT(DISTINCT CASE WHEN quality = '720p' THEN episode_number END) AS eps_720,
              COUNT(DISTINCT CASE WHEN quality = '480p' THEN episode_number END) AS eps_480,
              MAX(last_verified_at) AS hoster_synced_at
       FROM episode_hosters
       WHERE is_live = 1
       GROUP BY anime_id`
    )
      .all<{ anime_id: number; indexed_eps: number; eps_1080: number; eps_720: number; eps_480: number; hoster_synced_at: number }>()
      .catch(() => ({ results: [] })),
    c.env.DB.prepare(
      `SELECT anime_id, COUNT(*) AS complete_res_eps
       FROM (
         SELECT anime_id, episode_number
         FROM episode_hosters
         WHERE is_live = 1 AND quality IN ('480p', '720p', '1080p')
         GROUP BY anime_id, episode_number
         HAVING COUNT(DISTINCT quality) = 3
       )
       GROUP BY anime_id`
    )
      .all<{ anime_id: number; complete_res_eps: number }>()
      .catch(() => ({ results: [] })),
  ]);
  const covMap = new Map<number, { indexed_eps: number; eps_1080: number; eps_720: number; eps_480: number; hoster_synced_at: number }>();
  for (const row of coverageRes.results ?? []) {
    covMap.set(Number(row.anime_id), row);
  }
  const completeMap = new Map<number, number>();
  for (const row of completeRes.results ?? []) {
    completeMap.set(Number(row.anime_id), Number(row.complete_res_eps ?? 0));
  }
  const filtered = (animeRes.results ?? [])
    .filter((r) => !isExcludedAnimeRecord(r))
    .map((r) => {
      const aid = Number(r.id);
      const cov = covMap.get(aid);
      const eps1080 = Number(cov?.eps_1080 ?? 0);
      const eps720 = Number(cov?.eps_720 ?? 0);
      const eps480 = Number(cov?.eps_480 ?? 0);
      return {
        ...r,
        indexed_eps: Number(cov?.indexed_eps ?? 0),
        eps_1080: eps1080,
        eps_720: eps720,
        eps_480: eps480,
        complete_res_eps: completeMap.get(aid) ?? 0,
        hoster_synced_at: Number(cov?.hoster_synced_at ?? 0),
      };
    });
  return c.json({ status: 'ok', count: filtered.length, data: filtered });
});

const syncHostersSchema = z.object({
  items: z
    .array(
      z.object({
        anime_id: z.number().int().positive(),
        title: z.string().trim().min(1).max(550),
        title_alt: z.string().trim().max(200).nullable().optional(),
        episodes_total: z.number().int().min(0).max(5000).optional(),
        is_completed: z.boolean().optional(),
        episodes: z
          .array(
            z.object({
              ep: z.number().int().min(0).max(2000),
              hosters: z
                .array(
                  z.object({
                    url: z.string().trim().url().max(2048),
                    quality: z.string().trim().min(2).max(16).default('720p'),
                    hoster: z.string().trim().min(1).max(60).default('Hoster'),
                    provider: z.string().trim().min(1).max(32).default('otakudesu'),
                    container: z.string().trim().min(2).max(12).default('mp4'),
                    referer: z.string().trim().max(1024).default(''),
                  })
                )
                .min(1)
                .max(20),
            })
          )
          .min(0)
          .max(200)
          .default([]),
      })
    )
    .max(50)
    .default([]),
  reconcile: z.boolean().optional().default(false),
});

ingestRoutes.post('/sync-hosters', zValidator('json', syncHostersSchema), async (c) => {
  const { items, reconcile } = c.req.valid('json');
  const now = Math.floor(Date.now() / 1000);
  let upserted = 0;
  let skippedExcluded = 0;
  let skippedInvalidUrl = 0;
  const touchedAnimeIds = new Set<number>();
  const animeMetaUpdates = new Map<number, { episodesTotal: number; isCompleted: boolean }>();

  const stmts: D1PreparedStatement[] = [];
  for (const item of items) {
    const epMaxFromPayload = item.episodes.reduce((m, e) => (e.ep > m ? e.ep : m), 0);
    const mergedEpTotal = Math.max(item.episodes_total ?? 0, epMaxFromPayload);
    if (
      isExcludedAnimeRecord({
        id: item.anime_id,
        title: item.title,
        title_alt: item.title_alt,
        episodes_total: mergedEpTotal,
      })
    ) {
      skippedExcluded++;
      stmts.push(
        c.env.DB.prepare(`UPDATE animes SET has_live_source = 0, updated_at = ?1 WHERE id = ?2`).bind(now, item.anime_id)
      );
      continue;
    }

    const tKey = normalizeHosterTitleKey(item.title);
    const tAltKey = item.title_alt ? normalizeHosterTitleKey(item.title_alt) : null;
    const isCompleted = item.is_completed === true;
    if (mergedEpTotal > 0 || isCompleted) {
      const prev = animeMetaUpdates.get(item.anime_id);
      animeMetaUpdates.set(item.anime_id, {
        episodesTotal: Math.max(prev?.episodesTotal ?? 0, mergedEpTotal),
        isCompleted: Boolean(prev?.isCompleted || isCompleted),
      });
      touchedAnimeIds.add(item.anime_id);
    }
    for (const epEntry of item.episodes) {
      for (const h of epEntry.hosters) {
        if (!isAcceptableDirect({ hoster: h.hoster, direct_url: h.url })) {
          skippedInvalidUrl++;
          continue;
        }
        stmts.push(
          c.env.DB.prepare(
            `INSERT INTO episode_hosters
               (anime_id, episode_number, title_key, title_alt_key, url, quality, hoster, provider, container, referer, is_live, last_verified_at, fail_count)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, 1, ?11, 0)
             ON CONFLICT(anime_id, episode_number, url) DO UPDATE SET
               title_key = excluded.title_key,
               title_alt_key = excluded.title_alt_key,
               quality = excluded.quality,
               hoster = excluded.hoster,
               provider = excluded.provider,
               container = excluded.container,
               referer = excluded.referer,
               is_live = 1,
               last_verified_at = excluded.last_verified_at,
               fail_count = 0`
          ).bind(
            item.anime_id,
            epEntry.ep,
            tKey,
            tAltKey,
            h.url,
            h.quality,
            h.hoster,
            h.provider,
            h.container,
            h.referer,
            now
          )
        );
        upserted++;
        touchedAnimeIds.add(item.anime_id);
      }
    }
  }

  const upsertStats = await executeBatchResilient(c.env.DB, stmts, 20);

  if (touchedAnimeIds.size > 0) {
    const flagStmts = Array.from(touchedAnimeIds).map((aid) => {
      const meta = animeMetaUpdates.get(aid);
      const epTotal = meta?.episodesTotal ?? 0;
      const completedFlag = meta?.isCompleted ? 1 : 0;
      return c.env.DB.prepare(
        `UPDATE animes
         SET has_live_source = CASE WHEN ?2 > ${MAX_ALLOWED_EPISODES} THEN 0 ELSE 1 END,
             episodes_total = CASE WHEN ?2 > episodes_total THEN ?2 ELSE episodes_total END,
             status = CASE WHEN ?3 = 1 THEN 2 ELSE status END,
             farmed_complete_eps = COALESCE((
               SELECT COUNT(*) FROM (
                 SELECT eh.episode_number
                 FROM episode_hosters eh
                 WHERE eh.anime_id = ?1
                   AND eh.is_live = 1
                   AND eh.quality IN ('480p', '720p', '1080p')
                 GROUP BY eh.episode_number
                 HAVING COUNT(DISTINCT eh.quality) = 3
               )
             ), 0),
             has_complete_farmed = CASE WHEN ?2 <= ${MAX_ALLOWED_EPISODES} AND EXISTS (
               SELECT 1
               FROM episode_hosters eh
               WHERE eh.anime_id = ?1
                 AND eh.is_live = 1
                 AND eh.quality IN ('480p', '720p', '1080p')
               GROUP BY eh.episode_number
               HAVING COUNT(DISTINCT eh.quality) = 3
             ) THEN 1 ELSE 0 END,
             updated_at = ?4
         WHERE id = ?1
           AND (source_urls_json LIKE '%"ylnime"%' OR source_urls_json LIKE '%"otakudesu"%')`
      ).bind(aid, epTotal, completedFlag, now);
    });
    await executeBatchResilient(c.env.DB, flagStmts, 25);
  }

  if (reconcile) {
    try {
      await c.env.DB.prepare(
        `UPDATE animes
         SET has_live_source = 0,
             has_complete_farmed = 0,
             farmed_complete_eps = 0
         WHERE (has_live_source != 0 OR has_complete_farmed != 0)
           AND (episodes_total > ${MAX_ALLOWED_EPISODES}
             OR source_urls_json IS NULL
             OR (source_urls_json NOT LIKE '%"ylnime"%' AND source_urls_json NOT LIKE '%"otakudesu"%'))`
      ).run();
      await ensureCuratedCatalogPatchApplied(c.env.DB);
      await purgeHomeCache(c.req.url);
    } catch (recErr: unknown) {
      console.error('[sync-hosters:reconcile]', recErr instanceof Error ? recErr.message : String(recErr));
    }
  }

  return c.json({
    status: 'ok',
    upserted_hosters: upserted,
    batch_ok: upsertStats.ok,
    batch_failed: upsertStats.failed,
    ...(upsertStats.lastError ? { warning: upsertStats.lastError.slice(0, 160) } : {}),
    touched_animes: touchedAnimeIds.size,
    skipped_excluded: skippedExcluded,
    skipped_invalid_url: skippedInvalidUrl,
    reconciled: reconcile,
  });
});

const syncSourceCatalogSchema = z.object({
  items: z
    .array(
      z.object({
        anime_id: z.number().int().positive().optional(),
        mal_id: z.number().int().positive().nullable().optional(),
        title: z.string().trim().min(1).max(200),
        title_alt: z.string().trim().max(200).optional(),
        type: z.enum(['TV', 'MOVIE', 'OVA', 'ONA', 'SPECIAL']).optional(),
        poster_url: z.string().trim().max(1024).optional(),
        score: z.number().min(0).max(10).optional(),
        episodes_total: z.number().int().min(0).max(5000).optional(),
        genres: z.array(z.string().trim().min(1).max(40)).max(20).optional(),
        synonyms: z.array(z.string().trim().min(2).max(120)).max(12).optional(),
        status: z.number().int().min(1).max(5).optional(),
        schedule_day: z.number().int().min(0).max(7).optional(),
        source_urls: z.record(z.string(), z.string().url().max(1024)),
      })
    )
    .max(200)
    .default([]),
  scope: z.enum(['ongoing', 'full']).optional(),
  prune: z.boolean().optional().default(false),
});

function sourceCatalogStableId(title: string): number {
  const clean = normalizeHosterTitleKey(title);
  let hash = 2166136261;
  for (let i = 0; i < clean.length; i++) {
    hash ^= clean.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return 900_000_000 + ((hash >>> 0) % 999_999_999);
}

const UPSERT_META_SQL = `
  INSERT INTO catalog_meta (key, value, updated_at) VALUES (?1, ?2, ?3)
  ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
`;

ingestRoutes.post('/sync-source-catalog', zValidator('json', syncSourceCatalogSchema), async (c) => {
  const { items, scope, prune } = c.req.valid('json');
  const now = Math.floor(Date.now() / 1000);
  const stmts: D1PreparedStatement[] = [];
  let updated = 0;
  let inserted = 0;
  let skipped = 0;

  // Prefetch existing source_urls_json in chunks so merging is pure JS (immune to SQLite json_patch quirks)
  const existingUrlsMap = new Map<number, Record<string, string>>();
  const candidateIds = Array.from(
    new Set(items.map((it) => it.anime_id ?? sourceCatalogStableId(it.title)).filter((id) => Number.isInteger(id) && id > 0))
  );
  for (let i = 0; i < candidateIds.length; i += 60) {
    const sliceIds = candidateIds.slice(i, i + 60);
    if (sliceIds.length === 0) continue;
    try {
      const { results } = await c.env.DB.prepare(
        `SELECT id, source_urls_json FROM animes WHERE id IN (${sliceIds.join(',')})`
      ).all<{ id: number; source_urls_json: string | null }>();
      for (const r of results ?? []) {
        if (typeof r.source_urls_json === 'string' && r.source_urls_json.trim().startsWith('{')) {
          try {
            const parsed = JSON.parse(r.source_urls_json) as Record<string, unknown>;
            const clean: Record<string, string> = {};
            for (const [k, v] of Object.entries(parsed)) {
              const key = k.trim().toLowerCase();
              if (ALLOWED_CATALOG_PROVIDERS.has(key) && typeof v === 'string' && v.startsWith('https://')) {
                clean[key] = v.trim();
              }
            }
            if (Object.keys(clean).length > 0) existingUrlsMap.set(r.id, clean);
          } catch {}
        }
      }
    } catch {}
  }

  for (const item of items) {
    const targetId = item.anime_id ?? sourceCatalogStableId(item.title);
    const episodesTotal =
      typeof item.episodes_total === 'number' && Number.isInteger(item.episodes_total) && item.episodes_total > 0
        ? item.episodes_total
        : 0;

    if (
      isExcludedAnimeRecord({
        id: targetId,
        title: item.title,
        title_alt: item.title_alt,
        episodes_total: episodesTotal,
        source_urls: item.source_urls,
      })
    ) {
      skipped++;
      continue;
    }

    // Kontrak katalog eksklusif: HANYA YLnime dan Otakudesu yang boleh masuk katalog.
    const cleanUrls: Record<string, string> = {};
    for (const [k, v] of Object.entries(item.source_urls)) {
      const key = k.trim().toLowerCase();
      if (!ALLOWED_CATALOG_PROVIDERS.has(key)) continue;
      if (typeof v === 'string' && v.startsWith('https://')) {
        cleanUrls[key] = v.trim();
      }
    }
    if (Object.keys(cleanUrls).length === 0) {
      skipped++;
      continue;
    }

    const mergedUrls = { ...(existingUrlsMap.get(targetId) ?? {}), ...cleanUrls };
    const urlsJson = JSON.stringify(mergedUrls);
    const titleAlt = item.title_alt?.trim() || item.title;
    const posterUrl = item.poster_url?.trim() || '';
    const score = typeof item.score === 'number' && Number.isFinite(item.score) ? item.score : 0;
    const genresJson = JSON.stringify(item.genres ?? []);
    const synonymsJson = JSON.stringify(item.synonyms ?? []);
    const mediaType = item.type ?? (/\b(?:movie|gekijouban|film)\b/i.test(item.title) ? 'MOVIE' : /\b(?:ova|oad)\b/i.test(item.title) ? 'OVA' : /\bspecials?\b/i.test(item.title) ? 'SPECIAL' : 'TV');
    const statusVal = item.status ?? 1;
    const scheduleDay = item.schedule_day ?? 0;
    const compact = item.title.toLowerCase().replace(/[^a-z0-9]+/g, '').slice(0, 120);

    stmts.push(
      c.env.DB.prepare(
        `INSERT INTO animes (
           id, mal_id, title, title_alt, synopsis, score, type, status, schedule_day,
           duration, studio, release_season, poster_url, genres_json, popularity,
           updated_at, episodes_total, next_airing_at, next_airing_ep,
           has_live_source, norm_compact, source_urls_json, synonyms_json
         ) VALUES (?1, ?2, ?3, ?4, '', ?5, ?15, ?6, ?13, '24 min', '-', '-', ?7, ?8, 100, ?9, ?10, 0, 0, 1, ?11, ?12, ?14)
         ON CONFLICT(id) DO UPDATE SET
           mal_id = COALESCE(excluded.mal_id, animes.mal_id),
           title = COALESCE(NULLIF(excluded.title, ''), animes.title),
           title_alt = COALESCE(NULLIF(excluded.title_alt, ''), animes.title_alt),
           type = CASE WHEN excluded.type != 'TV' THEN excluded.type ELSE animes.type END,
           status = excluded.status,
           schedule_day = CASE WHEN excluded.schedule_day > 0 THEN excluded.schedule_day ELSE animes.schedule_day END,
           score = CASE WHEN excluded.score > 0 THEN excluded.score ELSE animes.score END,
           poster_url = COALESCE(NULLIF(excluded.poster_url, ''), animes.poster_url),
           genres_json = CASE WHEN excluded.genres_json != '[]' THEN excluded.genres_json ELSE animes.genres_json END,
           synonyms_json = CASE WHEN excluded.synonyms_json != '[]' THEN excluded.synonyms_json ELSE animes.synonyms_json END,
           episodes_total = CASE WHEN excluded.episodes_total > animes.episodes_total THEN excluded.episodes_total ELSE animes.episodes_total END,
           source_urls_json = excluded.source_urls_json,
           has_live_source = CASE WHEN excluded.episodes_total > ${MAX_ALLOWED_EPISODES} OR animes.episodes_total > ${MAX_ALLOWED_EPISODES} THEN 0 ELSE 1 END,
           updated_at = excluded.updated_at`
      ).bind(
        targetId,
        item.mal_id ?? null,
        item.title,
        titleAlt,
        score,
        statusVal,
        posterUrl,
        genresJson,
        now,
        episodesTotal,
        compact,
        urlsJson,
        scheduleDay,
        synonymsJson,
        mediaType
      )
    );
    if (item.anime_id) updated++;
    else inserted++;
  }

  const writeStats = await executeBatchResilient(c.env.DB, stmts, 20);

  if (prune) {
    await c.env.DB.prepare(
      `UPDATE animes
       SET has_live_source = 0
       WHERE source_urls_json IS NULL
          OR episodes_total > ${MAX_ALLOWED_EPISODES}
          OR (source_urls_json NOT LIKE '%"ylnime"%' AND source_urls_json NOT LIKE '%"otakudesu"%')`
    ).run();
    await ensureCuratedCatalogPatchApplied(c.env.DB);
  }

  const totalProcessed = updated + inserted;
  if (totalProcessed > 0 || prune) {
    const metaStmts: D1PreparedStatement[] = [
      c.env.DB.prepare(UPSERT_META_SQL).bind('last_import_at', String(now), now),
      c.env.DB.prepare(UPSERT_META_SQL).bind('last_import_count', String(totalProcessed), now),
    ];
    if (scope === 'full') {
      metaStmts.push(c.env.DB.prepare(UPSERT_META_SQL).bind('last_full_import_at', String(now), now));
    }
    await c.env.DB.batch(metaStmts);
  }

  await purgeHomeCache(c.req.url);
  return c.json({
    status: 'ok',
    updated,
    inserted,
    skipped,
    batch_ok: writeStats.ok,
    batch_failed: writeStats.failed,
    ...(writeStats.lastError ? { warning: writeStats.lastError.slice(0, 160) } : {}),
    pruned: prune,
  });
});
