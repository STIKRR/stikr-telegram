// STIKR — Telegram Mini App + бот. Один процес, нуль залежностей (Node >= 18).
// Токен тільки з env BOT_TOKEN. Дані й аудіофайли — локально в DATA_DIR.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 3000);
const BOT_TOKEN = process.env.BOT_TOKEN || '';
const PUBLIC_URL = (process.env.PUBLIC_URL || '').replace(/\/$/, '');
const DATA_DIR = process.env.DATA_DIR || path.join(ROOT, 'data');
const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET || '';
const DEV_MODE = !BOT_TOKEN && process.env.NODE_ENV !== 'production';
const MAX_FILE = 20 * 1024 * 1024; // ліміт Bot API getFile
const UA = 'STIKR/1.0 (telegram mini app)';

fs.mkdirSync(path.join(DATA_DIR, 'files'), { recursive: true });
const DB_PATH = path.join(DATA_DIR, 'db.json');
let db = { tracks: [], playlists: [], notes: [], wishlist: [] };
try { db = { ...db, ...JSON.parse(fs.readFileSync(DB_PATH, 'utf8')) }; } catch {}
db.tracks ||= []; db.playlists ||= []; db.notes ||= []; db.wishlist ||= [];

// Сумісність зі старими треками на Render: додаємо нові поля з дефолтами.
function normalizeTrack(t) {
  t.plays ??= 0; t.duration ??= 0; t.addedAt ??= Date.now();
  t.favourite ??= false; t.demo ??= false;
  t.energy ??= estimateEnergy(t); t.mood ??= moodOf(t.energy);
  t.playEvents ??= []; t.lastPlayedAt ??= null;
  t.lyrics ??= null; t.translations ??= {};
  t.coverRemote ??= null; t.album ??= ''; t.genre ??= '';
  t.enrichedAt ??= null;
  return t;
}
function estimateEnergy(t) {
  const s = `${t.artist} ${t.title}`.toLowerCase();
  let h = 0; for (const c of s) h = (h * 31 + c.charCodeAt(0)) % 100;
  return 25 + (h % 65); // 25..89, детермінована оцінка, правиться вручну
}
function moodOf(e) { return e < 40 ? 'спокійний' : e < 65 ? 'теплий' : e < 82 ? 'драйвовий' : 'вибуховий'; }
db.tracks.forEach(normalizeTrack);

function saveDb() {
  const tmp = DB_PATH + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(db, null, 2));
  fs.renameSync(tmp, DB_PATH);
}

// ---------- Telegram Bot API ----------
async function tg(method, body) {
  const r = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/${method}`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body || {}),
  });
  const j = await r.json();
  if (!j.ok) throw new Error(`${method}: ${j.description || r.status}`);
  return j.result;
}

async function downloadTelegramFile(fileId, destPath) {
  const f = await tg('getFile', { file_id: fileId });
  const r = await fetch(`https://api.telegram.org/file/bot${BOT_TOKEN}/${f.file_path}`);
  if (!r.ok) throw new Error(`download failed: ${r.status}`);
  fs.writeFileSync(destPath, Buffer.from(await r.arrayBuffer()));
  return f.file_path;
}

function splitArtistTitle(title, artist) {
  const bad = !artist || /невідомий|unknown/i.test(artist);
  const m = /^(.+?)\s*[—–-]\s*(.+)$/.exec(title || '');
  if (m && (bad || title.includes(' — ') || title.includes(' – '))) {
    return { artist: m[1].trim(), title: m[2].trim() };
  }
  return { title, artist };
}
function parseTitleArtist(audio, fileName) {
  let title = audio?.title || '';
  let artist = audio?.performer || '';
  const base = (fileName || '').replace(/\.[a-z0-9]+$/i, '').replace(/_/g, ' ');
  if (!title) title = base;
  const s = splitArtistTitle(title, artist);
  return { title: s.title || 'Без назви', artist: s.artist || 'Невідомий артист' };
}

