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
      if (!tr) { // запасний безкоштовний перекладач, коли MyMemory вперся в денний ліміт
        const g = await fetchJson(`https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=${lang}&dt=t&q=${encodeURIComponent(text.slice(0, 480))}`, 12000);
        tr = Array.isArray(g?.[0]) ? g[0].map(seg => seg?.[0] || '').join('') : '';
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
  const artists = [...new Set(mine.map(t => t.artist).filter(a => a && !/невідомий|unknown/i.test(a)))].slice(0, 5);
  const out = [], seen = new Set();
  for (const artist of artists) {
    const term = encodeURIComponent(artist);
    const j = await fetchJson(`https://itunes.apple.com/search?term=${term}&entity=song&limit=25`);
    for (const r of j?.results || []) {
      if (!r.trackName || !r.artistName) continue;
      const key = norm(r.artistName) + '|' + norm(r.trackName);
      if (have.has(key) || seen.has(key)) continue;
      seen.add(key);
      out.push({ title: r.trackName, artist: r.artistName, album: r.collectionName || '', because: artist });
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

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const p = url.pathname;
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

    // Статика Mini App
    const file = p === '/' ? 'index.html' : p.slice(1);
    const full = path.join(ROOT, 'public', file);
    if (!full.startsWith(path.join(ROOT, 'public')) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) {
      return sendJson(res, 404, { error: 'not found' });
    }
    const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.svg': 'image/svg+xml' };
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
