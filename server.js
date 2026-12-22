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

fs.mkdirSync(path.join(DATA_DIR, 'files'), { recursive: true });
const DB_PATH = path.join(DATA_DIR, 'db.json');
let db = { tracks: [] };
try { db = JSON.parse(fs.readFileSync(DB_PATH, 'utf8')); } catch {}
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

function parseTitleArtist(audio, fileName) {
  let title = audio?.title || '';
  let artist = audio?.performer || '';
  const base = (fileName || '').replace(/\.[a-z0-9]+$/i, '');
  if (!title && base.includes(' - ')) {
    const [a, ...rest] = base.split(' - ');
    artist = artist || a.trim(); title = rest.join(' - ').trim();
  }
  return { title: title || base || 'Без назви', artist: artist || 'Невідомий артист' };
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
    db.tracks.push({
      id, userId, title, artist, file: rel, cover,
      duration: msg.audio?.duration || 0, plays: 0, addedAt: Date.now(),
    });
    saveDb();
    const kb = PUBLIC_URL.startsWith('https://')
      ? { inline_keyboard: [[{ text: 'Слухати в STIKR', web_app: { url: PUBLIC_URL } }]] } : undefined;
    await tg('sendMessage', { chat_id: chatId, text: `Додав у колекцію: ${artist} — ${title}`, reply_markup: kb });
  } catch (e) {
    console.error('add track failed', e);
    await tg('sendMessage', { chat_id: chatId, text: 'Не вдалося додати трек. Спробуй ще раз або інший файл.' }).catch(() => {});
  }
}

// ---------- Polling (якщо не налаштовано webhook) ----------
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

// ---------- Валідація initData Mini App ----------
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

// Підписані посилання на аудіо/обкладинку (щоб <audio> не потребував заголовків)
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
    req.on('end', () => resolve(data));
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
  try {
    if (url.pathname === '/health') return sendJson(res, 200, { ok: true, bot: !!BOT_TOKEN, tracks: db.tracks.length });

    if (url.pathname === '/webhook' && req.method === 'POST') {
      if (WEBHOOK_SECRET && req.headers['x-telegram-bot-api-secret-token'] !== WEBHOOK_SECRET) {
        return sendJson(res, 403, { ok: false });
      }
      const update = JSON.parse(await readBody(req) || '{}');
      if (update.message) handleMessage(update.message).catch(e => console.error(e));
      return sendJson(res, 200, { ok: true });
    }

    if (url.pathname === '/api/tracks' && req.method === 'GET') {
      const user = validateInitData(req.headers['x-init-data'] || '');
      if (!user) return sendJson(res, 401, { error: 'unauthorized' });
      const tracks = db.tracks.filter(t => t.userId === user.id)
        .sort((a, b) => b.addedAt - a.addedAt)
        .map(t => ({
          id: t.id, title: t.title, artist: t.artist, duration: t.duration, plays: t.plays,
          audioUrl: signUrl('audio', t.id),
          coverUrl: t.cover ? signUrl('cover', t.id) : null,
        }));
      return sendJson(res, 200, { user: { id: user.id, name: user.first_name || '' }, tracks });
    }

    const playMatch = /^\/api\/tracks\/([\w-]+)\/play$/.exec(url.pathname);
    if (playMatch && req.method === 'POST') {
      const user = validateInitData(req.headers['x-init-data'] || '');
      if (!user) return sendJson(res, 401, { error: 'unauthorized' });
      const t = db.tracks.find(x => x.id === playMatch[1] && x.userId === user.id);
      if (!t) return sendJson(res, 404, { error: 'not found' });
      t.plays += 1; saveDb();
      return sendJson(res, 200, { plays: t.plays });
    }

    const delMatch = /^\/api\/tracks\/([\w-]+)$/.exec(url.pathname);
    if (delMatch && req.method === 'DELETE') {
      const user = validateInitData(req.headers['x-init-data'] || '');
      if (!user) return sendJson(res, 401, { error: 'unauthorized' });
      const i = db.tracks.findIndex(x => x.id === delMatch[1] && x.userId === user.id);
      if (i < 0) return sendJson(res, 404, { error: 'not found' });
      const [t] = db.tracks.splice(i, 1); saveDb();
      for (const f of [t.file, t.cover]) if (f) fs.rm(path.join(DATA_DIR, f), { force: true }, () => {});
      return sendJson(res, 200, { ok: true });
    }

    const fileMatch = /^\/api\/(audio|cover)\/([\w-]+)$/.exec(url.pathname);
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
    const file = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
    const full = path.join(ROOT, 'public', file);
    if (!full.startsWith(path.join(ROOT, 'public')) || !fs.existsSync(full) || fs.statSync(full).isDirectory()) {
      return sendJson(res, 404, { error: 'not found' });
    }
    const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.svg': 'image/svg+xml' };
    res.writeHead(200, { 'content-type': types[path.extname(full)] || 'application/octet-stream' });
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