async function handleMessage(msg) {
  const chatId = msg.chat.id;
  const userId = msg.from?.id;
  const audio = msg.audio || (msg.document && /^audio\//.test(msg.document.mime_type || '') ? msg.document : null);

  if (msg.text && msg.text.startsWith('/start')) {
    const kb = PUBLIC_URL.startsWith('https://')
      ? { inline_keyboard: [[{ text: 'Відкрити STIKR', web_app: { url: PUBLIC_URL } }]] }
      : undefined;
    await tg('sendMessage', {
      chat_id: chatId,
      text: 'STIKR — твоя музика з Telegram у красивому плеєрі.\n\nПерешли мені будь-який трек з чату чи каналу — він зʼявиться у твоїй колекції наліпок. Слухай 100 разів — наліпка стане легендарною фольгою.',
      reply_markup: kb,
    });
    return;
  }
  if (!audio) {
    if (msg.text) await tg('sendMessage', { chat_id: chatId, text: 'Перешли мені аудіофайл — додам його у твою колекцію STIKR.' });
    return;
  }
  const size = audio.file_size || 0;
  if (size > MAX_FILE) {
    await tg('sendMessage', {
      chat_id: chatId,
      text: `Цей файл ${(size / 1048576).toFixed(1)} МБ — більше за ліміт Telegram для ботів (20 МБ), тому я не можу його скачати. Спробуй версію в MP3 або менший файл.`,
    });
    return;
  }
  try {
    const id = crypto.randomUUID();
    const ext = (audio.file_name?.match(/\.[a-z0-9]+$/i)?.[0] || '.mp3').toLowerCase();
    const rel = path.join('files', id + ext);
    await downloadTelegramFile(audio.file_id, path.join(DATA_DIR, rel));
    let cover = null;
    const thumb = msg.audio?.thumb || msg.audio?.thumbnail;
    if (thumb?.file_id) {
      try {
        cover = path.join('files', id + '-cover.jpg');
        await downloadTelegramFile(thumb.file_id, path.join(DATA_DIR, cover));
      } catch { cover = null; }
    }
    const { title, artist } = parseTitleArtist(msg.audio, audio.file_name);
    const track = normalizeTrack({
      id, userId, title, artist, file: rel, cover,
      duration: msg.audio?.duration || 0, plays: 0, addedAt: Date.now(),
    });
    db.tracks.push(track);
    saveDb();
    // Smart import: обкладинка + караоке з відкритих джерел, у фоні.
    enrichTrack(track).then(() => saveDb()).catch(e => console.error('enrich', e.message));
    const kb = PUBLIC_URL.startsWith('https://')
      ? { inline_keyboard: [[{ text: 'Слухати в STIKR', web_app: { url: PUBLIC_URL } }]] } : undefined;
    await tg('sendMessage', { chat_id: chatId, text: `Додав у колекцію: ${artist} — ${title}`, reply_markup: kb });
  } catch (e) {
    console.error('add track failed', e);
    await tg('sendMessage', { chat_id: chatId, text: 'Не вдалося додати трек. Спробуй ще раз або інший файл.' }).catch(() => {});
  }
}

// ---------- Polling ----------
async function poll() {
  let offset = 0;
  console.log('Bot polling started');
  for (;;) {
    try {
      const updates = await tg('getUpdates', { offset, timeout: 50, allowed_updates: ['message'] });
      for (const u of updates) {
        offset = u.update_id + 1;
        if (u.message) handleMessage(u.message).catch(e => console.error(e));
      }
    } catch (e) {
      console.error('poll error', e.message);
      await new Promise(r => setTimeout(r, 3000));
    }
  }
}

// ---------- Smart import: відкриті джерела ----------
const norm = s => (s || '').toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
  .replace(/\(.*?\)|\[.*?\]/g, '').replace(/[^a-z0-9а-яёіїєґ ]/gi, ' ').replace(/\s+/g, ' ').trim();
function confident(a, b) {
  const x = norm(a), y = norm(b);
  if (!x || !y) return false;
  return x === y || x.startsWith(y) || y.startsWith(x);
}
async function fetchJson(url, ms = 9000) {
  const ctl = new AbortController();
  const to = setTimeout(() => ctl.abort(), ms);
  try {
    const r = await fetch(url, { headers: { 'user-agent': UA, accept: 'application/json' }, signal: ctl.signal });
    if (!r.ok) return null;
    return await r.json();
  } catch { return null; } finally { clearTimeout(to); }
}

async function coverFromMusicBrainz(artist, title) {
  const q = encodeURIComponent(`recording:"${title}" AND artist:"${artist}"`);
  const j = await fetchJson(`https://musicbrainz.org/ws/2/recording/?query=${q}&fmt=json&limit=5`);
  for (const rec of j?.recordings || []) {
    const recArtist = rec['artist-credit']?.[0]?.name || '';
    if (!confident(rec.title, title) || !confident(recArtist, artist)) continue;
    for (const rel of rec.releases || []) {
      const ca = await fetchJson(`https://coverartarchive.org/release/${rel.id}`, 7000);
      const img = ca?.images?.find(i => i.front) || ca?.images?.[0];
      const url = img?.thumbnails?.['500'] || img?.thumbnails?.large || img?.image;
      if (url) return { cover: url, album: rel.title || '' };
    }
  }
  return null;
}
async function coverFromItunes(artist, title) {
  const term = encodeURIComponent(`${artist} ${title}`);
  const j = await fetchJson(`https://itunes.apple.com/search?term=${term}&entity=song&limit=8`);
  for (const r of j?.results || []) {
    if (confident(r.trackName, title) && confident(r.artistName, artist) && r.artworkUrl100) {
      return { cover: r.artworkUrl100.replace('100x100', '600x600'), album: r.collectionName || '', genre: r.primaryGenreName || '' };
    }
  }
  return null;
}
async function coverFromDeezer(artist, title) {
  const q = encodeURIComponent(`artist:"${artist}" track:"${title}"`);
  const j = await fetchJson(`https://api.deezer.com/search?q=${q}&limit=8`);
  for (const r of j?.data || []) {
    if (confident(r.title, title) && confident(r.artist?.name, artist)) {
      const url = r.album?.cover_xl || r.album?.cover_big || r.album?.cover_medium;
      if (url) return { cover: url, album: r.album?.title || '' };
    }
  }
  return null;
}
async function lyricsFromLrclib(artist, title, duration) {
  const variants = [title, title.replace(/\(.*?\)|\[.*?\]/g, '').trim()].filter(Boolean);
  for (const v of [...new Set(variants)]) {
    const p = new URLSearchParams({ artist_name: artist, track_name: v });
    if (duration) p.set('duration', String(Math.round(duration)));
    let j = await fetchJson(`https://lrclib.net/api/get?${p}`);
    if (!j?.syncedLyrics && !j?.plainLyrics) {
      const s = await fetchJson(`https://lrclib.net/api/search?${new URLSearchParams({ artist_name: artist, track_name: v })}`);
      j = (Array.isArray(s) ? s : []).find(x =>
        confident(x.trackName, title) && confident(x.artistName, artist) && (x.syncedLyrics || x.plainLyrics));
    }
    if (j && (j.syncedLyrics || j.plainLyrics)) {
      return { synced: j.syncedLyrics || '', plain: j.plainLyrics || '', source: 'LRCLIB' };
    }
  }
  return null;
}

async function enrichTrack(t, force = false) {
  const s = splitArtistTitle(t.title, t.artist);
  t.title = s.title; t.artist = s.artist || t.artist;
  const found = { cover: false, lyrics: false };
  if (force || (!t.cover && !t.coverRemote)) {
    const c = await coverFromMusicBrainz(t.artist, t.title)
      || await coverFromItunes(t.artist, t.title)
      || await coverFromDeezer(t.artist, t.title);
    if (c) {
      t.coverRemote = c.cover; found.cover = true;
      if (c.album) t.album = c.album;
      if (c.genre) t.genre = c.genre;
    }
  } else found.cover = true;
  if (force || !t.lyrics) {
    const l = await lyricsFromLrclib(t.artist, t.title, t.duration);
    if (l) { t.lyrics = l; t.translations = {}; found.lyrics = true; }
  } else found.lyrics = true;
  t.enrichedAt = Date.now();
  return found;
}

function parseSynced(synced) {
  const lines = [];
  for (const raw of (synced || '').split('\n')) {
    const m = /\[(\d+):(\d+(?:\.\d+)?)\]\s*(.*)/.exec(raw);
    if (m) lines.push({ t: Number(m[1]) * 60 + Number(m[2]), text: m[3].trim() });
  }
  return lines.sort((a, b) => a.t - b.t);
}
async function translateLines(texts, lang) {
  const out = new Array(texts.length).fill('');
  let i = 0;
  async function worker() {
    while (i < texts.length) {
      const idx = i++;
      const text = texts[idx];
      if (!text) continue;
      const p = new URLSearchParams({ q: text.slice(0, 480), langpair: `autodetect|${lang}` });
      const j = await fetchJson(`https://api.mymemory.translated.net/get?${p}`, 12000);
      let tr = j?.responseData?.translatedText || '';
      if (/MYMEMORY WARNING/i.test(tr)) tr = '';
      if (!tr) { // запасні безкоштовні перекладачі, коли MyMemory вперся в денний ліміт
        const g = await fetchJson(`https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=${lang}&dt=t&q=${encodeURIComponent(text.slice(0, 480))}`, 12000);
        tr = Array.isArray(g?.[0]) ? g[0].map(seg => seg?.[0] || '').join('') : '';
      }
      if (!tr) {
        const l = await fetchJson(`https://lingva.ml/api/v1/auto/${lang}/${encodeURIComponent(text.slice(0, 480))}`, 12000);
        tr = l?.translation || '';
      }
      out[idx] = tr;
    }
  }
  await Promise.all([worker(), worker(), worker(), worker()]);
  return out;
}

// ---------- Рекомендації: тільки назва + артист ----------
async function recommendations(userId) {
  const mine = db.tracks.filter(t => t.userId === userId);
  const have = new Set(mine.map(t => norm(t.artist) + '|' + norm(t.title)));
  const artists = [...new Set(mine.map(t => t.artist).filter(a => a && !/невідомий|unknown/i.test(a)))];
  return recommendationsFor(artists, have);
}


// ---------- Публічні проксі для PWA (тільки відкриті метадані) ----------
const proxyCache = new Map(); // key -> {at, value}
const CACHE_TTL = 6 * 3600 * 1000;
function cacheGet(key) {
  const e = proxyCache.get(key);
  if (e && Date.now() - e.at < CACHE_TTL) return e.value;
  if (e) proxyCache.delete(key);
  return null;
}
function cacheSet(key, value) {
  if (proxyCache.size > 500) proxyCache.delete(proxyCache.keys().next().value);
  proxyCache.set(key, { at: Date.now(), value });
  return value;
}
const rateBuckets = new Map();
function rateOk(req, bucket, limit) {
  const ip = String(req.headers['x-forwarded-for'] || req.socket.remoteAddress || '?').split(',')[0].trim();
  const key = bucket + ':' + ip;
  const now = Date.now();
  const arr = (rateBuckets.get(key) || []).filter(ts => now - ts < 60000);
  if (arr.length >= limit) { rateBuckets.set(key, arr); return false; }
  arr.push(now); rateBuckets.set(key, arr);
  if (rateBuckets.size > 2000) rateBuckets.clear();
  return true;
}
async function enrichPublic(artist, title, duration) {
  const key = 'enrich:' + norm(artist) + '|' + norm(title);
  const hit = cacheGet(key);
  if (hit) return hit;
  const s = splitArtistTitle(title, artist);
  artist = s.artist || artist; title = s.title || title;
  const [c, l] = await Promise.all([
    (async () => await coverFromMusicBrainz(artist, title)
      || await coverFromItunes(artist, title)
      || await coverFromDeezer(artist, title))(),
    lyricsFromLrclib(artist, title, duration),
  ]);
  return cacheSet(key, {
    artist, title,
    coverUrl: c?.cover || null, album: c?.album || '', genre: c?.genre || '',
    lyrics: l ? { synced: l.synced, plain: l.plain, source: l.source } : null,
    syncedLyrics: l?.synced || '', plainLyrics: l?.plain || '',
  });
}
async function recommendationsFor(artists, have) {
  const out = [], seen = new Set();
  for (const artist of artists.slice(0, 5)) {
    const key = 'recs:' + norm(artist);
    let items = cacheGet(key);
    if (!items) {
      items = [];
      const j = await fetchJson(`https://itunes.apple.com/search?term=${encodeURIComponent(artist)}&entity=song&limit=25`);
      for (const r of j?.results || []) {
        if (r.trackName && r.artistName) items.push({ title: r.trackName, artist: r.artistName, album: r.collectionName || '', because: artist });
      }
      if (!items.length) { // запасний шлях через MusicBrainz
        const q = encodeURIComponent(`artist:"${artist}"`);
        const mb = await fetchJson(`https://musicbrainz.org/ws/2/recording/?query=${q}&fmt=json&limit=15`);
        for (const rec of mb?.recordings || []) {
          const a = rec['artist-credit']?.[0]?.name;
          if (rec.title && a) items.push({ title: rec.title, artist: a, album: rec.releases?.[0]?.title || '', because: artist });
        }
      }
      cacheSet(key, items);
    }
    for (const it of items) {
      const k = norm(it.artist) + '|' + norm(it.title);
      if (have.has(k) || seen.has(k)) continue;
      seen.add(k); out.push(it);
      if (out.length >= 24) return out;
    }
  }
  return out;
}

// ---------- Валідація initData ----------
function validateInitData(initData) {
  if (DEV_MODE) return { id: 1, first_name: 'Dev' };
  if (!initData || !BOT_TOKEN) return null;
  const params = new URLSearchParams(initData);
  const hash = params.get('hash');
  if (!hash) return null;
  params.delete('hash');
  const pairs = [...params.entries()].map(([k, v]) => `${k}=${v}`).sort().join('\n');
  const secret = crypto.createHmac('sha256', 'WebAppData').update(BOT_TOKEN).digest();
  const calc = crypto.createHmac('sha256', secret).update(pairs).digest('hex');
  if (hash.length !== calc.length || !crypto.timingSafeEqual(Buffer.from(calc), Buffer.from(hash))) return null;
  const authDate = Number(params.get('auth_date') || 0);
  if (Date.now() / 1000 - authDate > 86400) return null;
  try { return JSON.parse(params.get('user') || 'null'); } catch { return null; }
}

const SIGN_KEY = BOT_TOKEN || 'dev-only-key';
function signUrl(kind, trackId) {
  const exp = Math.floor(Date.now() / 1000) + 3600;
  const sig = crypto.createHmac('sha256', SIGN_KEY).update(`${kind}:${trackId}:${exp}`).digest('hex').slice(0, 32);
  return `/api/${kind}/${trackId}?exp=${exp}&sig=${sig}`;
}
function checkSig(kind, trackId, exp, sig) {
  if (!exp || !sig || Number(exp) < Date.now() / 1000) return false;
  const calc = crypto.createHmac('sha256', SIGN_KEY).update(`${kind}:${trackId}:${exp}`).digest('hex').slice(0, 32);
  return sig.length === calc.length && crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(calc));
}

