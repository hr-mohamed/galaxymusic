// Galaxy Cloud Backend — Supabase Edge Function (galaxy-api)
// Provides:
//   - action=health   : service health check
//   - action=home     : cached Home editorial catalog (charts, new releases, videos, shows)
//   - action=search   : unified search (songs, artists, albums, videos, podcasts)
//   - action=artist   : cached Artist stage (Deezer HD portrait + Apple tracks/albums/videos/shows)
//   - action=clips    : curated & auto-enriched in-app music video clips
//   - action=resolve  : multi-source audio & in-app video stream resolver (YouTube + direct MP4/M4A + Apple CDN)
//   - action=lyrics   : cached word-synced / line-synced LRC resolver (LRCLIB)
//   - action=proxy    : Range-aware CORS stream proxy for audio/video playback
//   - action=download : Direct attachment download stream for audio/video files

const CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, range",
  "Access-Control-Expose-Headers": "content-length, content-range, accept-ranges, content-type, content-disposition",
};

const SB_URL = Deno.env.get("SUPABASE_URL") || "";
const SB_SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || Deno.env.get("SUPABASE_ANON_KEY") || "";

const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36";

const PIPED_HOSTS = [
  "pipedapi.kavin.rocks",
  "pipedapi.adminforge.de",
  "pipedapi.private.coffee",
  "pipedapi.drgns.space",
];

const INVIDIOUS_HOSTS = [
  "inv.nadeko.net",
  "yewtu.be",
  "invidious.nerdvpn.de",
];

function jsonResp(data: unknown, status = 200, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      ...CORS_HEADERS,
      "Content-Type": "application/json; charset=utf-8",
      ...extraHeaders,
    },
  });
}

function scaleArt(u?: string | null, w = 600): string {
  if (!u) return "";
  return String(u)
    .replace(/\/\d+x\d+bb\.(png|jpg|jpeg|webp)/i, `/${w}x${w}bb.$1`)
    .replace(/\/100x100\//, `/${w}x${w}/`);
}

function norm(s?: string | null): string {
  return String(s || "")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9\u0600-\u06ff]+/g, " ")
    .trim();
}

async function fetchJSON<T = any>(url: string, timeoutMs = 5500, init: RequestInit = {}): Promise<T> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      ...init,
      signal: ctl.signal,
      headers: {
        "User-Agent": UA,
        Accept: "application/json, text/plain, */*",
        ...(init.headers || {}),
      },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
    return (await res.json()) as T;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchText(url: string, timeoutMs = 5500, headers: Record<string, string> = {}): Promise<string> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: ctl.signal,
      headers: {
        "User-Agent": UA,
        "Accept-Language": "en-US,en;q=0.9",
        ...headers,
      },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return await res.text();
  } finally {
    clearTimeout(timer);
  }
}

// ---------------- Postgres Cache Helpers ----------------
async function cacheGet<T = any>(key: string): Promise<T | null> {
  if (!SB_URL || !SB_SERVICE_KEY) return null;
  try {
    const url = `${SB_URL}/rest/v1/media_cache?select=payload,expires_at&cache_key=eq.${encodeURIComponent(key)}&limit=1`;
    const rows = await fetchJSON<Array<{ payload: T; expires_at: string }>>(url, 2200, {
      headers: {
        apikey: SB_SERVICE_KEY,
        Authorization: `Bearer ${SB_SERVICE_KEY}`,
      },
    });
    const row = rows && rows[0];
    if (!row) return null;
    if (new Date(row.expires_at).getTime() <= Date.now()) return null;
    return row.payload;
  } catch {
    return null;
  }
}

async function cacheSet(key: string, kind: string, payload: unknown, ttlSec = 86400): Promise<void> {
  if (!SB_URL || !SB_SERVICE_KEY) return;
  try {
    const expires_at = new Date(Date.now() + ttlSec * 1000).toISOString();
    const updated_at = new Date().toISOString();
    await fetch(`${SB_URL}/rest/v1/media_cache?on_conflict=cache_key`, {
      method: "POST",
      headers: {
        apikey: SB_SERVICE_KEY,
        Authorization: `Bearer ${SB_SERVICE_KEY}`,
        "Content-Type": "application/json",
        Prefer: "resolution=merge-duplicates,return=minimal",
      },
      body: JSON.stringify([{ cache_key: key, kind, payload, expires_at, updated_at }]),
    });
  } catch {
    // ignore background cache write errors
  }
}

// ---------------- Catalog Mappers ----------------
function mapItunesSong(r: any) {
  return {
    trackName: r.trackName || "",
    artistName: r.artistName || "",
    album: r.collectionName || r.album || "",
    art: scaleArt(r.artworkUrl100 || r.artworkUrl60, 600),
    preview: r.previewUrl || "",
    buy: r.trackViewUrl || "",
    dur: r.trackTimeMillis ? Math.round(r.trackTimeMillis / 1000) : 0,
    genre: r.primaryGenreName || "",
    release: r.releaseDate || "",
    explicit: r.trackExplicitness === "explicit",
  };
}

function mapItunesAlbum(r: any) {
  return {
    trackName: r.collectionName || "",
    artistName: r.artistName || "",
    art: scaleArt(r.artworkUrl100 || r.artworkUrl60, 600),
    buy: r.collectionViewUrl || "",
    genre: r.primaryGenreName || "",
    release: r.releaseDate || "",
    isAlbum: true,
  };
}

