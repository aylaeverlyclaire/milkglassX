import { isSafePublicHttpsUrl } from './urlSecurity';

export const IP_AGNOSTIC_HOSTER_DOMAINS = [
  'pixeldrain.com', 'pixeldrain.net', 'pixeldrain.lu', 'pdrain.com',
  'filedon.co', 'odfiles.com', 'r2.dev', 'r2.cloudflarestorage.com', 'animeverse.id', 'animekita.org',
  'blogger.googleusercontent.com', 'video-downloads.googleusercontent.com', 'odcloud.net', 'buzzheavier.com', 'spyderrock.com',
  'wibufile.com', 'uqni.net',
] as const;

export const IP_LOCKED_HOSTER_DOMAINS = [
  'gofile.io', 'desustream.info', 'desustream.com', 'desustream.net', 'ondesu.com', 'ondesu.cc', 'ondesuh.cc', 'odstream.xyz', 'mp4upload.com',
  'blogger.com', 'googlevideo.com', 'vidhidepre.com', 'vidhide.com', 'odvidhide.com',
  'streamruby.com', 'rubyvidhub.com', 'filemoon.sx', 'short.ink',
  'icefile.web.id',
] as const;

export const ALL_HOSTER_DOMAINS = [...IP_AGNOSTIC_HOSTER_DOMAINS, ...IP_LOCKED_HOSTER_DOMAINS];

export const BLACKLISTED_HOSTER_LABEL_RE =
  /\b(?:solidfiles|mega|megaup|zippy(?:share)?|acefile|kraken(?:files)?|kfiles|mirrored|terabox|shrinkearn|streamtape|mixdrop|dood(?:stream)?|qiwi|mediafire|kuramadrive|gdrive|google\s*drive|drive\.google|yourupload|berkasdrive|mitedrive|fileditch|racaty|1fichier|send\.now|send\.cm|tusfiles|userscloud|moedesu|nekocloud|ondesuhd|filesim|letsup|desufiles|otakufiles|vikingfile|uptobox|anonfiles|bayfiles|4shared)\b/i;

const EMBED_OR_MIRROR_HOST_RE =
  /(?:^|\.)(?:desustream|odstream|ondesu|ondesuh|otakuwatch|icefile\.web\.id|filemoon|vidhide|streamruby|rubyvidhub|streamwish|mp4upload|otakudesu|ylnime|samehadaku|kuronime|kusonime|blogger\.com|youtube\.com|youtu\.be)/i;
const EMBED_OR_MIRROR_PATH_RE =
  /(?:\/embed\/|\/view\/|\/safelink\/|\/dstream\/|\/watch\/|\/series\/|\/anime\/|\/episode\/|\/video\.g(?:$|\?)|\.(?:php|html|htm)(?:$|\?))/i;

export function matchesDomainList(host: string, domains: readonly string[]): boolean {
  const h = host.toLowerCase();
  return domains.some((d) => h === d || h.endsWith('.' + d));
}

export function isKnownHosterUrl(raw: string): boolean {
  const u = isSafePublicHttpsUrl(raw);
  if (!u) return false;
  return matchesDomainList(u.hostname, ALL_HOSTER_DOMAINS);
}

export function isDirectMediaUrl(rawUrl: string): boolean {
  const u = isSafePublicHttpsUrl(rawUrl);
  if (!u) return false;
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
  if (!matchesDomainList(host, IP_AGNOSTIC_HOSTER_DOMAINS)) return false;
  return (
    /\.(?:mp4|mkv|m3u8|webm)$/i.test(pathname) ||
    /(?:^|\.)googleusercontent\.com$/i.test(host)
  );
}

export function isAcceptableDirect(c: { hoster: string; direct_url: string }): boolean {
  const hoster = (c.hoster || '').trim();
  if (
    hoster &&
    (BLACKLISTED_HOSTER_LABEL_RE.test(hoster) ||
      /^(?:embed|ylnimeplayer|odstream|odcdn|ondesu|icefile|filemoon|vidhide|streamruby|mp4upload)\b/i.test(hoster))
  ) {
    return false;
  }
  return isDirectMediaUrl(c.direct_url);
}