function publicTrack(t) {
  return {
    id: t.id, title: t.title, artist: t.artist, duration: t.duration, plays: t.plays,
    addedAt: t.addedAt, favourite: !!t.favourite, demo: !!t.demo,
    energy: t.energy, mood: t.mood, album: t.album || '', genre: t.genre || '',
    lastPlayedAt: t.lastPlayedAt, playEvents: (t.playEvents || []).slice(-400),
    lyrics: t.lyrics, translations: t.translations || {},
    audioUrl: signUrl('audio', t.id),
    coverUrl: t.cover ? signUrl('cover', t.id) : (t.coverRemote || null),
  };
}
const ownTrack = (id, userId) => db.tracks.find(t => t.id === id && t.userId === userId);

// ---------- HTTP ----------
const MIME = { '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.ogg': 'audio/ogg', '.oga': 'audio/ogg', '.wav': 'audio/wav', '.flac': 'audio/flac', '.opus': 'audio/opus', '.jpg': 'image/jpeg' };
function sendJson(res, code, obj) {
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(obj));
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', c => { data += c; if (data.length > 1e6) req.destroy(); });
    req.on('end', () => { try { resolve(data ? JSON.parse(data) : {}); } catch { resolve({}); } });
    req.on('error', reject);
  });
}
function serveFile(req, res, filePath, contentType) {
  const stat = fs.statSync(filePath);
  const range = req.headers.range;
  if (range) {
    const m = /bytes=(\d*)-(\d*)/.exec(range);
    let start = m[1] ? Number(m[1]) : 0;
    let end = m[2] ? Number(m[2]) : stat.size - 1;
    end = Math.min(end, stat.size - 1);
    res.writeHead(206, {
      'content-type': contentType, 'accept-ranges': 'bytes',
      'content-range': `bytes ${start}-${end}/${stat.size}`,
      'content-length': end - start + 1,
    });
    fs.createReadStream(filePath, { start, end }).pipe(res);
  } else {
    res.writeHead(200, { 'content-type': contentType, 'accept-ranges': 'bytes', 'content-length': stat.size });
    fs.createReadStream(filePath).pipe(res);
  }
}