function mapItunesVideo(r: any) {
  return {
    trackName: r.trackName || "",
    artistName: r.artistName || "",
    art: scaleArt(r.artworkUrl100 || r.artworkUrl60, 600),
    preview: r.previewUrl || "",
    buy: r.trackViewUrl || "",
    dur: r.trackTimeMillis ? Math.round(r.trackTimeMillis / 1000) : 0,
    kind: "clip",
  };
}

function mapItunesEpisode(r: any) {
  return {
    trackName: r.trackName || r.collectionName || "",
    artistName: r.collectionName || r.artistName || "",
    art: scaleArt(r.artworkUrl600 || r.artworkUrl100, 600),
    episodeUrl: r.episodeUrl || "",
    showName: r.collectionName || "",
    release: r.releaseDate || "",
    dur: r.trackTimeMillis ? Math.round(r.trackTimeMillis / 1000) : 0,
    episode: true,
  };
}

async function fetchAppleRSS(feed: string, limit = 25) {
  const j = await fetchJSON<any>(`https://itunes.apple.com/${feed}/limit=${limit}/json`, 6500);
  const entries = j?.feed?.entry || [];
  const isAlbums = feed.includes("topalbums");
  return entries
    .map((e: any) => {
      const imgs = e["im:image"] || [];
      const lastImg = imgs[imgs.length - 1];
      const links = Array.isArray(e.link) ? e.link : e.link ? [e.link] : [];
      const pageLink = links.find((l: any) => l?.attributes?.rel === "alternate") || links[0];
      const encLink = links.find((l: any) => l?.attributes?.rel === "enclosure" || String(l?.attributes?.type || "").startsWith("audio/"));
      const durMs = Number(encLink?.["im:duration"]?.label || 0);
      return {
        trackName: e["im:name"]?.label || "",
        artistName: e["im:artist"]?.label || "",
        album: e["im:collection"]?.["im:name"]?.label || (isAlbums ? e["im:name"]?.label || "" : ""),
        art: lastImg?.label ? scaleArt(lastImg.label, 600) : "",
        preview: encLink?.attributes?.href || "",
        buy: pageLink?.attributes?.href || "",
        dur: durMs ? Math.round(durMs / 1000) : 0,
        genre: e.category?.attributes?.label || "",
        release: e["im:releaseDate"]?.label || "",
        isAlbum: isAlbums,
      };
    })
    .filter((x: any) => x.trackName && x.art);
}

async function searchItunes(params: string, mapper: (r: any) => any) {
  const j = await fetchJSON<any>(`https://itunes.apple.com/search?${params}`, 6500);
  return (j?.results || []).map(mapper).filter((x: any) => x && x.trackName);
}

// ---------------- YouTube & Direct Stream Resolution ----------------
interface YTCandidate {
  id: string;
  title: string;
  channel: string;
  duration: number;
  scoreAudio: number;
  scoreVideo: number;
}

function parseDurationText(txt?: string): number {
  if (!txt) return 0;
  const parts = txt.trim().split(":").map((n) => parseInt(n, 10) || 0);
  if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
  if (parts.length === 2) return parts[0] * 60 + parts[1];
  return parts[0] || 0;
}

function scoreYTCandidate(
  item: { id: string; title: string; channel: string; duration: number },
  wantTitle: string,
  wantArtist: string,
  wantDur: number,
): YTCandidate {
  const t = item.title || "";
  const tl = t.toLowerCase();
  const cl = (item.channel || "").toLowerCase();
  const wt = norm(wantTitle);
  const wa = norm(wantArtist);
  const nt = norm(t);
  const nc = norm(item.channel);
  const allowLive = /live|remix|cover|acoustic|instrumental/i.test(wantTitle);

  let base = 0;
  if (wt && nt.includes(wt)) base += 5;
  if (wa && (nt.includes(wa) || nc.includes(wa))) base += 4;
  if (!allowLive && /\b(cover|reaction|karaoke|8d|nightcore|slowed|reverb|tutorial|instrumental|ringtone|teaser|trailer|shorts)\b/i.test(tl)) {
    base -= 9;
  }
  if (wantDur > 30 && item.duration > 0) {
    const diff = Math.abs(item.duration - wantDur);
    if (diff <= 6) base += 4;
    else if (diff <= 20) base += 2;
    else if (diff > 90) base -= 6;
  }
  if (item.duration > 0 && item.duration < 45 && (!wantDur || wantDur > 60)) {
    base -= 8; // avoid shorts/teasers
  }

  let scoreAudio = base;
  let scoreVideo = base;

  if (/ - topic$/i.test(item.channel || "")) {
    scoreAudio += 9; // Auto-generated YouTube Music tracks have cleanest studio audio & high embeddability
    scoreVideo -= 2;
  }
  if (/official audio|\(audio\)|lyric|visuali[sz]er|provided to youtube/i.test(tl)) {
    scoreAudio += 6;
  }
  if (/official (music )?video|\bm\/?v\b|\(official video\)|official clip/i.test(tl)) {
    scoreVideo += 9;
    scoreAudio -= 1;
  }
  if (/vevo/i.test(cl)) {
    scoreVideo += 4;
    // VEVO videos sometimes block localhost WebView embeds (Error 150), so keep non-VEVO audio higher for audio playback
    scoreAudio -= 2;
  }

  return {
    ...item,
    scoreAudio,
    scoreVideo,
  };
}

