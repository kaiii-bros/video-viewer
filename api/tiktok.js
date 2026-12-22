/**
 * POST /api/tiktok   body: { "url": "https://www.tiktok.com/@user/video/123..." }
 *
 * Vercel Function (Node.js, CommonJS, tanpa dependensi).
 * - Metadata (judul, kreator, thumbnail): oEmbed resmi TikTok (tanpa API key).
 * - Link unduhan: penyedia API pihak ketiga (default: SocialKit), API key hanya di env var.
 * - File video TIDAK melewati server ini; browser mengunduh langsung dari link penyedia.
 */

/* ---------------- Konfigurasi ---------------- */
const CFG = () => ({
  provider: (process.env.TIKTOK_PROVIDER || 'socialkit').toLowerCase(),
  apiKey: process.env.SOCIALKIT_API_KEY || '',
  quality: ['240p', '360p', '480p', '720p', '1080p'].includes(process.env.TIKTOK_QUALITY) ? process.env.TIKTOK_QUALITY : '480p',
  rateMax: Math.max(1, parseInt(process.env.RATE_LIMIT_MAX, 10) || 8),
  rateWindow: Math.max(10, parseInt(process.env.RATE_LIMIT_WINDOW_SEC, 10) || 60),
  upstashUrl: process.env.UPSTASH_REDIS_REST_URL || '',
  upstashToken: process.env.UPSTASH_REDIS_REST_TOKEN || '',
});

const TIMEOUT_MS = 12000;      // batas total ke penyedia
const OEMBED_TIMEOUT_MS = 5000; // oEmbed hanya pelengkap, jangan menahan lama

/* Endpoint eksternal yang disetujui (tetap, tidak dibentuk dari input pengguna). */
const OEMBED_ENDPOINT = 'https://www.tiktok.com/oembed';
const SOCIALKIT_ENDPOINT = 'https://api.socialkit.dev/tiktok/download';

/* ---------------- Error terstruktur ---------------- */
const ERRORS = {
  invalid_url:      [400, 'Tautan tidak valid. Tempel link video TikTok, contoh: https://www.tiktok.com/@nama/video/123…'],
  method_not_allowed: [405, 'Metode tidak diizinkan.'],
  forbidden_origin: [403, 'Permintaan ditolak.'],
  rate_limited:     [429, 'Terlalu banyak permintaan. Coba lagi beberapa saat lagi.'],
  private_video:    [403, 'Video ini bersifat privat, jadi tidak bisa diunduh.'],
  unavailable:      [404, 'Video tidak tersedia (mungkin sudah dihapus atau dibatasi di wilayah tertentu).'],
  too_large:        [413, 'Video terlalu besar untuk diunduh lewat layanan ini.'],
  provider_quota:   [503, 'Kuota layanan unduhan sedang habis. Coba lagi nanti.'],
  provider_down:    [502, 'Layanan unduhan sedang bermasalah. Coba lagi beberapa menit lagi.'],
  timeout:          [504, 'Koneksi ke layanan unduhan terlalu lama (timeout). Coba lagi.'],
  not_configured:   [503, 'Fitur unduhan belum dikonfigurasi di server.'],
  internal:         [500, 'Terjadi kesalahan di server.'],
};
class ApiError extends Error { constructor(code) { super(code); this.code = code; } }

/* ---------------- Validasi URL (anti-SSRF) ---------------- */
const MAIN_HOSTS = new Set(['tiktok.com', 'www.tiktok.com', 'm.tiktok.com']);
const SHORT_HOSTS = new Set(['vm.tiktok.com', 'vt.tiktok.com']);

/**
 * Mengembalikan URL TikTok yang sudah dinormalisasi (tanpa query/hash), atau null.
 * Hanya host TikTok yang di-allowlist dan hanya bentuk path video/short-link yang diterima.
 */