// PWA icons embedded (binary files cannot be pushed via GitHub connector)
const PWA_ICONS = {
  '/app/icon-192.png': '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',
  '/app/icon-512.png': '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',
  '/app/apple-touch-icon.png': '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',
};

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname;
  if (PWA_ICONS[p]) { const buf = Buffer.from(PWA_ICONS[p], 'base64'); res.writeHead(200, {'Content-Type':'image/png','Content-Length':buf.length,'Cache-Control':'public, max-age=86400'}); return res.end(buf); }
  try {
    if (p === '/health') return sendJson(res, 200, { ok: true, bot: !!BOT_TOKEN, tracks: db.tracks.length });

    if (p === '/webhook' && req.method === 'POST') {
      if (WEBHOOK_SECRET && req.headers['x-telegram-bot-api-secret-token'] !== WEBHOOK_SECRET) {
        return sendJson(res, 403, { ok: false });
      }
      const update = await readBody(req);
      if (update.message) handleMessage(update.message).catch(e => console.error(e));
      return sendJson(res, 200, { ok: true });
    }

    // Публічні проксі PWA: обкладинка/текст, рекомендації, переклад (без авторизації, тільки метадані)
    if (p === '/api/enrich' && req.method === 'GET') {
      if (!rateOk(req, 'enrich', 90)) return sendJson(res, 429, { error: 'rate limited' });
      const artist = String(url.searchParams.get('artist') || '').slice(0, 200);
      const title = String(url.searchParams.get('title') || '').slice(0, 200);
      const duration = Number(url.searchParams.get('duration')) || 0;
      if (!title) return sendJson(res, 400, { error: 'title required' });
      return sendJson(res, 200, await enrichPublic(artist, title, duration));
    }
    if (p === '/api/recs' && req.method === 'GET') {
      if (!rateOk(req, 'recs', 60)) return sendJson(res, 429, { error: 'rate limited' });
      const artists = String(url.searchParams.get('artists') || '').split('|').map(s => s.trim().slice(0, 120)).filter(Boolean);
      const have = new Set(String(url.searchParams.get('have') || '').split('|').filter(Boolean)
        .map(s => { const [a, t] = s.split('~'); return norm(a || '') + '|' + norm(t || ''); }));
      return sendJson(res, 200, { items: await recommendationsFor(artists, have) });
    }
    if (p === '/api/translate' && req.method === 'POST') {
      if (!rateOk(req, 'translate', 20)) return sendJson(res, 429, { error: 'rate limited' });
      const b = await readBody(req);
      if (!['uk', 'ru', 'es'].includes(b.lang)) return sendJson(res, 400, { error: 'bad lang' });
      const texts = (Array.isArray(b.texts) ? b.texts : []).slice(0, 120).map(s => String(s).slice(0, 480));
      if (!texts.some(Boolean)) return sendJson(res, 400, { error: 'no texts' });
      const key = 'tr:' + b.lang + ':' + crypto.createHash('sha1').update(texts.join('\n')).digest('hex');
      const hit = cacheGet(key);
      if (hit) return sendJson(res, 200, { lang: b.lang, lines: hit, cached: true });
      const lines = await translateLines(texts, b.lang);
      if (!lines.some(Boolean)) return sendJson(res, 502, { error: 'translate unavailable' });
      cacheSet(key, lines);
      return sendJson(res, 200, { lang: b.lang, lines, cached: false });
    }

    if (p.startsWith('/api/') && !/^\/api\/(audio|cover)\//.test(p)) {
      const user = validateInitData(req.headers['x-init-data'] || '');
      if (!user) return sendJson(res, 401, { error: 'unauthorized' });
      const uid = user.id;

      if ((p === '/api/state' || p === '/api/tracks') && req.method === 'GET') {
        const tracks = db.tracks.filter(t => t.userId === uid)
          .sort((a, b) => b.addedAt - a.addedAt).map(publicTrack);
        return sendJson(res, 200, {
          user: { id: uid, name: user.first_name || '' },
          tracks,
          playlists: db.playlists.filter(x => x.userId === uid),
          notes: db.notes.filter(x => x.userId === uid),
          wishlist: db.wishlist.filter(x => x.userId === uid),
        });
      }

      let m;
      if ((m = /^\/api\/tracks\/([\w-]+)\/play$/.exec(p)) && req.method === 'POST') {
        const t = ownTrack(m[1], uid);
        if (!t) return sendJson(res, 404, { error: 'not found' });
        t.plays += 1;
        t.lastPlayedAt = Date.now();
        t.playEvents = [...(t.playEvents || []), Date.now()].slice(-400);
        saveDb();
        return sendJson(res, 200, { plays: t.plays, lastPlayedAt: t.lastPlayedAt });
      }

      if ((m = /^\/api\/tracks\/([\w-]+)\/enrich$/.exec(p)) && req.method === 'POST') {
        const t = ownTrack(m[1], uid);
        if (!t) return sendJson(res, 404, { error: 'not found' });
        const found = await enrichTrack(t, true);
        saveDb();
        return sendJson(res, 200, { found, track: publicTrack(t) });
      }

      if ((m = /^\/api\/tracks\/([\w-]+)\/translate$/.exec(p)) && req.method === 'POST') {
        const t = ownTrack(m[1], uid);
        if (!t) return sendJson(res, 404, { error: 'not found' });
        const { lang } = await readBody(req);
        if (!['uk', 'ru', 'es'].includes(lang)) return sendJson(res, 400, { error: 'bad lang' });
        if (t.translations?.[lang]?.some(Boolean)) return sendJson(res, 200, { lang, lines: t.translations[lang], cached: true });
        const lines = parseSynced(t.lyrics?.synced);
        const texts = lines.length ? lines.map(l => l.text) : (t.lyrics?.plain || '').split('\n');
        if (!texts.some(Boolean)) return sendJson(res, 404, { error: 'no lyrics' });
        const translated = await translateLines(texts.slice(0, 120), lang);
        if (!translated.some(Boolean)) return sendJson(res, 502, { error: 'translate unavailable' });
        t.translations = { ...(t.translations || {}), [lang]: translated };
        saveDb();
        return sendJson(res, 200, { lang, lines: translated, cached: false });
      }

      if ((m = /^\/api\/tracks\/([\w-]+)$/.exec(p)) && req.method === 'PATCH') {
        const t = ownTrack(m[1], uid);
        if (!t) return sendJson(res, 404, { error: 'not found' });
        const b = await readBody(req);
        if (typeof b.title === 'string' && b.title.trim()) t.title = b.title.trim().slice(0, 200);
        if (typeof b.artist === 'string' && b.artist.trim()) t.artist = b.artist.trim().slice(0, 200);
        if (typeof b.favourite === 'boolean') t.favourite = b.favourite;
        if (typeof b.demo === 'boolean') t.demo = b.demo;
        if (Number.isFinite(b.energy)) { t.energy = Math.max(0, Math.min(100, Math.round(b.energy))); t.mood = moodOf(t.energy); }
        if (Number.isFinite(b.duration) && b.duration > 0) t.duration = Math.round(b.duration);
        saveDb();
        return sendJson(res, 200, { track: publicTrack(t) });
      }

      if ((m = /^\/api\/tracks\/([\w-]+)$/.exec(p)) && req.method === 'DELETE') {
        const i = db.tracks.findIndex(x => x.id === m[1] && x.userId === uid);
        if (i < 0) return sendJson(res, 404, { error: 'not found' });
        const [t] = db.tracks.splice(i, 1);
        db.notes = db.notes.filter(n => n.trackId !== t.id);
        db.playlists.forEach(pl => { pl.trackIds = pl.trackIds.filter(id => id !== t.id); });
        saveDb();
        for (const f of [t.file, t.cover]) if (f) fs.rm(path.join(DATA_DIR, f), { force: true }, () => {});
        return sendJson(res, 200, { ok: true });
      }

      // Плейлисти
      if (p === '/api/playlists' && req.method === 'POST') {
        const b = await readBody(req);
        const pl = { id: crypto.randomUUID(), userId: uid, name: String(b.name || 'Плейлист').slice(0, 80), trackIds: [], createdAt: Date.now() };
        db.playlists.push(pl); saveDb();
        return sendJson(res, 200, { playlist: pl });
      }
      if ((m = /^\/api\/playlists\/([\w-]+)$/.exec(p)) && (req.method === 'PATCH' || req.method === 'DELETE')) {
        const pl = db.playlists.find(x => x.id === m[1] && x.userId === uid);
        if (!pl) return sendJson(res, 404, { error: 'not found' });
        if (req.method === 'DELETE') {
          db.playlists = db.playlists.filter(x => x !== pl); saveDb();
          return sendJson(res, 200, { ok: true });
        }
        const b = await readBody(req);
        if (typeof b.name === 'string' && b.name.trim()) pl.name = b.name.trim().slice(0, 80);
        if (Array.isArray(b.trackIds)) {
          pl.trackIds = b.trackIds.filter(id => ownTrack(id, uid));
        }
        saveDb();
        return sendJson(res, 200, { playlist: pl });
      }

      // Нотатки музиканта
      if (p === '/api/notes' && req.method === 'POST') {
        const b = await readBody(req);
        if (!ownTrack(b.trackId, uid)) return sendJson(res, 404, { error: 'track not found' });
        const note = { id: crypto.randomUUID(), userId: uid, trackId: b.trackId, at: Math.max(0, Number(b.at) || 0), text: String(b.text || '').slice(0, 500), createdAt: Date.now() };
        db.notes.push(note); saveDb();
        return sendJson(res, 200, { note });
      }
      if ((m = /^\/api\/notes\/([\w-]+)$/.exec(p)) && (req.method === 'PATCH' || req.method === 'DELETE')) {
        const n = db.notes.find(x => x.id === m[1] && x.userId === uid);
        if (!n) return sendJson(res, 404, { error: 'not found' });
        if (req.method === 'DELETE') {
          db.notes = db.notes.filter(x => x !== n); saveDb();
          return sendJson(res, 200, { ok: true });
        }
        const b = await readBody(req);
        if (typeof b.text === 'string') n.text = b.text.slice(0, 500);
        if (Number.isFinite(b.at)) n.at = Math.max(0, b.at);
        saveDb();
        return sendJson(res, 200, { note: n });
      }

      // Вішліст рекомендацій
      if (p === '/api/wishlist' && req.method === 'POST') {
        const b = await readBody(req);
        const item = { id: crypto.randomUUID(), userId: uid, title: String(b.title || '').slice(0, 200), artist: String(b.artist || '').slice(0, 200), addedAt: Date.now() };
        if (!db.wishlist.some(w => w.userId === uid && norm(w.title) === norm(item.title) && norm(w.artist) === norm(item.artist))) {
          db.wishlist.push(item); saveDb();
        }
        return sendJson(res, 200, { item });
      }
      if ((m = /^\/api\/wishlist\/([\w-]+)$/.exec(p)) && req.method === 'DELETE') {
        db.wishlist = db.wishlist.filter(w => !(w.id === m[1] && w.userId === uid));
        saveDb();
        return sendJson(res, 200, { ok: true });
      }

      if (p === '/api/recommendations' && req.method === 'GET') {
        return sendJson(res, 200, { items: await recommendations(uid) });
      }

      return sendJson(res, 404, { error: 'not found' });
    }

    const fileMatch = /^\/api\/(audio|cover)\/([\w-]+)$/.exec(p);
    if (fileMatch && req.method === 'GET') {
      const [, kind, id] = fileMatch;
      if (!checkSig(kind, id, url.searchParams.get('exp'), url.searchParams.get('sig'))) {
        return sendJson(res, 403, { error: 'bad signature' });
      }
      const t = db.tracks.find(x => x.id === id);
      const rel = kind === 'audio' ? t?.file : t?.cover;
      if (!rel) return sendJson(res, 404, { error: 'not found' });
      const full = path.join(DATA_DIR, rel);
      if (!fs.existsSync(full)) return sendJson(res, 404, { error: 'file missing' });
      return serveFile(req, res, full, MIME[path.extname(full).toLowerCase()] || 'application/octet-stream');
    }

    // Статика Mini App + PWA (/app)
    const file = p === '/' ? 'index.html'
      : (p === '/app' || p === '/app/') ? 'app/index.html'
      : (p === '/demo' || p === '/demo/') ? 'demo/index.html'
      : p.slice(1);
    const full = path.join(ROOT, 'public', file);
    if (!full.startsWith(path.join(ROOT, 'public')) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) {
      return sendJson(res, 404, { error: 'not found' });
    }
    const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.svg': 'image/svg+xml', '.webmanifest': 'application/manifest+json' };
    res.writeHead(200, { 'content-type': types[path.extname(full)] || 'application/octet-stream', 'cache-control': 'no-cache' });
    fs.createReadStream(full).pipe(res);
  } catch (e) {
    console.error(e);
    sendJson(res, 500, { error: 'server error' });
  }
});

server.listen(PORT, '0.0.0.0', async () => {
  console.log(`STIKR listening on :${PORT}${DEV_MODE ? ' (DEV MODE: без токена, фейковий користувач)' : ''}`);
  if (BOT_TOKEN) {
    try {
      if (PUBLIC_URL.startsWith('https://')) {
        await tg('setChatMenuButton', {
          menu_button: { type: 'web_app', text: 'STIKR', web_app: { url: PUBLIC_URL } },
        }).catch(e => console.error('menu button:', e.message));
      }
      if (process.env.USE_WEBHOOK === '1' && PUBLIC_URL.startsWith('https://')) {
        await tg('setWebhook', { url: PUBLIC_URL + '/webhook', secret_token: WEBHOOK_SECRET || undefined, allowed_updates: ['message'] });
        console.log('Webhook set:', PUBLIC_URL + '/webhook');
      } else {
        await tg('deleteWebhook', {}).catch(() => {});
        poll();
      }
    } catch (e) { console.error('bot init failed', e.message); }
  } else {
    console.log('BOT_TOKEN не задано — бот вимкнено, працює тільки Mini App сторінка.');
  }
});