async function searchYouTubeDirect(query: string): Promise<Array<{ id: string; title: string; channel: string; duration: number }>> {
  try {
    const html = await fetchText(
      `https://www.youtube.com/results?search_query=${encodeURIComponent(query)}&hl=en`,
      4800,
    );
    const m = html.match(/var ytInitialData\s*=\s*(\{.+?\});<\/script>/s) ||
      html.match(/ytInitialData"\s*:\s*(\{.+?\})\s*,\s*"/s);
    if (!m) {
      // Lightweight regex fallback for videoIds if layout differs
      const ids = [...new Set([...html.matchAll(/"videoId":"([A-Za-z0-9_-]{11})"/g)].map((x) => x[1]))].slice(0, 8);
      return ids.map((id) => ({ id, title: query, channel: "", duration: 0 }));
    }
    const data = JSON.parse(m[1]);
    const sections =
      data?.contents?.twoColumnSearchResultsRenderer?.primaryContents?.sectionListRenderer?.contents || [];
    const out: Array<{ id: string; title: string; channel: string; duration: number }> = [];
    for (const sec of sections) {
      const items = sec?.itemSectionRenderer?.contents || [];
      for (const it of items) {
        const v = it?.videoRenderer;
        if (!v?.videoId) continue;
        const title = (v.title?.runs || []).map((r: any) => r.text).join("") || v.title?.simpleText || "";
        const channel = (v.ownerText?.runs || []).map((r: any) => r.text).join("") ||
          (v.longBylineText?.runs || []).map((r: any) => r.text).join("") || "";
        const durTxt = v.lengthText?.simpleText || "";
        out.push({
          id: v.videoId,
          title,
          channel,
          duration: parseDurationText(durTxt),
        });
        if (out.length >= 12) break;
      }
      if (out.length >= 12) break;
    }
    return out;
  } catch {
    return [];
  }
}

async function searchPipedFallback(query: string): Promise<Array<{ id: string; title: string; channel: string; duration: number }>> {
  try {
    return await Promise.any(
      PIPED_HOSTS.map(async (host) => {
        const j = await fetchJSON<any>(`https://${host}/search?q=${encodeURIComponent(query)}&filter=videos`, 3800);
        const items = (j?.items || [])
          .filter((i: any) => /v=([\w-]{11})/.test(i?.url || ""))
          .slice(0, 10)
          .map((i: any) => ({
            id: i.url.match(/v=([\w-]{11})/)[1],
            title: i.title || "",
            channel: i.uploaderName || "",
            duration: Number(i.duration || 0),
          }));
        if (!items.length) throw new Error("empty");
        return items;
      }),
    );
  } catch {
    return [];
  }
}

async function extractDirectStreams(videoId: string): Promise<{ audioUrl?: string; videoUrl?: string }> {
  // Try Piped + Invidious stream endpoints concurrently with short timeout
  const tasks: Array<Promise<{ audioUrl?: string; videoUrl?: string }>> = [
    ...PIPED_HOSTS.slice(0, 3).map(async (host) => {
      const j = await fetchJSON<any>(`https://${host}/streams/${videoId}`, 3500);
      const aStreams = (j?.audioStreams || []).filter((s: any) => s?.url);
      // Prefer audio/mp4 (m4a) for universal Safari/iOS/Android/Chrome compatibility
      aStreams.sort((a: any, b: any) => {
        const aMp4 = String(a.mimeType || "").includes("mp4") ? 1000000 : 0;
        const bMp4 = String(b.mimeType || "").includes("mp4") ? 1000000 : 0;
        return (bMp4 + (b.bitrate || 0)) - (aMp4 + (a.bitrate || 0));
      });
      const vStreams = (j?.videoStreams || []).filter((s: any) => s?.url && !s.videoOnly);
      vStreams.sort((a: any, b: any) => (parseInt(b.quality) || 0) - (parseInt(a.quality) || 0));
      if (!aStreams[0]?.url && !vStreams[0]?.url) throw new Error("no streams");
      return {
        audioUrl: aStreams[0]?.url,
        videoUrl: vStreams[0]?.url || j?.hls || undefined,
      };
    }),
    ...INVIDIOUS_HOSTS.slice(0, 2).map(async (host) => {
      const j = await fetchJSON<any>(`https://${host}/api/v1/videos/${videoId}`, 3500);
      const fmtStreams = (j?.formatStreams || []).filter((s: any) => s?.url);
      const adaptive = (j?.adaptiveFormats || []).filter((s: any) => s?.url && String(s.type || "").startsWith("audio/"));
      adaptive.sort((a: any, b: any) => {
        const aMp4 = String(a.type || "").includes("mp4") ? 1000000 : 0;
        const bMp4 = String(b.type || "").includes("mp4") ? 1000000 : 0;
        return (bMp4 + Number(b.bitrate || 0)) - (aMp4 + Number(a.bitrate || 0));
      });
      if (!adaptive[0]?.url && !fmtStreams[0]?.url) throw new Error("no invidious streams");
      return {
        audioUrl: adaptive[0]?.url || fmtStreams[0]?.url,
        videoUrl: fmtStreams[0]?.url,
      };
    }),
  ];

  try {
    return await Promise.any(tasks);
  } catch {
    return {};
  }
}