function parseTikTokUrl(raw) {
  if (typeof raw !== 'string') return null;
  const s = raw.trim();
  if (!s || s.length > 300 || /[\s\u0000-\u001f]/.test(s)) return null;
  let u;
  try { u = new URL(/^https?:\/\//i.test(s) ? s : 'https://' + s); } catch { return null; }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
  if (u.username || u.password || u.port) return null;
  const host = u.hostname.toLowerCase();
  const path = u.pathname.replace(/\/+$/, '');
  if (MAIN_HOSTS.has(host)) {
    if (/^\/@[\w.\-]{1,64}\/video\/\d{8,25}$/.test(path)) return `https://www.tiktok.com${path}`;
    if (/^\/t\/[\w\-]{4,20}$/.test(path)) return `https://www.tiktok.com${path}`;
    return null;
  }
  if (SHORT_HOSTS.has(host) && /^\/[\w\-]{4,20}$/.test(path)) return `https://${host}${path}/`;
  return null;
}

/* ---------------- Rate limit ---------------- */
/* Memori per-instance (best-effort di serverless). Jika Upstash diisi, dipakai sebagai penghitung bersama. */
const mem = new Map();
function clientIp(req) {
  const xf = req.headers['x-forwarded-for'];
  const ip = (Array.isArray(xf) ? xf[0] : xf || '').split(',')[0].trim() || req.headers['x-real-ip'] || (req.socket && req.socket.remoteAddress) || 'unknown';
  return String(ip).slice(0, 64);
}
async function rateLimited(ip, cfg) {
  if (cfg.upstashUrl && cfg.upstashToken) {
    try {
      const key = `tt:${ip}`;
      const r = await timedFetch(`${cfg.upstashUrl}/pipeline`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${cfg.upstashToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify([['INCR', key], ['EXPIRE', key, String(cfg.rateWindow), 'NX']]),
      }, 2500);
      if (r.ok) { const j = await r.json(); return Number(j[0] && j[0].result) > cfg.rateMax; }
    } catch { /* jatuh ke memori */ }
  }
  const now = Date.now();
  if (mem.size > 5000) for (const [k, v] of mem) if (v.reset <= now) mem.delete(k);
  let e = mem.get(ip);
  if (!e || e.reset <= now) { e = { n: 0, reset: now + cfg.rateWindow * 1000 }; mem.set(ip, e); }
  return ++e.n > cfg.rateMax;
}

/* ---------------- Fetch dengan timeout, tanpa mengikuti redirect ---------------- */
async function timedFetch(url, opts = {}, ms = TIMEOUT_MS) {
  const ac = new AbortController();
  const t = setTimeout(() => ac.abort(), ms);
  try { return await fetch(url, { ...opts, redirect: 'error', signal: ac.signal }); }
  catch (e) { if (e && e.name === 'AbortError') throw new ApiError('timeout'); throw e; }
  finally { clearTimeout(t); }
}

/* ---------------- Metadata resmi: oEmbed TikTok ---------------- */
async function fetchOEmbed(url) {
  try {
    const r = await timedFetch(`${OEMBED_ENDPOINT}?url=${encodeURIComponent(url)}`, { headers: { Accept: 'application/json' } }, OEMBED_TIMEOUT_MS);
    if (!r.ok) return null;
    const j = await r.json();
    return {
      title: typeof j.title === 'string' ? j.title : '',
      author: typeof j.author_name === 'string' ? j.author_name : '',
      authorUrl: safeHttps(j.author_url),
      thumbnail: safeHttps(j.thumbnail_url),
    };
  } catch { return null; }
}
function safeHttps(v) {
  if (typeof v !== 'string') return '';
  try { const u = new URL(v); return u.protocol === 'https:' ? u.href : ''; } catch { return ''; }
}

/* ---------------- Adapter penyedia ---------------- */
const PROVIDERS = {
  async socialkit(url, cfg) {
    if (!cfg.apiKey) throw new ApiError('not_configured');
    let r;
    try {
      r = await timedFetch(SOCIALKIT_ENDPOINT, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json', 'x-access-key': cfg.apiKey },
        body: JSON.stringify({ url, format: 'mp4', quality: cfg.quality }),
      });
    } catch (e) {
      if (e instanceof ApiError) throw e;
      throw new ApiError('provider_down');
    }
    let j = null;
    try { j = await r.json(); } catch { /* bukan JSON */ }
    const em = j && (typeof j.error === 'string' ? j.error : j.error && j.error.message);
    const msg = String((j && j.message) || em || '');
    if (!r.ok || !j || j.success === false) {
      if (r.status === 401 || r.status === 403) {
        if (/private|privat/i.test(msg)) throw new ApiError('private_video');
        console.error('[tiktok] provider auth ditolak (cek API key)'); throw new ApiError('provider_down');
      }
      if (r.status === 402) throw new ApiError('provider_quota');
      if (r.status === 429) throw new ApiError('provider_quota');
      if (/private|privat/i.test(msg)) throw new ApiError('private_video');
      if (/too large|size|30\s?mb|file.*large/i.test(msg)) throw new ApiError('too_large');
      if (/not found|unavailable|removed|deleted|invalid video|does not exist/i.test(msg) || r.status === 404 || r.status === 400 || r.status === 422) throw new ApiError('unavailable');
      throw new ApiError('provider_down');
    }
    const d = j.data || {};
    const dl = safeHttps(d.downloadUrl);
    if (!dl) throw new ApiError('provider_down');
    return {
      downloadUrl: dl,
      title: typeof d.title === 'string' ? d.title : '',
      thumbnail: safeHttps(d.thumbnail),
      durationSeconds: Number.isFinite(+d.durationSeconds) ? +d.durationSeconds : null,
      sizeMB: typeof d.fileSizeMB === 'string' || typeof d.fileSizeMB === 'number' ? String(d.fileSizeMB) : '',
      expiresIn: typeof d.expiresIn === 'string' ? d.expiresIn : '',
    };
  },
};

/* ---------------- Handler ---------------- */
function send(res, status, body) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.end(JSON.stringify(body));
}
function fail(res, code, extra) {
  const [status, message] = ERRORS[code] || ERRORS.internal;
  if (code === 'method_not_allowed') res.setHeader('Allow', 'POST');
  send(res, status, { ok: false, error: { code, message, ...(extra || {}) } });
}
function readBody(req) {
  if (req.body && typeof req.body === 'object') return Promise.resolve(req.body);
  if (typeof req.body === 'string') { try { return Promise.resolve(JSON.parse(req.body)); } catch { return Promise.resolve(null); } }
  return new Promise(resolve => {
    let s = ''; let big = false;
    req.on('data', c => { s += c; if (s.length > 4096) { big = true; req.destroy(); } });
    req.on('end', () => { if (big) return resolve(null); try { resolve(JSON.parse(s)); } catch { resolve(null); } });
    req.on('error', () => resolve(null));
  });
}

