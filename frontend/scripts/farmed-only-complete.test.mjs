import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const catalogSrc = fs.readFileSync(path.join(root, 'milkglass-backend/src/routes/catalog.routes.ts'), 'utf8');
const ingestSrc = fs.readFileSync(path.join(root, 'milkglass-backend/src/routes/ingest.routes.ts'), 'utf8');
const playSrc = fs.readFileSync(path.join(root, 'milkglass-backend/src/routes/play.routes.ts'), 'utf8');
const migrationSrc = fs.readFileSync(
  path.join(root, 'milkglass-backend/migrations/0018_farmed_only_complete_res.sql'),
  'utf8'
);

test('Farmed-Only: catalog.routes.ts hanya menampilkan anime dan episode dengan 3 resolusi lengkap', () => {
  assert.match(catalogSrc, /CATALOG_SOURCE_FILTER\s*=.*has_complete_farmed\s*=\s*1/);
  assert.match(catalogSrc, /CATALOG_SOURCE_FILTER_A\s*=.*a\.has_complete_farmed\s*=\s*1/);
  assert.match(catalogSrc, /quality IN \('480p', '720p', '1080p'\)/);
  assert.match(catalogSrc, /HAVING COUNT\(DISTINCT quality\) = 3/);
});

test('Farmed-Only: ingest.routes.ts memvalidasi Media URL murni & mempertahankan jelajah penuh untuk farmer', () => {
  assert.match(ingestSrc, /import\s*\{\s*isAcceptableDirect\s*\}\s*from\s*'\.\.\/utils\/directMedia'/);
  assert.match(ingestSrc, /isAcceptableDirect\(\{\s*hoster:\s*h\.hoster,\s*direct_url:\s*h\.url\s*\}\)/);
  assert.match(ingestSrc, /farmed_complete_eps\s*=/);
  assert.match(ingestSrc, /has_complete_farmed\s*=/);
  // Farmer catalog-list tidak boleh terfilter oleh has_complete_farmed
  const catalogListBlock = ingestSrc.slice(
    ingestSrc.indexOf("ingestRoutes.get('/catalog-list'"),
    ingestSrc.indexOf('const syncHostersSchema')
  );
  assert.equal(/has_complete_farmed\s*=\s*1/.test(catalogListBlock), false);
});

test('Farmed-Only: play.routes.ts hanya memakai direct_candidates D1 tanpa fallback scraping live', () => {
  const getResolveBlock = playSrc.slice(
    playSrc.indexOf("playRoutes.get(\n  '/resolve'"),
    playSrc.indexOf('const reportDeadSchema')
  );
  assert.match(getResolveBlock, /source:\s*'farmed_only_miss'/);
  assert.equal(/fetch\(\`\$\{handlerBase\}\/resolve/.test(getResolveBlock), false);
  assert.equal(/resolveSiblingEpisodeOnEdge/.test(getResolveBlock), false);
});

test('Migrasi 0018 menambahkan kolom dan indeks has_complete_farmed serta farmed_complete_eps', () => {
  assert.match(migrationSrc, /ADD COLUMN has_complete_farmed INTEGER NOT NULL DEFAULT 0/);
  assert.match(migrationSrc, /ADD COLUMN farmed_complete_eps INTEGER NOT NULL DEFAULT 0/);
  assert.match(migrationSrc, /idx_animes_farmed_pop/);
  assert.match(migrationSrc, /HAVING COUNT\(DISTINCT eh\.quality\) = 3/);
});