async function searchSaavnFullAudio(title: string, artist: string, wantDur: number): Promise<string | null> {
  // Secondary full-track direct m4a resolver when exact title+artist match exists
  const endpoints = [
    `https://saavn.dev/api/search/songs?query=${encodeURIComponent(`${title} ${artist}`.trim())}&limit=5`,
  ];
  const wt = norm(title);
  const wa = norm(artist.split(/[,&]/)[0] || artist);
  for (const ep of endpoints) {
    try {
      const j = await fetchJSON<any>(ep, 3200);
      const results = j?.data?.results || [];
      for (const r of results) {
        const rt = norm(r.name || "");
        const ra = norm(
          (r.artists?.primary || []).map((a: any) => a.name).join(" ") || r.primaryArtists || "",
        );
        const dur = Number(r.duration || 0);
        const titleMatch = wt && (rt === wt || rt.includes(wt) || wt.includes(rt));
        const artistMatch = !wa || ra.includes(wa) || wa.includes(ra);
        const durOk = !wantDur || !dur || Math.abs(dur - wantDur) <= 18;
        if (titleMatch && artistMatch && durOk) {
          const dl = Array.isArray(r.downloadUrl) ? r.downloadUrl : [];
          const best = dl.find((x: any) => x.quality === "320kbps") ||
            dl.find((x: any) => x.quality === "160kbps") ||
            dl[dl.length - 1];
          if (best?.url) return best.url;
        }
      }
    } catch {
      // ignore if unavailable
    }
  }
  return null;
}

// ---------------- Action Handlers ----------------

function wrapProxyIfNeeded(rawUrl: string | undefined | null, fnBaseUrl: string): string {
  if (!rawUrl) return "";
  try {
    const u = new URL(rawUrl);
    const h = u.hostname.toLowerCase();
    // IP-independent global CDNs with permissive CORS can be streamed directly
    if (h.endsWith("itunes.apple.com") || h.endsWith("mzstatic.com") || h.endsWith("saavncdn.com")) {
      return rawUrl;
    }
    return `${fnBaseUrl}?action=proxy&u=${encodeURIComponent(rawUrl)}`;
  } catch {
    return "";
  }
}

async function handleResolve(params: {
  title: string;
  artist: string;
  duration?: number;
  kind?: string;
  videoId?: string;
  fnBaseUrl: string;
}) {
  const title = (params.title || "").trim();
  const artist = (params.artist || "").trim();
  const wantDur = Number(params.duration || 0);
  const kind = params.kind || "song";
  const givenVideoId = (params.videoId || "").trim();

  if (!title && !givenVideoId) {
    return jsonResp({ ok: false, error: "Missing title or videoId" }, 400);
  }

  const cacheKey = `resolve:v3:${kind}:${norm(artist)}:${norm(title)}:${givenVideoId}`;
  const cached = await cacheGet<any>(cacheKey);
  if (cached && (!cached.directExpiresAt || cached.directExpiresAt > Date.now())) {
    return jsonResp({ ...cached, cached: true });
  }

  const searchQueryAudio = `${artist} ${title} official audio`.trim();
  const searchQueryVideo = `${artist} ${title} official music video`.trim();

  const [itunesSongRes, itunesVidRes, ytAudioRes, ytVidRes, saavnRes] = await Promise.allSettled([
    title
      ? searchItunes(`media=music&entity=song&limit=4&term=${encodeURIComponent(`${artist} ${title}`.trim())}`, mapItunesSong)
      : Promise.resolve([]),
    title
      ? searchItunes(`media=music&entity=musicVideo&limit=3&term=${encodeURIComponent(`${artist} ${title}`.trim())}`, mapItunesVideo)
      : Promise.resolve([]),
    givenVideoId
      ? Promise.resolve([{ id: givenVideoId, title, channel: artist, duration: wantDur }])
      : searchYouTubeDirect(kind === "clip" || kind === "video" ? searchQueryVideo : searchQueryAudio),
    kind === "clip" || kind === "video"
      ? Promise.resolve([])
      : searchYouTubeDirect(searchQueryVideo),
    title ? searchSaavnFullAudio(title, artist, wantDur) : Promise.resolve(null),
  ]);

  const songs = itunesSongRes.status === "fulfilled" ? itunesSongRes.value : [];
  const vids = itunesVidRes.status === "fulfilled" ? itunesVidRes.value : [];
  let ytPrimary = ytAudioRes.status === "fulfilled" ? ytAudioRes.value : [];
  const ytSecondary = ytVidRes.status === "fulfilled" ? ytVidRes.value : [];
  const saavnAudio = saavnRes.status === "fulfilled" ? saavnRes.value : null;

  if (!ytPrimary.length && !givenVideoId && title) {
    ytPrimary = await searchPipedFallback(`${artist} ${title}`.trim());
  }

  // Deduplicate & score candidates
  const seenIds = new Set<string>();
  const allYT: YTCandidate[] = [];
  for (const raw of [...ytPrimary, ...ytSecondary]) {
    if (!raw?.id || seenIds.has(raw.id)) continue;
    seenIds.add(raw.id);
    allYT.push(scoreYTCandidate(raw, title, artist, wantDur || songs[0]?.dur || 0));
  }

  const audioIds = [...allYT].sort((a, b) => b.scoreAudio - a.scoreAudio).map((x) => x.id).slice(0, 6);
  const videoIds = [...allYT].sort((a, b) => b.scoreVideo - a.scoreVideo).map((x) => x.id).slice(0, 6);

  if (givenVideoId && !audioIds.includes(givenVideoId)) audioIds.unshift(givenVideoId);
  if (givenVideoId && !videoIds.includes(givenVideoId)) videoIds.unshift(givenVideoId);

  const primaryId = (kind === "clip" || kind === "video" ? videoIds[0] : audioIds[0]) || videoIds[0] || "";
  const streamRes = primaryId ? await extractDirectStreams(primaryId) : {};

  const bestSong = songs[0] || null;
  const bestVid = vids[0] || null;

  const rawAudioUrl = saavnAudio || streamRes.audioUrl || "";
  const rawVideoUrl = streamRes.videoUrl || bestVid?.preview || "";
  const directAudioUrl = wrapProxyIfNeeded(rawAudioUrl, params.fnBaseUrl);
  const directVideoUrl = wrapProxyIfNeeded(rawVideoUrl, params.fnBaseUrl);

  const payload = {
    ok: true,
    title: title || bestSong?.trackName || "",
    artist: artist || bestSong?.artistName || "",
    album: bestSong?.album || "",
    art: bestSong?.art || bestVid?.art || (primaryId ? `https://i.ytimg.com/vi/${primaryId}/hqdefault.jpg` : ""),
    duration: wantDur || bestSong?.dur || bestVid?.dur || allYT[0]?.duration || 0,
    genre: bestSong?.genre || "",
    buy: bestSong?.buy || "",
    youtubeId: primaryId,
    audioIds,
    videoIds,
    directAudioUrl,
    directVideoUrl,
    rawAudioUrl,
    rawVideoUrl,
    audioPreviewUrl: bestSong?.preview || "",
    videoPreviewUrl: bestVid?.preview || "",
    directExpiresAt: (streamRes.audioUrl || streamRes.videoUrl) ? Date.now() + 3 * 3600 * 1000 : Date.now() + 48 * 3600 * 1000,
  };

  // Cache asynchronously
  cacheSet(cacheKey, "resolve", payload, (streamRes.audioUrl || streamRes.videoUrl) ? 10800 : 172800);
  return jsonResp(payload);
}

