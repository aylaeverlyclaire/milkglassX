import test from 'node:test';
import assert from 'node:assert/strict';

const EMBED_OR_MIRROR_HOST_RE =
  /(?:^|\.)(?:desustream|odstream|ondesu|ondesuh|otakuwatch|icefile\.web\.id|filemoon|vidhide|streamruby|rubyvidhub|streamwish|mp4upload|otakudesu|ylnime|samehadaku|kuronime|kusonime|blogger\.com|youtube\.com|youtu\.be)/i;
const EMBED_OR_MIRROR_PATH_RE =
  /(?:\/embed\/|\/view\/|\/safelink\/|\/dstream\/|\/watch\/|\/series\/|\/anime\/|\/episode\/|\/video\.g(?:$|\?)|\.(?:php|html|htm)(?:$|\?))/i;

function isAcceptableDirect(c) {
  const hoster = String(c.hoster || '').trim();
  if (/^(?:embed|ylnimeplayer|odstream|odcdn|ondesu|icefile|filemoon|vidhide|streamruby|mp4upload)\b/i.test(hoster)) {
    return false;
  }
  let u;
  try {
    u = new URL(c.direct_url);
  } catch {
    return false;
  }
  if (u.protocol !== 'https:') return false;
  const host = u.hostname.toLowerCase();
  const pathname = u.pathname.toLowerCase();
  if (pathname === '/' || pathname === '') return false;
  if (EMBED_OR_MIRROR_HOST_RE.test(host)) return false;
  if (EMBED_OR_MIRROR_PATH_RE.test(pathname)) return false;
  if (u.searchParams.has('series') || u.searchParams.has('episode')) return false;
  if (/(?:^|\.)(?:pixeldrain\.(?:com|net|lu)|pdrain\.com)$/i.test(host)) {
    return /^\/api\/file\/[A-Za-z0-9_-]+/i.test(u.pathname);
  }
  if (/(?:^|\.)googlevideo\.com$/i.test(host)) {
    return /^\/videoplayback/i.test(pathname);
  }
  return (
    /\.(?:mp4|mkv|m3u8|webm)$/i.test(pathname) ||
    /(?:^|\.)googleusercontent\.com$/i.test(host)
  );
}

test('isAcceptableDirect rejects embed, mirror, and landing URLs uniformly across ALL sources (Otakudesu, YLnime, Samehadaku, etc.)', () => {
  const rejected = [
    { hoster: 'Embed:desustream.info', direct_url: 'https://desustream.info/dstream/odstream/v2/index.php?id=abc' },
    { hoster: 'Pixeldrain', direct_url: 'https://pixeldrain.com/u/zoxSe2yx' },
    { hoster: 'Filedon', direct_url: 'https://filedon.co/view/mi90XWN9Zq' },
    { hoster: 'Filedon', direct_url: 'https://filedon.co/embed/mi90XWN9Zq' },
    { hoster: 'GoFile', direct_url: 'https://gofile.io/d/MYZtgPQN' },
    { hoster: 'Blogger', direct_url: 'https://www.blogger.com/video.g?token=xyz' },
    { hoster: 'YLnimePlayer', direct_url: 'https://ylnime.com/index.php?series=frieren&episode=1' },
    { hoster: 'YLnime', direct_url: 'https://ylnime.com/?series=frieren&episode=al-1-1' },
    { hoster: 'Samehadaku', direct_url: 'https://samehadaku.li/anime/frieren/' },
    { hoster: 'Animeverse', direct_url: 'https://s3.animeverse.id/' },
    { hoster: 'AnimeKita', direct_url: 'https://sjkt.animekita.org/watch/ep1' },
    { hoster: 'Odstream', direct_url: 'https://odstream.xyz/embed/abc123.html' },
  ];
  for (const item of rejected) {
    assert.equal(isAcceptableDirect(item), false, `Should reject ${item.direct_url}`);
  }
});

test('isAcceptableDirect allows pure Media URLs uniformly across all sources (MP4, MKV, HLS, Pixeldrain API, R2/S3 CDN)', () => {
  const allowed = [
    { hoster: 'Pixeldrain', direct_url: 'https://pixeldrain.com/api/file/zoxSe2yx' },
    { hoster: 'Animeverse', direct_url: 'https://s3.animeverse.id/mp4/series_1/720p/ep_1/ep1.mp4' },
    { hoster: 'AnimeKita', direct_url: 'https://sjkt.animekita.org/hls/zuFmWTSf/output.m3u8' },
    { hoster: 'Filedon', direct_url: 'https://4ee42e7b34bf3c2aec4681b9c17de08f.r2.cloudflarestorage.com/filedon/ep8.mkv?X-Amz-Signature=abc' },
    { hoster: 'Blogger', direct_url: 'https://blogger.googleusercontent.com/img/video.mp4' },
  ];
  for (const item of allowed) {
    assert.equal(isAcceptableDirect(item), true, `Should allow ${item.direct_url}`);
  }
});