async function handler(req, res) {
  try {
    if (req.method !== 'POST') return fail(res, 'method_not_allowed');

    /* CORS: hanya same-origin. Tidak ada header Access-Control-Allow-*; request lintas-origin ditolak. */
    const origin = req.headers.origin;
    if (origin) {
      let oh = ''; try { oh = new URL(origin).host; } catch { /* kosong */ }
      if (oh !== req.headers.host) return fail(res, 'forbidden_origin');
    }

    const cfg = CFG();
    if (await rateLimited(clientIp(req), cfg)) {
      res.setHeader('Retry-After', String(cfg.rateWindow));
      return fail(res, 'rate_limited');
    }

    const body = await readBody(req);
    const url = parseTikTokUrl(body && body.url);
    if (!url) return fail(res, 'invalid_url');

    const provider = PROVIDERS[cfg.provider];
    if (!provider) return fail(res, 'not_configured');

    const [meta, dl] = await Promise.all([fetchOEmbed(url), provider(url, cfg)]);

    return send(res, 200, {
      ok: true,
      data: {
        title: (meta && meta.title) || dl.title || '',
        author: (meta && meta.author) || '',
        authorUrl: (meta && meta.authorUrl) || '',
        thumbnail: (meta && meta.thumbnail) || dl.thumbnail || '',
        durationSeconds: dl.durationSeconds,
        sizeMB: dl.sizeMB,
        expiresIn: dl.expiresIn,
        downloadUrl: dl.downloadUrl,
      },
    });
  } catch (e) {
    if (e instanceof ApiError) return fail(res, e.code);
    console.error('[tiktok] error tak terduga:', e && e.message);
    return fail(res, 'internal');
  }
}

module.exports = handler;
module.exports._test = { parseTikTokUrl, mem, CFG };