async function handleHome(force = false) {
  const cacheKey = "catalog:home:v3";
  if (!force) {
    const hit = await cacheGet<any>(cacheKey);
    if (hit) return jsonResp({ ...hit, cached: true });
  }

  const year = new Date().getFullYear();
  const tasks = {
    us: fetchAppleRSS("us/rss/topsongs", 25),
    eg: fetchAppleRSS("eg/rss/topsongs", 25),
    albums: fetchAppleRSS("us/rss/topalbums", 20),
    uk: fetchAppleRSS("gb/rss/topsongs", 12),
    fr: fetchAppleRSS("fr/rss/topsongs", 12),
    de: fetchAppleRSS("de/rss/topsongs", 12),
    jp: fetchAppleRSS("jp/rss/topsongs", 12),
    newSongs: searchItunes(`media=music&entity=song&limit=20&term=${encodeURIComponent(`new music ${year}`)}`, mapItunesSong),
    bestnew: searchItunes(`media=music&entity=song&limit=20&term=${encodeURIComponent(`top hits ${year}`)}`, mapItunesSong),
    holiday: searchItunes("media=music&entity=song&limit=18&term=holiday+classics+hits", mapItunesSong),
    videos: searchItunes("media=music&entity=musicVideo&limit=18&term=official+music+video+hits", mapItunesVideo),
    interviews: searchItunes("media=podcast&entity=podcastEpisode&limit=14&term=music+interview", mapItunesEpisode),
    dj: searchItunes("media=podcast&entity=podcastEpisode&limit=12&term=DJ+mix+club+set", mapItunesEpisode),
  };

  const keys = Object.keys(tasks) as Array<keyof typeof tasks>;
  const settled = await Promise.allSettled(keys.map((k) => tasks[k]));
  const out: Record<string, any> = { ok: true, generatedAt: new Date().toISOString() };
  keys.forEach((k, idx) => {
    const r = settled[idx];
    out[k === "newSongs" ? "new" : k] = r.status === "fulfilled" ? r.value : [];
  });

  if ((out.us?.length || 0) + (out.new?.length || 0) >= 6) {
    await cacheSet(cacheKey, "home", out, 1800); // 30 min cache
  }
  return jsonResp(out);
}

async function handleArtist(name: string) {
  const clean = name.trim();
  if (!clean) return jsonResp({ ok: false, error: "Missing artist name" }, 400);

  const cacheKey = `catalog:artist:v3:${norm(clean)}`;
  const hit = await cacheGet<any>(cacheKey);
  if (hit) return jsonResp({ ...hit, cached: true });

  const [itunesArtistRes, deezerRes, showsRes] = await Promise.allSettled([
    fetchJSON<any>(`https://itunes.apple.com/search?term=${encodeURIComponent(clean)}&entity=musicArtist&limit=1`, 5000),
    fetchJSON<any>(`https://api.deezer.com/search/artist?q=${encodeURIComponent(clean)}&limit=1`, 4000),
    searchItunes(`media=podcast&entity=podcastEpisode&limit=6&term=${encodeURIComponent(`${clean} interview`)}`, mapItunesEpisode),
  ]);

  let artistId: number | null = null;
  let genre = "";
  if (itunesArtistRes.status === "fulfilled") {
    const a0 = (itunesArtistRes.value?.results || [])[0];
    if (a0?.artistId) {
      artistId = a0.artistId;
      genre = a0.primaryGenreName || "";
    }
  }

  let portrait = "";
  if (deezerRes.status === "fulfilled") {
    const dz = (deezerRes.value?.data || [])[0];
    if (dz?.picture_xl) portrait = String(dz.picture_xl).replace(/\/\d+x\d+-/, "/1000x1000-");
  }

  let tracks: any[] = [];
  let albums: any[] = [];
  let clips: any[] = [];

  if (artistId) {
    const [tr, al, vd] = await Promise.allSettled([
      fetchJSON<any>(`https://itunes.apple.com/lookup?id=${artistId}&entity=song&limit=25&country=us`, 5500),
      fetchJSON<any>(`https://itunes.apple.com/lookup?id=${artistId}&entity=album&limit=16&country=us`, 5500),
      fetchJSON<any>(`https://itunes.apple.com/lookup?id=${artistId}&entity=musicVideo&limit=12&country=us`, 5500),
    ]);
    if (tr.status === "fulfilled") {
      tracks = (tr.value?.results || []).filter((r: any) => r.wrapperType === "track").map(mapItunesSong).slice(0, 12);
    }
    if (al.status === "fulfilled") {
      albums = (al.value?.results || []).filter((r: any) => r.wrapperType === "collection").map(mapItunesAlbum).slice(0, 10);
    }
    if (vd.status === "fulfilled") {
      clips = (vd.value?.results || []).filter((r: any) => r.wrapperType === "track").map(mapItunesVideo).slice(0, 10);
    }
  }

  if (!tracks.length) {
    tracks = await searchItunes(`media=music&entity=song&limit=10&term=${encodeURIComponent(clean)}`, mapItunesSong).catch(() => []);
  }
  if (!albums.length) {
    albums = await searchItunes(`media=music&entity=album&limit=8&term=${encodeURIComponent(clean)}`, mapItunesAlbum).catch(() => []);
  }
  if (!clips.length) {
    clips = await searchItunes(`media=music&entity=musicVideo&limit=8&term=${encodeURIComponent(clean)}`, mapItunesVideo).catch(() => []);
  }

  const photos = [
    ...(portrait ? [portrait] : []),
    ...new Set([...albums.map((x) => x.art), ...tracks.map((x) => x.art), ...clips.map((x) => x.art)].filter(Boolean)),
  ].slice(0, 6);

  const payload = {
    ok: true,
    name: clean,
    artistId,
    genre: genre || tracks[0]?.genre || "",
    portrait,
    photos,
    tracks,
    albums,
    clips,
    shows: showsRes.status === "fulfilled" ? showsRes.value : [],
  };

  if (tracks.length) {
    await cacheSet(cacheKey, "artist", payload, 86400);
  }
  return jsonResp(payload);
}

async function handleClips() {
  const cacheKey = "catalog:clips:v3";
  const hit = await cacheGet<any>(cacheKey);
  if (hit && Array.isArray(hit.clips) && hit.clips.length) {
    return jsonResp({ ...hit, cached: true });
  }

  let rows: any[] = [];
  if (SB_URL && SB_SERVICE_KEY) {
    try {
      rows = await fetchJSON<any[]>(
        `${SB_URL}/rest/v1/clips?select=*&order=featured.desc,created_at.desc&limit=32`,
        3500,
        {
          headers: {
            apikey: SB_SERVICE_KEY,
            Authorization: `Bearer ${SB_SERVICE_KEY}`,
          },
        },
      );
    } catch {
      rows = [];
    }
  }

  // Enrich clips with Apple Music Video direct .m4v stream + HD cover art + YouTube ID
  const enriched = await Promise.all(
    rows.map(async (c) => {
      let art = c.art || "";
      let preview_url = c.preview_url || "";
      let youtube_id = c.youtube_id || "";
      let duration = Number(c.duration || 0);
      const q = `${c.artist || ""} ${c.title || ""}`.trim();

      if (!art || !preview_url) {
        try {
          const mv = await searchItunes(`media=music&entity=musicVideo&limit=2&term=${encodeURIComponent(q)}`, mapItunesVideo);
          if (mv[0]) {
            art = art || mv[0].art;
            preview_url = preview_url || mv[0].preview;
            duration = duration || mv[0].dur;
          } else {
            const sg = await searchItunes(`media=music&entity=song&limit=1&term=${encodeURIComponent(q)}`, mapItunesSong);
            if (sg[0]) art = art || sg[0].art;
          }
        } catch {
          // ignore
        }
      }

      if (!youtube_id) {
        const yt = await searchYouTubeDirect(`${q} official music video`);
        if (yt[0]?.id) youtube_id = yt[0].id;
      }

      if (!art && youtube_id) {
        art = `https://i.ytimg.com/vi/${youtube_id}/hqdefault.jpg`;
      }

      // Persist enriched fields back to public.clips asynchronously
      if (SB_URL && SB_SERVICE_KEY && c.id && (art !== c.art || preview_url !== c.preview_url || youtube_id !== c.youtube_id)) {
        fetch(`${SB_URL}/rest/v1/clips?id=eq.${c.id}`, {
          method: "PATCH",
          headers: {
            apikey: SB_SERVICE_KEY,
            Authorization: `Bearer ${SB_SERVICE_KEY}`,
            "Content-Type": "application/json",
            Prefer: "return=minimal",
          },
          body: JSON.stringify({
            art: art || null,
            preview_url: preview_url || null,
            youtube_id: youtube_id || null,
            duration: duration || null,
          }),
        }).catch(() => {});
      }

      return {
        ...c,
        art,
        preview_url,
        youtube_id,
        duration,
      };
    }),
  );

  // Also fetch fresh trending music videos for the Clips rail
  const trendingVideos = await searchItunes(
    "media=music&entity=musicVideo&limit=12&term=top+music+videos",
    mapItunesVideo,
  ).catch(() => []);

  const payload = { ok: true, clips: enriched, trending: trendingVideos };
  if (enriched.length) {
    await cacheSet(cacheKey, "clips", payload, 3600);
  }
  return jsonResp(payload);
}

async function handleSearch(q: string) {
  const clean = q.trim();
  if (!clean) return jsonResp({ ok: true, songs: [], artists: [], albums: [], videos: [], shows: [] });

  const cacheKey = `catalog:search:v3:${norm(clean)}`;
  const hit = await cacheGet<any>(cacheKey);
  if (hit) return jsonResp({ ...hit, cached: true });

  const [songs, artists, albums, videos, shows] = await Promise.allSettled([
    searchItunes(`media=music&entity=song&limit=24&term=${encodeURIComponent(clean)}`, mapItunesSong),
    fetchJSON<any>(`https://itunes.apple.com/search?media=music&entity=musicArtist&limit=4&term=${encodeURIComponent(clean)}`, 4500),
    searchItunes(`media=music&entity=album&limit=8&term=${encodeURIComponent(clean)}`, mapItunesAlbum),
    searchItunes(`media=music&entity=musicVideo&limit=8&term=${encodeURIComponent(clean)}`, mapItunesVideo),
    searchItunes(`media=podcast&entity=podcastEpisode&limit=6&term=${encodeURIComponent(clean)}`, mapItunesEpisode),
  ]);

  const artistList = artists.status === "fulfilled"
    ? (artists.value?.results || []).map((r: any) => ({
      name: r.artistName || "",
      genre: r.primaryGenreName || "",
      id: r.artistId,
    })).filter((a: any) => a.name)
    : [];

  const payload = {
    ok: true,
    songs: songs.status === "fulfilled" ? songs.value : [],
    artists: artistList,
    albums: albums.status === "fulfilled" ? albums.value : [],
    videos: videos.status === "fulfilled" ? videos.value : [],
    shows: shows.status === "fulfilled" ? shows.value : [],
  };

  if (payload.songs.length || payload.artists.length) {
    await cacheSet(cacheKey, "search", payload, 3600);
  }
  return jsonResp(payload);
}

async function handleLyrics(title: string, artist: string, duration = 0) {
  const cleanTitle = title.replace(/\s*[\(\[].*?[\)\]]/g, "").trim() || title.trim();
  if (!cleanTitle) return jsonResp({ ok: false, lyrics: null });

  const cacheKey = `lyrics:v2:${norm(artist)}:${norm(cleanTitle)}`;
  const hit = await cacheGet<any>(cacheKey);
  if (hit) return jsonResp({ ok: true, lyrics: hit, cached: true });

  const queries = [
    `track_name=${encodeURIComponent(cleanTitle)}&artist_name=${encodeURIComponent(artist)}`,
    `q=${encodeURIComponent(`${artist} ${cleanTitle}`.trim())}`,
  ];

  for (const q of queries) {
    try {
      const list = await fetchJSON<any[]>(`https://lrclib.net/api/search?${q}`, 5000);
      if (Array.isArray(list) && list.length) {
        const synced = list.filter((x) => x.syncedLyrics);
        const pool = synced.length ? synced : list;
        pool.sort((a, b) => {
          const dA = duration ? Math.min(Math.abs((a.duration || 0) - duration), 25) : 0;
          const dB = duration ? Math.min(Math.abs((b.duration || 0) - duration), 25) : 0;
          const wA = /<\d+:\d+/.test(a.syncedLyrics || "") ? -4 : 0;
          const wB = /<\d+:\d+/.test(b.syncedLyrics || "") ? -4 : 0;
          return (dA + wA) - (dB + wB);
        });
        const best = pool[0];
        await cacheSet(cacheKey, "lyrics", best, 604800);
        return jsonResp({ ok: true, lyrics: best });
      }
    } catch {
      // try next query
    }
  }

  return jsonResp({ ok: true, lyrics: null });
}

function isAllowedMediaUrl(rawUrl: string): boolean {
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== "https:" && u.protocol !== "http:") return false;
    const h = u.hostname.toLowerCase();
    // Block localhost, private IPv4/IPv6, metadata endpoints, internal supabase hosts
    if (
      h === "localhost" ||
      h.endsWith(".local") ||
      h.endsWith(".internal") ||
      h.includes("supabase") ||
      /^(127\.|10\.|192\.168\.|169\.254\.|0\.|172\.(1[6-9]|2\d|3[01])\.)/.test(h) ||
      h.startsWith("[")
    ) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

async function handleProxyOrDownload(req: Request, targetUrl: string, asDownload: boolean, filename?: string) {
  if (!targetUrl || !isAllowedMediaUrl(targetUrl)) {
    return jsonResp({ ok: false, error: "Invalid or disallowed media URL" }, 400);
  }

  const upstreamHeaders: Record<string, string> = {
    "User-Agent": UA,
  };
  const range = req.headers.get("range");
  if (range) upstreamHeaders["Range"] = range;

  try {
    const upstream = await fetch(targetUrl, {
      headers: upstreamHeaders,
      redirect: "follow",
    });

    if (!upstream.ok && upstream.status !== 206) {
      return jsonResp({ ok: false, error: `Upstream HTTP ${upstream.status}` }, 502);
    }

    const headers = new Headers(CORS_HEADERS);
    const ct = upstream.headers.get("content-type") || "application/octet-stream";
    headers.set("Content-Type", ct);
    const cl = upstream.headers.get("content-length");
    if (cl) headers.set("Content-Length", cl);
    const cr = upstream.headers.get("content-range");
    if (cr) headers.set("Content-Range", cr);
    headers.set("Accept-Ranges", upstream.headers.get("accept-ranges") || "bytes");

    if (asDownload) {
      const ext = ct.includes("video") || targetUrl.includes(".m4v") || targetUrl.includes(".mp4")
        ? ".mp4"
        : ct.includes("mpeg") || targetUrl.includes(".mp3")
        ? ".mp3"
        : ".m4a";
      const safeName = (filename || "galaxy-media")
        .replace(/[^\w\s.-]/g, "")
        .trim()
        .slice(0, 100) || "galaxy-media";
      const finalName = /\.(mp3|m4a|mp4|m4v|webm|ogg)$/i.test(safeName) ? safeName : `${safeName}${ext}`;
      headers.set("Content-Disposition", `attachment; filename="${finalName}"`);
    }

    return new Response(upstream.body, {
      status: upstream.status,
      headers,
    });
  } catch (err: any) {
    return jsonResp({ ok: false, error: err?.message || "Stream proxy failed" }, 502);
  }
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: CORS_HEADERS });
  }

  try {
    const url = new URL(req.url);
    let body: Record<string, any> = {};
    if (req.method === "POST") {
      body = await req.json().catch(() => ({}));
    }

    const fnBaseUrl = `${SB_URL || url.origin}/functions/v1/galaxy-api`;
    const action = String(url.searchParams.get("action") || body.action || "health").toLowerCase();

    if (action === "health") {
      return jsonResp({
        ok: true,
        service: "galaxy-api",
        version: "5.1.0",
        ts: new Date().toISOString(),
      });
    }

    if (action === "home") {
      const force = url.searchParams.get("force") === "1" || Boolean(body.force);
      return await handleHome(force);
    }

    if (action === "search") {
      const q = String(url.searchParams.get("q") || body.q || "");
      return await handleSearch(q);
    }

    if (action === "artist") {
      const name = String(url.searchParams.get("name") || body.name || "");
      return await handleArtist(name);
    }

    if (action === "clips") {
      return await handleClips();
    }

    if (action === "resolve") {
      return await handleResolve({
        title: String(url.searchParams.get("title") || body.title || ""),
        artist: String(url.searchParams.get("artist") || body.artist || ""),
        duration: Number(url.searchParams.get("duration") || body.duration || 0),
        kind: String(url.searchParams.get("kind") || body.kind || "song"),
        videoId: String(url.searchParams.get("videoId") || body.videoId || ""),
        fnBaseUrl,
      });
    }

    if (action === "lyrics") {
      return await handleLyrics(
        String(url.searchParams.get("title") || body.title || ""),
        String(url.searchParams.get("artist") || body.artist || ""),
        Number(url.searchParams.get("duration") || body.duration || 0),
      );
    }

    if (action === "proxy" || action === "download") {
      let target = String(url.searchParams.get("u") || body.u || "");
      const filename = String(url.searchParams.get("filename") || body.filename || "");
      // Also allow resolving on-the-fly if title+artist passed to download!
      if (!target && (url.searchParams.get("title") || body.title)) {
        const res = await handleResolve({
          title: String(url.searchParams.get("title") || body.title || ""),
          artist: String(url.searchParams.get("artist") || body.artist || ""),
          kind: String(url.searchParams.get("kind") || body.kind || "song"),
          videoId: String(url.searchParams.get("videoId") || body.videoId || ""),
          fnBaseUrl,
        });
        const j = await res.json();
        const wantVideo = (url.searchParams.get("kind") || body.kind) === "video";
        target = wantVideo
          ? (j.rawVideoUrl || j.videoPreviewUrl || j.rawAudioUrl || j.audioPreviewUrl || "")
          : (j.rawAudioUrl || j.audioPreviewUrl || "");
      }
      return await handleProxyOrDownload(req, target, action === "download", filename);
    }

    return jsonResp({ ok: false, error: `Unknown action: ${action}` }, 400);
  } catch (err: any) {
    return jsonResp({ ok: false, error: err?.message || "Internal server error" }, 500);
  }
});
