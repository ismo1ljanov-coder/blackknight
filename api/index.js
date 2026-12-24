import { createHash, createHmac, timingSafeEqual, randomInt } from 'node:crypto';
const DB_URL = process.env.DATABASE_URL || '';
const DB_HOST = DB_URL ? new URL(DB_URL).hostname : '';
const ADMIN_KEY = process.env.ADMIN_KEY || '';
const CATS = ["O'quv jarayoni", 'Ustozlar bilan', 'Infratuzilma', 'Yotoqxona', 'Oshxona va bufet', 'Sport', 'Tadbirlar', 'Karyera va amaliyot', "Startap va g'oyalar", 'Hamkorlik va chegirma', 'Platforma (bot/sayt)', 'Huquq va adolat', 'Boshqa'];
const STATUSES = ['yangi', 'qabul', 'jarayonda', 'hal'];
const KINDS = ['muammo', 'savol', 'kerak', 'elon', 'post'];
const MARKET_CATS = ['Kitoblar', 'Darsliklar', 'Kanselyariya', 'Sport', 'Boshqa'];
const MARKET_COND = { yangi: 'Yangi', yaxshi: 'Yaxshi', ortacha: 'O‘rtacha' };
const MARKET_PHOTOS = 3;
const MARKET_HIDE_AT = 3;
const MARKET_REASONS = ['Taqiqlangan buyum', 'Firibgarlik', 'Noto‘g‘ri ma’lumot', 'Haqoratli', 'Boshqa'];
const priceText = (p) => (p === null || p === undefined ? 'Kelishiladi' : +p === 0 ? 'Bepul' : Number(p).toLocaleString('ru-RU').replace(/ /g, ' ') + ' so‘m');

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET,POST,PUT,PATCH,DELETE,OPTIONS',
  'access-control-allow-headers': 'content-type,x-admin-key,x-tg-init,x-uv-token',
};
const json = (data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json', ...CORS } });
const bad = (msg, status = 400) => json({ error: msg }, status);
// Neon SQL-over-HTTPS. Every statement is wrapped so rows come back as JSON.
const SQL_HOSTS = DB_HOST ? [DB_HOST.replace(/^[^.]+\./, 'api.'), DB_HOST] : [];
let sqlHost = null;
async function sqlFetch(host, body) {
  return fetch(`https://${host}/sql`, {
    method: 'POST',
    headers: { 'Neon-Connection-String': DB_URL, 'Neon-Raw-Text-Output': 'true', 'Neon-Array-Mode': 'true', 'content-type': 'application/json' },
    body,
  });
}
// Maintenance mode: while the database is unavailable (e.g. plan quota), the bot answers
// with a short notice instead of failing silently. Re-checked every 10 minutes.
let dbDownUntil = 0;
const dbDownErr = (e) => /quota|exceeded|db unreachable|fetch failed/i.test(String(e && e.message));
const notified = new Map();
async function maintenanceReply(upd) {
  const chan = CHANNEL.replace(/^@/, '').replace(/^https?:\/\/t\.me\//, '');
  const text = '🛠 <b>UniVoice hozir texnik yangilanishda.</b>\n\nPlatforma tez orada qaytadi — profilingiz, postlaringiz va ovozlaringiz saqlangan.';
  const kb = chan ? { inline_keyboard: [[{ text: '📣 Kanalga o‘tish', url: `https://t.me/${chan}` }]] } : undefined;
  const cb = upd.callback_query;
  if (cb) return tg('answerCallbackQuery', { callback_query_id: cb.id, text: 'Platforma texnik yangilanishda — tez orada qaytamiz.', show_alert: true }).catch(() => {});
  const msg = upd.message;
  if (!msg || !msg.chat || msg.chat.type !== 'private') return;
  const last = notified.get(msg.chat.id) || 0;
  if (Date.now() - last < 10 * 60000) return;
  notified.set(msg.chat.id, Date.now());
  await tg('sendMessage', { chat_id: msg.chat.id, text, parse_mode: 'HTML', reply_markup: kb, disable_web_page_preview: true }).catch(() => {});
}

async function q(text, params = []) {
  const body = JSON.stringify({ query: `WITH t AS (${text}) SELECT coalesce(json_agg(t),'[]')::text FROM t`, params });
  let res, lastErr;
  for (const host of sqlHost ? [sqlHost] : SQL_HOSTS) {
    try {
      res = await sqlFetch(host, body);
      if (res.status === 404 && !sqlHost) { res = null; continue; }
      sqlHost = host;
      break;
    } catch (e) { lastErr = e; res = null; }
  }
  if (!res) throw lastErr || new Error('db unreachable');
  const data = await res.json();
  if (!res.ok) { if (res.status === 402 || /quota/i.test(data.message || '')) dbDownUntil = Date.now() + 10 * 60000; throw new Error(data.message || 'db error'); }
  dbDownUntil = 0;
  const rows = JSON.parse(data.rows[0][0]);
  return { rows, rowCount: rows.length };
}
const str = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
const validUid = (u) => typeof u === 'string' && /^[a-zA-Z0-9_-]{3,64}$/.test(u);
const keyOk = (k) => { if (!ADMIN_KEY || typeof k !== 'string' || k.length !== ADMIN_KEY.length) return false; try { return timingSafeEqual(Buffer.from(k), Buffer.from(ADMIN_KEY)); } catch { return false; } };
const isAdmin = (req) => keyOk(req.headers.get('x-admin-key'));

async function userExists(uid) {
  const r = await q('SELECT 1 x FROM users WHERE id=$1', [uid]);
  return r.rowCount > 0;
}

// ---- Telegram
// Bot move (2026-12): env BOT_TOKEN is the OLD bot (@blackknightsp_bot). When settings 'bot_token' holds the new
// bot's token (kept only in the database, never in git), that bot becomes the main one and the old bot only
// points people to it. settings 'webapp_url' overrides the Mini App URL.
const OLD_TOKEN = process.env.BOT_TOKEN || '';
let BOT_TOKEN = OLD_TOKEN;
let WEBAPP_URL = process.env.WEBAPP_URL || '';
let BOT_USERNAME = 'blackknightsp_bot';
const hookSecret = (t) => (t ? createHash('sha256').update('bk-hook:' + t).digest('hex').slice(0, 48) : '');
let botsAt = 0;
async function loadBots() {
  if (Date.now() - botsAt < 60000) return;
  botsAt = Date.now();
  const rows = (await q("SELECT key, value FROM settings WHERE key IN ('bot_token','bot_username','webapp_url')").catch(() => ({ rows: [] }))).rows;
  const g = (k) => { const r = rows.find((x) => x.key === k); return r && r.value ? r.value.trim() : ''; };
  if (g('bot_token')) BOT_TOKEN = g('bot_token');
  if (g('bot_username')) BOT_USERNAME = g('bot_username');
  if (g('webapp_url')) WEBAPP_URL = g('webapp_url');
}
const moved = () => BOT_TOKEN !== OLD_TOKEN;
const SELF_URL = 'https://br-steep-haze-b9tabbet-api.compute.c-7.eu-central-1.aws.neon.tech';

// ---- Website login (univoice.uz): Telegram Login Widget → signed session token.
// The widget's hash uses sha256(bot token) as the key (Telegram spec); tokens last 30 days.
const SESSION_DAYS = 30;
const sessionKey = () => createHash('sha256').update('uv-session:' + (OLD_TOKEN || BOT_TOKEN)).digest();
function loginWidgetUser(d) {
  if (!BOT_TOKEN || !d || typeof d !== 'object' || !d.hash || !d.id) return null;
  const check = Object.keys(d).filter((k) => k !== 'hash' && d[k] !== undefined && d[k] !== null).sort().map((k) => `${k}=${d[k]}`).join('\n');
  const calc = createHmac('sha256', createHash('sha256').update(BOT_TOKEN).digest()).update(check).digest('hex');
  const hash = String(d.hash);
  if (calc.length !== hash.length || !timingSafeEqual(Buffer.from(calc), Buffer.from(hash))) return null;
  if (Date.now() / 1000 - Number(d.auth_date || 0) > 86400) return null;
  return { id: Number(d.id), first_name: d.first_name, last_name: d.last_name, username: d.username, photo_url: d.photo_url };
}
function makeSession(u) {
  const payload = Buffer.from(JSON.stringify({ id: u.id, u: u.username || null, p: u.photo_url || null, f: [u.first_name, u.last_name].filter(Boolean).join(' ').slice(0, 60), e: Math.floor(Date.now() / 1000) + SESSION_DAYS * 86400 })).toString('base64url');
  return payload + '.' + createHmac('sha256', sessionKey()).update(payload).digest('base64url');
}
function sessionUser(tok) {
  if (!BOT_TOKEN || typeof tok !== 'string' || tok.length > 1200) return null;
  const [payload, sig] = tok.split('.');
  if (!payload || !sig) return null;
  const calc = createHmac('sha256', sessionKey()).update(payload).digest('base64url');
  if (calc.length !== sig.length || !timingSafeEqual(Buffer.from(calc), Buffer.from(sig))) return null;
  try {
    const d = JSON.parse(Buffer.from(payload, 'base64url').toString());
    if (!d.id || d.e < Date.now() / 1000) return null;
    return { id: d.id, first_name: d.f || '', username: d.u || undefined, photo_url: d.p || undefined };
  } catch { return null; }
}

// Validates Telegram Mini App initData (HMAC per Telegram spec); returns the Telegram user or null.
function tgUser(initData) {
  return tgUserWith(initData, BOT_TOKEN) || (moved() ? tgUserWith(initData, OLD_TOKEN) : null);
}
function tgUserWith(initData, BOT_TOKEN) {
  if (!BOT_TOKEN || !initData) return null;
  try {
    const params = new URLSearchParams(initData);
    const hash = params.get('hash');
    if (!hash) return null;
    params.delete('hash');
    const check = [...params.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([k, v]) => `${k}=${v}`).join('\n');
    const secret = createHmac('sha256', 'WebAppData').update(BOT_TOKEN).digest();
    const calc = createHmac('sha256', secret).update(check).digest('hex');
    if (calc.length !== hash.length || !timingSafeEqual(Buffer.from(calc), Buffer.from(hash))) return null;
    const authDate = Number(params.get('auth_date') || 0);
    if (Date.now() / 1000 - authDate > 7 * 86400) return null;
    return JSON.parse(params.get('user') || 'null');
  } catch { return null; }
}

async function tg(method, payload, token) {
  const r = await fetch(`https://api.telegram.org/bot${token || BOT_TOKEN}/${method}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload),
  });
  return r.json();
}

const ANON_DAILY = 3, VIDEO_DAILY = 5, VIDEO_MAX_SEC = 60, VIDEO_MAX_BYTES = 20 * 1024 * 1024;
async function isBlocked(uid) { return !!(await q('SELECT 1 x FROM users WHERE id=$1 AND blocked', [uid]).catch(() => ({ rowCount: 0 }))).rowCount; }
// Telegram download paths live about an hour; keep them per isolate.
const tgPathCache = new Map();
async function tgFilePath(fid) {
  const c = tgPathCache.get(fid);
  if (c && Date.now() - c.at < 50 * 60000) return c.path;
  const r = await tg('getFile', { file_id: fid }).catch(() => null);
  const path = r && r.ok ? r.result.file_path : null;
  if (path) tgPathCache.set(fid, { path, at: Date.now() });
  return path;
}
const fileCache = new Map(); let fileCacheBytes = 0;
async function tgFileBytes(fid, path) {
  const c = fileCache.get(fid);
  if (c) { c.at = Date.now(); return c.buf; }
  const r = await fetch(`https://api.telegram.org/file/bot${BOT_TOKEN}/${path}`).catch(() => null);
  if (!r || !r.ok) return null;
  const buf = new Uint8Array(await r.arrayBuffer());
  fileCache.set(fid, { buf, at: Date.now() }); fileCacheBytes += buf.byteLength;
  while (fileCacheBytes > 400 * 1024 * 1024 && fileCache.size > 1) {
    let old = null; for (const [k, x] of fileCache) if (!old || x.at < old[1].at) old = [k, x];
    fileCache.delete(old[0]); fileCacheBytes -= old[1].buf.byteLength;
  }
  return buf;
}
const START_TEXT = `Assalomu alaykum! Bu — UniVoice, talabalar ijtimoiy tarmog‘i.

💬 Davra — yozing, kuzating, layk va repost qiling. #muammo ovoz to‘plasa, dekanatga yetkazamiz
📅 Tadbirlar, klublar va volontyorlik
💼 Karyera — sizga mos ish chiqsa, bot o‘zi xabar beradi

👇 Ilovani oching`;

const esc = (s) => String(s == null ? '' : s).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));

// Target answers a contact request; on accept the requester gets a link to the target.
// Contact link: a direct chat when the peer has a @username, otherwise a relay through the bot.
const dmLink = (peer) => (peer.username ? `https://t.me/${peer.username}` : `https://t.me/${BOT_USERNAME}?start=dm_${peer.id.slice(2)}`);
const firstName = (n) => String(n || 'Talaba').trim().split(/\s+/)[0];
async function canContact(a, b) {
  if (a === b) return false;
  // A marketplace "Olish" also opens a chat between that buyer and seller, both ways.
  const r = await q(`SELECT 1 x FROM users u WHERE u.id=$2 AND (u.contact='open' OR EXISTS (SELECT 1 FROM contact_requests c WHERE c.status='accepted'
    AND ((c.from_id=$1 AND c.to_id=$2) OR (c.from_id=$2 AND c.to_id=$1)))
    OR EXISTS (SELECT 1 FROM market_wants w WHERE (w.buyer_id=$1 AND w.seller_id=$2) OR (w.buyer_id=$2 AND w.seller_id=$1)))`, [a, b]);
  return r.rowCount > 0;
}
async function answerRequest(id, targetUid, accept) {
  const r = await q(`UPDATE contact_requests SET status=$1, answered_at=now() WHERE id=$2 AND to_id=$3 AND status='pending'
    RETURNING from_id, to_id`, [accept ? 'accepted' : 'declined', id, targetUid]);
  if (!r.rowCount) return { ok: false, error: 'So‘rov topilmadi yoki allaqachon javob berilgan' };
  if (accept) {
    // Both sides get each other's contact: an @username with a button, or a tappable profile link.
    const rows = (await q('SELECT id, name, username FROM users WHERE id = ANY($1)', [[r.rows[0].from_id, targetUid]])).rows;
    const by = (id) => rows.find((x) => x.id === id) || { id, name: 'Talaba' };
    // The contact itself lives in the app (Profil → Tanishlarim); the bot only tells both sides.
    const send = (toId, other, head) => {
      const first = firstName(other.name);
      const kb = [[{ text: `✉️ ${first}ga yozish`, url: dmLink(other) }]];
      if (WEBAPP_URL) kb.push([{ text: 'UniVoice’ni ochish', web_app: { url: WEBAPP_URL } }]);
      return tg('sendMessage', { chat_id: toId.slice(2), parse_mode: 'HTML',
        text: `${head}\n\nPastdagi tugma orqali yozishingiz mumkin. Kontakt ilovada Profil → «Tanishlarim» bo‘limida ham turadi.`,
        reply_markup: { inline_keyboard: kb } }).catch(() => {});
    };
    const from = by(r.rows[0].from_id), to = by(targetUid);
    await send(from.id, to, `✅ <b>${esc(to.name)}</b> tanishish so‘rovingizni qabul qildi.`);
    await send(to.id, from, `🤝 Siz <b>${esc(from.name)}</b> bilan tanishdingiz.`);
  }
  return { ok: true, accepted: accept };
}

// The club channel; settings 'channel' overrides the env value so a rename needs no redeploy.
let CHANNEL = '';
let channelAt = 0;
async function loadChannel() {
  if (Date.now() - channelAt < 60000) return;
  channelAt = Date.now();
  const r = (await q("SELECT value FROM settings WHERE key='channel'").catch(() => ({ rows: [] }))).rows[0];
  CHANNEL = r && r.value ? r.value.trim() : '';
}
const KNIGHT_LIMIT = 229;
const MILESTONES = [5, 10, 25, 50, 100, 200];
// Problem ladder: 15 votes → "Ko‘rib chiqilmoqda" (team answers within 24h), 100 votes → taken to the dekanat.
const REVIEW_AT = 15;
const DEKANAT_AT = 100;
const TITLE_MIN = 10;
const PROBLEM_PHOTOS = 3;
const LEVELS = [{ name: 'Boshlovchi', min: 0 }, { name: 'Faol', min: 100 }, { name: 'Lider', min: 300 }];
const notify = (uid, text) => (uid && uid.startsWith('tg') ? tg('sendMessage', { chat_id: uid.slice(2), text, parse_mode: 'HTML', reply_markup: openKb() }).catch(() => {}) : null);

// Points: 10 per post, 2 per vote from someone else, 15 per invited friend who opened the app, 5 per club event attended.
async function scoreOf(uid) {
  const r = await q(`SELECT
    (SELECT count(*) FROM problems WHERE author_id=$1)::int posts,
    (SELECT count(*) FROM votes v JOIN problems p ON p.id=v.problem_id WHERE p.author_id=$1 AND v.user_id<>$1)::int votes_recv,
    (SELECT count(*) FROM referrals r JOIN users u ON u.id=r.user_id WHERE r.referrer_id=$1 AND r.credited)::int invites,
    (SELECT count(*) FROM referrals r JOIN users u ON u.id=r.user_id WHERE r.referrer_id=$1 AND NOT r.credited)::int invites_pending,
    (SELECT count(*) FROM club_attendance a WHERE a.user_id=$1)::int club_visits`, [uid]);
  const s = r.rows[0];
  const points = s.posts * 10 + s.votes_recv * 2 + s.invites * 15 + s.club_visits * CLUB_ATT_POINTS;
  let li = 0; LEVELS.forEach((l, i) => { if (points >= l.min) li = i; });
  const next = LEVELS[li + 1] || null;
  return { ...s, points, level: LEVELS[li].name, level_index: li, next_level: next ? next.name : null, next_at: next ? next.min : null, prev_at: LEVELS[li].min };
}

async function isSubscribed(uid) {
  if (!CHANNEL) return true;
  const r = await tg('getChatMember', { chat_id: CHANNEL, user_id: uid.slice(2) }).catch((e) => ({ ok: false, description: 'network: ' + e.message }));
  // Keep the last Telegram answer that was not a plain "member" so a broken check can be diagnosed from the database.
  if (!(r && r.ok && r.result.status === 'member')) await q("INSERT INTO settings (key,value) VALUES ('sub_check_last',$1) ON CONFLICT (key) DO UPDATE SET value=$1, updated_at=now() RETURNING 1 x",
    [JSON.stringify({ uid, channel: CHANNEL, r: r && (r.ok ? { status: r.result.status } : { code: r.error_code, d: r.description }) })]).catch(() => {});
  return !!(r && r.ok && ['member', 'administrator', 'creator', 'restricted'].includes(r.result.status));
}
// A Knight (♞): either holds the badge (subscription was verified when it was given) or passes the live check now.
async function isKnight(u) { return !!(u && profileFilled(u) && (u.knight_no || (await isSubscribed(u.id)))); }

// First Knight badge: the first KNIGHT_LIMIT authors whose post earned a vote from someone else.
// Badge rule: a filled profile (major + course year, or major + an interest or skill) and a channel subscription.
const profileFilled = (u) => !!(u && u.major && u.major.trim() && (String(u.year || '').trim() || (u.interests || []).length || (u.teach || '').trim() || (u.learn || '').trim()));
// SQL twin of profileFilled, for segment queries over the users table aliased "u".
const FILLED_SQL = `(coalesce(u.major,'')<>'' AND (coalesce(u.year,'')<>'' OR cardinality(u.interests)>0 OR coalesce(u.teach,'')<>'' OR coalesce(u.learn,'')<>''))`;
async function tryAwardKnight(uid) {
  if (!uid || !uid.startsWith('tg')) return 'no-tg';
  const u = await q('SELECT knight_no, major, year, interests, teach, learn FROM users WHERE id=$1', [uid]);
  if (!u.rowCount) return 'no-user';
  if (u.rows[0].knight_no) return 'has';
  if (!profileFilled(u.rows[0])) return 'incomplete';
  if ((await q('SELECT count(*)::int n FROM users WHERE knight_no IS NOT NULL')).rows[0].n >= KNIGHT_LIMIT) return 'full';
  if (!(await isSubscribed(uid))) return 'not-subscribed';
  try {
    const r = await q(`UPDATE users SET knight_no=(SELECT coalesce(max(knight_no),0)+1 FROM users)
      WHERE id=$1 AND knight_no IS NULL AND (SELECT count(*) FROM users WHERE knight_no IS NOT NULL) < ${KNIGHT_LIMIT}
      RETURNING knight_no`, [uid]);
    if (!r.rowCount) return 'full';
    const award = `✦ <b>Tabriklaymiz!</b> Siz UniVoice'ning <b>Asoschi a’zosi #${r.rows[0].knight_no}</b> bo‘ldingiz (${KNIGHT_LIMIT} tadan).\n\nOltin ✓ belgi endi profilingiz va postlaringizda ko‘rinadi.`;
    // Ritsars may apply to the team: fold the vacancy hint into the same message (no separate promo).
    const vac = (await vacState().catch(() => 'off')) === 'on' ? await vacOpen().catch(() => []) : [];
    if (vac.length && WEBAPP_URL) {
      const t = await tg('sendMessage', { chat_id: uid.slice(2), parse_mode: 'HTML',
        text: award + `\n\n🎖 Endi jamoaga ariza bera olasiz: ${vac.length} ta o‘rin ochiq.`,
        reply_markup: { inline_keyboard: [[{ text: '◆ Jamoa — ariza berish', web_app: { url: WEBAPP_URL.replace(/[?#].*$/, '') + '?open=jamoa' } }], [{ text: 'UniVoice’ni ochish', web_app: { url: WEBAPP_URL } }]] } }).catch(() => null);
      if (t && t.ok) await q('INSERT INTO reminders (user_id, kind, ok) VALUES ($1,$2,true) ON CONFLICT DO NOTHING RETURNING 1 x', [uid, VAC_KIND]).catch(() => {});
      else await notify(uid, award);
    } else await notify(uid, award);
    return 'awarded';
  } catch { return 'retry'; /* two awards raced for the same number; the next visit retries */ }
}

// Volunteer ladder: hours of service logged by the team, separate from the points ladder.
const VLEVELS = [{ name: 'Volontyor', min: 0 }, { name: 'Yordamchi', min: 10 }, { name: 'Fidoyi', min: 25 }, { name: 'Xizmat ustasi', min: 50 }];
const vlevel = (h) => {
  let i = 0;
  VLEVELS.forEach((l, k) => { if (h >= l.min) i = k; });
  const next = VLEVELS[i + 1];
  return { level: VLEVELS[i].name, next_level: next ? next.name : null, next_at: next ? next.min : null };
};
async function serviceOf(uid) {
  const t = await q(`SELECT coalesce(sum(hours),0)::float hours, count(*)::int entries, count(DISTINCT event_id)::int events
    FROM service_log WHERE user_id=$1`, [uid]);
  const s = t.rows[0];
  return { hours: s.hours, entries: s.entries, events: s.events, ...vlevel(s.hours) };
}

const openKb = () => (WEBAPP_URL ? { inline_keyboard: [[{ text: 'UniVoice’ni ochish', web_app: { url: WEBAPP_URL } }]] } : undefined);
// /start keyboard: open the app + subscribe to the club channel.
const startKb = () => {
  const kb = [];
  if (WEBAPP_URL) kb.push([{ text: 'UniVoice’ni ochish', web_app: { url: WEBAPP_URL } }]);
  if (CHANNEL) kb.push([{ text: '📢 Kanalga obuna bo‘lish', url: 'https://t.me/' + CHANNEL.replace(/^@/, '') }]);
  return kb.length ? { inline_keyboard: kb } : undefined;
};

// Sends the guide video. The first send uploads it by URL; Telegram's file_id is then cached and reused.
async function sendGuide(chatId) {
  const cached = (await q("SELECT value FROM settings WHERE key='guide_file_id'")).rows[0];
  const video = cached ? cached.value : (WEBAPP_URL ? WEBAPP_URL.replace(/\/$/, '') + '/qollanma.mp4' : '');
  if (video) {
    const r = await tg('sendVideo', { chat_id: chatId, video, caption: START_TEXT, supports_streaming: true, width: 1080, height: 1920, reply_markup: startKb() });
    if (r && r.ok) {
      const fid = r.result && r.result.video && r.result.video.file_id;
      if (fid && !cached) await q("INSERT INTO settings (key,value) VALUES ('guide_file_id',$1) ON CONFLICT (key) DO UPDATE SET value=$1, updated_at=now() RETURNING 1 x", [fid]);
      return;
    }
    if (cached) await q("DELETE FROM settings WHERE key='guide_file_id' RETURNING 1 x");
  }
  await tg('sendMessage', { chat_id: chatId, text: START_TEXT, reply_markup: startKb() });
}

// Group link for an event, sent privately once someone signs up.
async function sendEventLink(eventId, uid) {
  if (!uid || !uid.startsWith('tg')) return;
  const e = (await q('SELECT title, link FROM events WHERE id=$1', [eventId])).rows[0];
  if (!e || !e.link) return;
  await tg('sendMessage', { chat_id: uid.slice(2), parse_mode: 'HTML',
    text: `✅ Siz <b>${esc(e.title)}</b> ro‘yxatidasiz!\n\nVaqt va boshqa tafsilotlar tadbir guruhida. Hoziroq qo‘shiling 👇`,
    reply_markup: { inline_keyboard: [[{ text: '👥 Guruhga qo‘shilish', url: e.link }]] } }).catch(() => {});
}

// "✅ Qatnashaman" pressed under an event announcement in the bot.
async function eventCallback(cb, eventId) {
  const me = 'tg' + cb.from.id;
  const ev = (await q('SELECT id FROM events WHERE id=$1', [eventId])).rows[0];
  if (!ev) return tg('answerCallbackQuery', { callback_query_id: cb.id, text: 'Tadbir topilmadi' });
  const isUser = (await q('SELECT 1 x FROM users WHERE id=$1', [me])).rowCount > 0;
  const name = [cb.from.first_name, cb.from.last_name].filter(Boolean).join(' ').slice(0, 80);
  if (isUser) await q('INSERT INTO rsvps VALUES ($1,$2) ON CONFLICT DO NOTHING RETURNING 1 x', [eventId, me]);
  else await q('INSERT INTO event_guests (event_id, user_id, name, username) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING 1 x', [eventId, me, name, cb.from.username || null]);
  await tg('answerCallbackQuery', { callback_query_id: cb.id, text: 'Ro‘yxatga yozildingiz ✅' });
  await sendEventLink(eventId, me);
}

// Default announcement text built from the event itself; a custom one can be stored in settings 'event_caption_<id>'.
const eventCaption = (e) => {
  const d = new Date(new Date(e.starts_at).getTime() + 5 * 3600e3);
  const p = (n) => String(n).padStart(2, '0');
  const when = `${p(d.getUTCDate())}.${p(d.getUTCMonth() + 1)}.${d.getUTCFullYear()}` + (e.date_only ? '' : `, ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`);
  const desc = String(e.description || '').replace(/https?:\/\/\S+/g, '').trim().slice(0, 600);
  return `<b>${esc(e.title)}</b>\n\n📅 ${when}\n📍 ${esc(e.place || '')}${e.capacity ? `\n👥 ${e.capacity} ta joy` : ''}\n\n${esc(desc)}\n\nRo'yxatdan o'tish — pastdagi <b>«✅ Qatnashaman»</b> tugmasi orqali 👇`;
};

// Event announcement: video + caption + join button. ?to=<tg id> sends one test copy; ?to=all sends to everyone once.
async function announceEvent(eventId, to) {
  const e = (await q('SELECT * FROM events WHERE id=$1', [eventId])).rows[0];
  if (!e) return bad('Tadbir topilmadi', 404);
  const kind = 'event_' + eventId;
  const key = 'event_video_' + eventId;
  const kb = { inline_keyboard: [[{ text: '✅ Qatnashaman', callback_data: 'ev:' + eventId }]] };
  if (WEBAPP_URL) kb.inline_keyboard.push([{ text: 'UniVoice’ni ochish', web_app: { url: WEBAPP_URL } }]);
  const custom = (await q('SELECT value FROM settings WHERE key=$1', ['event_caption_' + eventId])).rows[0];
  const caption = custom ? custom.value : eventCaption(e);
  const srcRow = (await q('SELECT value FROM settings WHERE key=$1', ['event_video_src_' + eventId])).rows[0];
  const src = srcRow ? srcRow.value : (eventId === 13 ? 'picnic.mp4' : null);
  const send = async (uid) => {
    const cached = (await q('SELECT value FROM settings WHERE key=$1', [key])).rows[0];
    if (!cached && !src) return tg('sendMessage', { chat_id: uid.slice(2), text: caption, parse_mode: 'HTML', reply_markup: kb }).catch(() => null);
    const media = cached ? cached.value : WEBAPP_URL.replace(/\/$/, '') + '/' + src;
    const isPhoto = /\.(jpe?g|png|webp)$/i.test(src || '');
    const r = isPhoto
      ? await tg('sendPhoto', { chat_id: uid.slice(2), photo: media, caption, parse_mode: 'HTML', reply_markup: kb }).catch(() => null)
      : await tg('sendVideo', { chat_id: uid.slice(2), video: media, caption, parse_mode: 'HTML', supports_streaming: true, reply_markup: kb }).catch(() => null);
    const fid = r && r.ok && (isPhoto ? (r.result.photo || []).slice(-1)[0]?.file_id : r.result.video && r.result.video.file_id);
    if (fid && !cached) await q('INSERT INTO settings (key,value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value=$2, updated_at=now() RETURNING 1 x', [key, fid]);
    return r;
  };
  if (to !== 'all') {
    if (!/^(tg)?\d+$/.test(String(to))) return bad('to=<telegram id> yoki to=all kerak');
    const r = await send('tg' + String(to).replace(/^tg/, ''));
    return json({ test: true, ok: !!(r && r.ok), error: r && !r.ok ? r.description : undefined });
  }
  const rows = (await q(`SELECT id user_id FROM users WHERE id LIKE 'tg%' UNION SELECT user_id FROM bot_starts WHERE user_id LIKE 'tg%' AND user_id NOT LIKE 'tg99000000%'
    EXCEPT SELECT user_id FROM reminders WHERE kind=$1`, [kind])).rows;
  const res = { sent: 0, failed: 0 };
  for (const r of rows) {
    const t = await send(r.user_id);
    const ok = !!(t && t.ok); res[ok ? 'sent' : 'failed']++;
    await q('INSERT INTO reminders (user_id, kind, ok) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING RETURNING 1 x', [r.user_id, kind, ok]);
    await new Promise((z) => setTimeout(z, 60));
  }
  return json(res);
}

// Day-of nudge for an event. Only runs while settings 'nudge_<id>' = 'armed'; each person gets it once.
async function nudgeEvent(eventId) {
  const armed = (await q('SELECT value FROM settings WHERE key=$1', ['nudge_' + eventId])).rows[0];
  if (!armed || armed.value !== 'armed') return bad('not armed', 403);
  const e = (await q('SELECT * FROM events WHERE id=$1', [eventId])).rows[0];
  if (!e) return bad('Tadbir topilmadi', 404);
  const going = (await q('SELECT ((SELECT count(*) FROM rsvps WHERE event_id=$1) + (SELECT count(*) FROM event_guests WHERE event_id=$1))::int n', [eventId])).rows[0].n;
  const kIn = 'nudge_in_' + eventId, kOut = 'nudge_out_' + eventId;
  const ins = (await q(`SELECT user_id FROM rsvps WHERE event_id=$1 AND user_id LIKE 'tg%' UNION SELECT user_id FROM event_guests WHERE event_id=$1
    EXCEPT SELECT user_id FROM reminders WHERE kind=$2`, [eventId, kIn])).rows;
  const outs = (await q(`SELECT user_id FROM reminders WHERE kind=$1 AND ok
    EXCEPT SELECT user_id FROM rsvps WHERE event_id=$2 EXCEPT SELECT user_id FROM event_guests WHERE event_id=$2
    EXCEPT SELECT user_id FROM reminders WHERE kind=$3`, ['event_' + eventId, eventId, kOut])).rows;
  const res = { in: [0, 0], out: [0, 0] };
  const tpl = async (k) => ((await q('SELECT value FROM settings WHERE key=$1', [k + eventId])).rows[0] || {}).value;
  const inText = ((await tpl('nudge_in_text_')) || `<b>Bugun ko‘rishamiz!</b> 🧺\n\n⏰ 14:00\n📍 ${esc(e.place || '')}\n\nDo‘stingizni ham olib keling. Tafsilotlar va joyni topish — guruhda 👇`).replace(/\{going\}/g, going);
  const outText = ((await tpl('nudge_out_text_')) || `<b>Bugun 14:00 da Picnic!</b> 🧺\n\n${going} talaba allaqachon yozildi — siz ham kelasizmi?\nSnacklar, o‘yinlar va yangi tanishlar sizni kutmoqda.\n\n📍 ${esc(e.place || '')}`).replace(/\{going\}/g, going);
  for (const r of ins) {
    const kb = e.link ? { inline_keyboard: [[{ text: '👥 Guruhga o‘tish', url: e.link }]] } : undefined;
    const t = await tg('sendMessage', { chat_id: r.user_id.slice(2), parse_mode: 'HTML', text: inText, reply_markup: kb }).catch(() => null);
    const ok = !!(t && t.ok); res.in[ok ? 0 : 1]++;
    await q('INSERT INTO reminders (user_id, kind, ok) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING RETURNING 1 x', [r.user_id, kIn, ok]);
    await new Promise((z) => setTimeout(z, 50));
  }
  for (const r of outs) {
    const t = await tg('sendMessage', { chat_id: r.user_id.slice(2), parse_mode: 'HTML', text: outText,
      reply_markup: { inline_keyboard: [[{ text: '✅ Qatnashaman', callback_data: 'ev:' + eventId }]] } }).catch(() => null);
    const ok = !!(t && t.ok); res.out[ok ? 0 : 1]++;
    await q('INSERT INTO reminders (user_id, kind, ok) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING RETURNING 1 x', [r.user_id, kOut, ok]);
    await new Promise((z) => setTimeout(z, 50));
  }
  await q('INSERT INTO selftest (result) VALUES ($1) RETURNING 1 x', [JSON.stringify({ nudge: eventId, res })]).catch(() => {});
  return json(res);
}

// One-off "live now" video broadcast for an event. Armed via settings 'live_<id>'; stops on a non-user error so a retry can resume.
async function liveEvent(eventId) {
  const armed = (await q('SELECT value FROM settings WHERE key=$1', ['live_' + eventId])).rows[0];
  if (!armed || armed.value !== 'armed') return bad('not armed', 403);
  const e = (await q('SELECT * FROM events WHERE id=$1', [eventId])).rows[0];
  if (!e) return bad('Tadbir topilmadi', 404);
  const kind = 'live_' + eventId, key = 'live_video_' + eventId;
  const rows = (await q(`SELECT user_id FROM reminders WHERE kind=$1 AND ok EXCEPT SELECT user_id FROM reminders WHERE kind=$2`, ['event_' + eventId, kind])).rows;
  const caption = `<b>Picnic boshlandi — eng qizig‘i endi boshlanyapti!</b> 🔥\n\nDasturxon tayyor, o‘yinlar boshlanmoqda. Hammani kutamiz!\n\n📍 ${esc(e.place || '')}\nHali kelmagan bo‘lsangiz, hozir yo‘lga chiqing — kech emas 👇`;
  const kb = [[{ text: '✅ Kelaman', callback_data: 'ev:' + eventId }]];
  if (e.link) kb[0].push({ text: '👥 Guruh', url: e.link });
  const res = { sent: 0, failed: 0, stopped: null };
  for (const r of rows) {
    const cached = (await q('SELECT value FROM settings WHERE key=$1', [key])).rows[0];
    const video = cached ? cached.value : WEBAPP_URL.replace(/\/$/, '') + '/picnic_live.mp4';
    const t = await tg('sendVideo', { chat_id: r.user_id.slice(2), video, caption, parse_mode: 'HTML', supports_streaming: true, width: 400, height: 400, reply_markup: { inline_keyboard: kb } }).catch(() => null);
    const ok = !!(t && t.ok);
    if (!ok && !(t && (t.error_code === 403 || /chat not found|blocked|deactivated/i.test(t.description || '')))) { res.stopped = t ? t.description : 'network'; break; }
    const fid = ok && t.result.video && t.result.video.file_id;
    if (fid && !cached) await q('INSERT INTO settings (key,value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value=$2, updated_at=now() RETURNING 1 x', [key, fid]);
    res[ok ? 'sent' : 'failed']++;
    await q('INSERT INTO reminders (user_id, kind, ok) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING RETURNING 1 x', [r.user_id, kind, ok]);
    await new Promise((z) => setTimeout(z, 50));
  }
  await q('INSERT INTO selftest (result) VALUES ($1) RETURNING 1 x', [JSON.stringify({ live: eventId, res })]).catch(() => {});
  return json(res);
}

// One-off promo video to every bot user. Armed via settings 'promo_<key>': value 'test:<uid>' sends one copy,
// 'armed' sends to everyone (SEGMENTS.all). Each person gets it once (reminders kind 'promo_<key>'), so a re-run resumes.
const PROMOS = {
  market1: { file: 'market_promo.mp4', btn: '🛒 Market’ni ochish', caption: `🛒 <b>MARKET ochildi — talabadan talabaga!</b>

Darsligingiz chang bosib yotibdimi? Kerakli kitobingiz boshqa talabada bordir? Endi UniVoice ilovasida ularni bir-biringizga sotishingiz yoki bepul berishingiz mumkin.

📚 Kitoblar · Darsliklar · Kanselyariya · Sport

1️⃣ Rasmga oling va e’lon bering
2️⃣ «Olish»ni bosing — bot sizni sotuvchi bilan bog‘laydi
3️⃣ Kampusda uchrashing, ko‘rib oling

🛡 Faqat Millat Umidi talabalari · anonim shikoyat · oldindan pul yo‘q

Bu do‘kon emas — talabalarning bir-biriga yordami 🤝

👇 Pastdagi tugma orqali Market’ni oching

<b>UniVoice jamoasi</b>` },
};
async function promoJob(key) {
  const pr = PROMOS[key];
  const armed = (await q('SELECT value FROM settings WHERE key=$1', ['promo_' + key])).rows[0];
  if (!pr || !armed || !(armed.value === 'armed' || armed.value.startsWith('test:'))) return bad('not armed', 403);
  const test = armed.value.startsWith('test:') ? armed.value.slice(5) : null;
  const kind = 'promo_' + key, fkey = 'promo_video_' + key;
  const rows = test ? [{ user_id: test }] : (await q(`${SEGMENTS.all} EXCEPT SELECT user_id FROM reminders WHERE kind=$1`, [kind])).rows;
  const kb = WEBAPP_URL ? { inline_keyboard: [[{ text: pr.btn, web_app: { url: WEBAPP_URL } }]] } : undefined;
  const res = { test: !!test, total: rows.length, sent: 0, failed: 0, stopped: null };
  const started = Date.now();
  for (const r of rows) {
    if (Date.now() - started > 50000) { res.stopped = 'time'; break; }
    const cached = (await q('SELECT value FROM settings WHERE key=$1', [fkey])).rows[0];
    const video = cached ? cached.value : WEBAPP_URL.replace(/\/$/, '') + '/' + pr.file;
    const t = await tg('sendVideo', { chat_id: r.user_id.slice(2), video, caption: pr.caption, parse_mode: 'HTML', supports_streaming: true, width: 1080, height: 1920, reply_markup: kb }).catch(() => null);
    const ok = !!(t && t.ok);
    if (!ok && !(t && (t.error_code === 403 || /chat not found|blocked|deactivated/i.test(t.description || '')))) { res.stopped = t ? t.description : 'network'; break; }
    const fid = ok && t.result.video && t.result.video.file_id;
    if (fid && !cached) await q('INSERT INTO settings (key,value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value=$2, updated_at=now() RETURNING 1 x', [fkey, fid]);
    res[ok ? 'sent' : 'failed']++;
    if (!test) await q('INSERT INTO reminders (user_id, kind, ok) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING RETURNING 1 x', [r.user_id, kind, ok]);
    await new Promise((z) => setTimeout(z, 50));
  }
  // A test fires once; a full run disarms itself when nobody is left.
  if (test || (!res.stopped && rows.length === res.sent + res.failed)) await q('UPDATE settings SET value=$2 WHERE key=$1 RETURNING 1 x', ['promo_' + key, test ? 'tested' : 'done']);
  await q('INSERT INTO selftest (result) VALUES ($1) RETURNING 1 x', [JSON.stringify({ promo: key, res })]).catch(() => {});
  return json(res);
}

// Post-event thank-you to everyone who signed up, asking whether they came. Armed via settings 'thanks_<id>'.
async function thanksEvent(eventId) {
  const armed = (await q('SELECT value FROM settings WHERE key=$1', ['thanks_' + eventId])).rows[0];
  if (!armed || armed.value !== 'armed') return bad('not armed', 403);
  const e = (await q('SELECT * FROM events WHERE id=$1', [eventId])).rows[0];
  if (!e) return bad('Tadbir topilmadi', 404);
  const kind = 'thanks_' + eventId;
  const setting = async (k) => ((await q('SELECT value FROM settings WHERE key=$1', [k])).rows[0] || {}).value;
  const toAll = (await setting('thanks_target_' + eventId)) === 'all';
  const only = await setting('thanks_only_' + eventId); // test: send to a single user id
  const rows = only ? [{ user_id: only }] : toAll
    ? (await q(`SELECT user_id FROM bot_starts WHERE user_id LIKE 'tg%' EXCEPT SELECT user_id FROM reminders WHERE kind=$1`, [kind])).rows
    : (await q(`SELECT user_id FROM rsvps WHERE event_id=$1 AND user_id LIKE 'tg%' UNION SELECT user_id FROM event_guests WHERE event_id=$1
    EXCEPT SELECT user_id FROM reminders WHERE kind=$2`, [eventId, kind])).rows;
  const text = (await setting('thanks_text_' + eventId)) || `<b>Picnic'da bo‘lganingiz uchun rahmat!</b> 🧺\n\nBugun yangi tanishlar, o‘yinlar, kulgi va iliq suhbatlar bo‘ldi — bularning hammasini sizlar yaratdingiz.\n\nBu BlackKnight Club'ning birinchi ochiq tadbiri edi, va bu hali boshlanishi. Keyingi tadbirlarni birinchilardan bo‘lib bilish uchun botni o‘chirmang 😉\n\nBitta savol: bugun Picnic'ga bora oldingizmi? 👇`;
  const btnMode = await setting('thanks_buttons_' + eventId);
  const extended = btnMode === 'extended';
  const kb = btnMode === 'rsvp'
    ? { inline_keyboard: [[{ text: '✅ Qatnashaman', callback_data: `ev:${eventId}` }]] }
    : extended
    ? { inline_keyboard: [
        [{ text: '✅ Qatnashdim', callback_data: `at:${eventId}:y` }, { text: '🙋 Volontyor edim', callback_data: `at:${eventId}:v` }],
        [{ text: '❌ Qatnasha olmadim', callback_data: `at:${eventId}:n` }, { text: '🤷 Xabarim yo‘q edi', callback_data: `at:${eventId}:u` }],
        [{ text: '🤝 Volontyor bo‘lmoqchiman', callback_data: `vol:${eventId}` }]] }
    : { inline_keyboard: [[{ text: '✅ Bordim', callback_data: `at:${eventId}:y` }, { text: '❌ Bora olmadim', callback_data: `at:${eventId}:n` }]] };
  const vsrc = await setting('thanks_video_' + eventId);
  const vkey = 'thanks_video_fid_' + eventId;
  const res = { sent: 0, failed: 0 };
  for (const r of rows) {
    let t;
    if (vsrc) {
      const fid = await setting(vkey);
      t = await tg('sendVideo', { chat_id: r.user_id.slice(2), video: fid || WEBAPP_URL.replace(/\/$/, '') + '/' + vsrc, caption: text, parse_mode: 'HTML', supports_streaming: true, reply_markup: kb }).catch(() => null);
      const nf = t && t.ok && t.result.video && t.result.video.file_id;
      if (nf && !fid) await q(`INSERT INTO settings (key, value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value=$2 RETURNING 1 x`, [vkey, nf]);
    } else {
      t = await tg('sendMessage', { chat_id: r.user_id.slice(2), parse_mode: 'HTML', text, reply_markup: kb }).catch(() => null);
    }
    const ok = !!(t && t.ok); res[ok ? 'sent' : 'failed']++;
    if (only) break;
    await q('INSERT INTO reminders (user_id, kind, ok) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING RETURNING 1 x', [r.user_id, kind, ok]);
    await new Promise((z) => setTimeout(z, 50));
  }
  await q('INSERT INTO selftest (result) VALUES ($1) RETURNING 1 x', [JSON.stringify({ thanks: eventId, res })]).catch(() => {});
  return json(res);
}

async function volunteerLink() {
  return ((await q(`SELECT value FROM settings WHERE key='volunteer_link'`)).rows[0] || {}).value || null;
}

async function attendanceCallback(cb, eventId, status) {
  const me = 'tg' + cb.from.id;
  const came = status === 'y' || status === 'v';
  const e = (await q('SELECT link FROM events WHERE id=$1', [eventId])).rows[0];
  if (!e) return tg('answerCallbackQuery', { callback_query_id: cb.id, text: 'Tadbir topilmadi' });
  await q(`INSERT INTO event_attendance (event_id, user_id, came, status) VALUES ($1,$2,$3,$4)
    ON CONFLICT (event_id, user_id) DO UPDATE SET came=$3, status=$4, at=now() RETURNING 1 x`, [eventId, me, came, status]);
  await tg('answerCallbackQuery', { callback_query_id: cb.id, text: 'Javobingiz uchun rahmat!' });
  if (!cb.message) return;
  const chat = cb.message.chat.id;
  const vlink = await volunteerLink();
  let reply, kb = { inline_keyboard: [] };
  if (status === 'v') {
    reply = '🙌 Yordamingiz uchun katta rahmat! Tadbir sizsiz bunday o‘tmas edi.\n\nKeyingi tadbirlarda ham birga bo‘lish uchun volontyorlar guruhiga qo‘shiling 👇';
    if (vlink) kb = { inline_keyboard: [[{ text: '🤝 Volontyorlar guruhi', url: vlink }]] };
  } else if (status === 'y') {
    reply = '✅ Kelganingizdan xursandmiz! Rasm va videolarni guruhga tashlang — xotira bo‘lib qolsin 📸';
    if (e.link) kb = { inline_keyboard: [[{ text: '👥 Guruhga o‘tish', url: e.link }]] };
  } else if (status === 'u') {
    reply = '📣 Tushunarli, rahmat! Keyingi tadbirlar haqida shu bot orqali xabar beramiz.';
  } else {
    reply = '🤝 Hechqisi yo‘q — keyingi tadbirda albatta kutamiz!';
  }
  // keep only the "volontyor bo'lmoqchiman" button on the original message
  const rest = (cb.message.reply_markup && cb.message.reply_markup.inline_keyboard || []).filter((row) => row.some((b) => String(b.callback_data || '').startsWith('vol:')));
  await tg('editMessageReplyMarkup', { chat_id: chat, message_id: cb.message.message_id, reply_markup: { inline_keyboard: status === 'v' ? [] : rest } }).catch(() => {});
  // Per-event survey: 'rate_<id>'='on' → attendees get a 1–5 rating question, everyone else the follow-up.
  const rate = ((await q('SELECT value FROM settings WHERE key=$1', ['rate_' + eventId])).rows[0] || {}).value === 'on';
  if (rate && came) {
    await tg('sendMessage', { chat_id: chat, text: 'Dars sizga qanchalik foydali bo‘ldi? 👇',
      reply_markup: { inline_keyboard: [[1, 2, 3, 4, 5].map((n) => ({ text: '⭐ ' + n, callback_data: `rt:${eventId}:${n}` }))] } }).catch(() => {});
    return;
  }
  if (rate) return sendFollowup(chat, eventId);
  await tg('sendMessage', { chat_id: chat, text: reply, reply_markup: kb }).catch(() => {});
}

async function sendFollowup(chat, eventId) {
  const get = async (k) => ((await q('SELECT value FROM settings WHERE key=$1', [k + eventId])).rows[0] || {}).value;
  const text = await get('followup_text_');
  if (!text) return tg('sendMessage', { chat_id: chat, text: 'Javobingiz uchun rahmat! 🙏' }).catch(() => {});
  let kb; try { kb = JSON.parse((await get('followup_kb_')) || 'null'); } catch { kb = null; }
  await tg('sendMessage', { chat_id: chat, parse_mode: 'HTML', text, reply_markup: kb || undefined }).catch(() => {});
}

async function ratingCallback(cb, eventId, stars) {
  const me = 'tg' + cb.from.id;
  stars = Math.max(1, Math.min(5, stars | 0));
  await q(`INSERT INTO event_ratings (event_id, user_id, stars) VALUES ($1,$2,$3)
    ON CONFLICT (event_id, user_id) DO UPDATE SET stars=$3, at=now() RETURNING 1 x`, [eventId, me, stars]);
  await tg('answerCallbackQuery', { callback_query_id: cb.id, text: 'Rahmat! ' + '⭐'.repeat(stars) });
  if (!cb.message) return;
  await tg('editMessageText', { chat_id: cb.message.chat.id, message_id: cb.message.message_id, text: 'Bahoingiz: ' + '⭐'.repeat(stars) + ' — rahmat! 🙏' }).catch(() => {});
  await sendFollowup(cb.message.chat.id, eventId);
}

async function volunteerCallback(cb, eventId) {
  const me = 'tg' + cb.from.id;
  await q(`INSERT INTO volunteer_interest (user_id, source) VALUES ($1,$2) ON CONFLICT (user_id) DO UPDATE SET at=now() RETURNING 1 x`, [me, 'event_' + eventId]);
  const vlink = await volunteerLink();
  await tg('answerCallbackQuery', { callback_query_id: cb.id, text: 'Zo‘r! 🙌' });
  const reply = vlink
    ? '🤝 Ajoyib! Volontyorlar guruhiga qo‘shiling — keyingi tadbirlar tayyorgarligi o‘sha yerda boshlanadi 👇'
    : '🤝 Ajoyib! Ismingizni yozib oldik — volontyorlar guruhi havolasini tez orada yuboramiz.';
  await tg('sendMessage', { chat_id: cb.message ? cb.message.chat.id : cb.from.id, text: reply, reply_markup: vlink ? { inline_keyboard: [[{ text: '🤝 Volontyorlar guruhi', url: vlink }]] } : { inline_keyboard: [] } }).catch(() => {});
}

// Bot added/promoted in a group: remember it; a "volontyor" group gets an invite link automatically.
async function chatMemberUpdate(m) {
  const chat = m.chat || {};
  const st = (m.new_chat_member || {}).status;
  await q(`INSERT INTO settings (key, value) VALUES ($1,$2) ON CONFLICT (key) DO UPDATE SET value=$2, updated_at=now() RETURNING 1 x`,
    ['chat_' + chat.id, JSON.stringify({ title: chat.title, type: chat.type, status: st })]);
  if (st === 'administrator' && /volont|волонт/i.test(chat.title || '')) {
    const r = await tg('createChatInviteLink', { chat_id: chat.id, name: 'UniVoice bot' }).catch(() => null);
    const link = r && r.ok && r.result.invite_link;
    if (link) {
      await q(`INSERT INTO settings (key, value) VALUES ('volunteer_link',$1) ON CONFLICT (key) DO UPDATE SET value=$1, updated_at=now() RETURNING 1 x`, [link]);
      await q(`INSERT INTO settings (key, value) VALUES ('volunteer_chat',$1) ON CONFLICT (key) DO UPDATE SET value=$1, updated_at=now() RETURNING 1 x`, [String(chat.id)]);
    }
  }
}

async function tgWebhook(req) {
  if (req.headers.get('x-telegram-bot-api-secret-token') !== hookSecret(BOT_TOKEN)) return bad('forbidden', 403);
  const upd = await req.json().catch(() => ({}));
  const cb = upd.callback_query;
  if (cb && typeof cb.data === 'string' && cb.data.startsWith('at:')) {
    const [, id, v] = cb.data.split(':');
    await attendanceCallback(cb, +id, v);
    return json({ ok: true });
  }
  if (cb && typeof cb.data === 'string' && cb.data.startsWith('rt:')) {
    const [, id, n] = cb.data.split(':');
    await ratingCallback(cb, +id, +n);
    return json({ ok: true });
  }
  if (cb && typeof cb.data === 'string' && cb.data.startsWith('vol:')) {
    await volunteerCallback(cb, +cb.data.slice(4));
    return json({ ok: true });
  }
  if (upd.my_chat_member) {
    await chatMemberUpdate(upd.my_chat_member).catch(() => {});
    return json({ ok: true });
  }
  if (cb && typeof cb.data === 'string' && cb.data.startsWith('ev:')) {
    await eventCallback(cb, +cb.data.slice(3));
    return json({ ok: true });
  }
  if (cb && cb.data === 'kn:check') {
    // "Tekshirish" under the knight nudge: re-check the subscription and give the badge on the spot.
    const uid = 'tg' + cb.from.id;
    const res = await tryAwardKnight(uid);
    const no = res === 'has' ? (await q('SELECT knight_no FROM users WHERE id=$1', [uid])).rows[0]?.knight_no : null;
    const text = { awarded: '✦ Tabriklaymiz! Siz endi Asoschi a’zosiz', has: `Siz allaqachon Asoschi a’zosiz ✦ #${no || ''}`,
      'not-subscribed': 'Obuna hali ko‘rinmayapti. Kanalga obuna bo‘ling va qayta bosing.', incomplete: 'Avval profilni to‘ldiring: yo‘nalish va kurs.',
      full: 'Afsuski, 229 ta o‘rin tugadi.', 'no-user': 'Avval ilovani bir marta oching.' }[res] || 'Qayta urinib ko‘ring.';
    await tg('answerCallbackQuery', { callback_query_id: cb.id, text, show_alert: res !== 'awarded' });
    if ((res === 'awarded' || res === 'has') && cb.message) await tg('editMessageReplyMarkup', { chat_id: cb.message.chat.id, message_id: cb.message.message_id, reply_markup: openKb() || { inline_keyboard: [] } }).catch(() => {});
    return json({ ok: true });
  }
  if (cb && typeof cb.data === 'string' && cb.data.startsWith('mk:')) {
    // Seller marks a listing sold straight from the bot message.
    const id = +cb.data.split(':')[1];
    const r = await q(`UPDATE listings SET status='sotildi', sold_at=now(), updated_at=now() WHERE id=$1 AND seller_id=$2 AND status='faol' RETURNING title`, [id, 'tg' + cb.from.id]);
    await tg('answerCallbackQuery', { callback_query_id: cb.id, text: r.rowCount ? 'Sotildi deb belgilandi ✅' : 'E’lon allaqachon yopilgan' });
    if (cb.message) await tg('editMessageReplyMarkup', { chat_id: cb.message.chat.id, message_id: cb.message.message_id,
      reply_markup: { inline_keyboard: (cb.message.reply_markup?.inline_keyboard || []).filter((row) => !row.some((b) => b.callback_data)) } }).catch(() => {});
    return json({ ok: true });
  }
  if (cb && typeof cb.data === 'string' && cb.data.startsWith('rq:')) {
    const [, id, act] = cb.data.split(':');
    const res = await answerRequest(+id, 'tg' + cb.from.id, act === 'a');
    await tg('answerCallbackQuery', { callback_query_id: cb.id, text: res.ok ? (res.accepted ? 'Qabul qilindi' : 'Rad etildi') : res.error });
    if (res.ok && cb.message) {
      await tg('editMessageReplyMarkup', { chat_id: cb.message.chat.id, message_id: cb.message.message_id, reply_markup: { inline_keyboard: [] } }).catch(() => {});
      if (!res.accepted) await tg('sendMessage', { chat_id: cb.message.chat.id, text: 'So‘rov rad etildi. U bu haqda xabar olmaydi.' });
    }
    return json({ ok: true });
  }
  const msg = upd.message;
  if (msg && msg.chat && msg.chat.type === 'private') {
    const text = String(msg.text || '');
    const refm = text.match(/^\/start\s+ref_(\d+)/);
    if (refm && msg.from && String(msg.from.id) !== refm[1]) {
      const me = 'tg' + msg.from.id, refId = 'tg' + refm[1];
      const known = await q('SELECT 1 x FROM users WHERE id=$1', [me]);
      if (!known.rowCount) await q(`INSERT INTO referrals (user_id, referrer_id) SELECT $1,$2 WHERE EXISTS (SELECT 1 FROM users WHERE id=$2)
        ON CONFLICT DO NOTHING RETURNING 1 x`, [me, refId]);
    }
    const me = 'tg' + msg.from.id;
    // A video sent to the bot is kept for the sender's next Davra post (no upload size issues this way).
    const vid = msg.video || (msg.document && /^video\//.test(msg.document.mime_type || '') ? msg.document : null) || msg.video_note;
    if (vid) {
      const openUrl = WEBAPP_URL ? WEBAPP_URL.replace(/[?#].*$/, '') + '?open=post' : '';
      const kb = openUrl ? { inline_keyboard: [[{ text: '✍️ Post yozish', web_app: { url: openUrl } }]] } : undefined;
      if (vid.duration && vid.duration > VIDEO_MAX_SEC + 1) { await tg('sendMessage', { chat_id: msg.chat.id, text: `Video ${vid.duration} soniya. Davraga 1 daqiqagacha video qo‘yiladi — qisqartirib qayta yuboring.` }); return json({ ok: true }); }
      if (vid.file_size && vid.file_size > VIDEO_MAX_BYTES) { await tg('sendMessage', { chat_id: msg.chat.id, text: 'Video 20 MB dan katta. Sifatini pastroq qilib qayta yuboring.' }); return json({ ok: true }); }
      if (!(await userExists(me))) { await tg('sendMessage', { chat_id: msg.chat.id, text: 'Avval ilovani bir marta oching va profilni to‘ldiring, keyin videoni qayta yuboring.', reply_markup: kb }); return json({ ok: true }); }
      await q('INSERT INTO problem_videos (user_id, file_id, thumb_file_id, duration, width, height, size, mime) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING 1 x',
        [me, vid.file_id, (vid.thumbnail || vid.thumb || {}).file_id || null, vid.duration || null, vid.width || vid.length || null, vid.height || vid.length || null, vid.file_size || null, vid.mime_type || 'video/mp4']);
      await tg('sendMessage', { chat_id: msg.chat.id, text: '✅ Video saqlandi.\n\nEndi post yozing — video «🎬 Video» qismida tayyor turadi, bitta bosishda qo‘shiladi.', reply_markup: kb });
      return json({ ok: true });
    }
    if (text.startsWith('/start')) await q(`INSERT INTO bot_starts (user_id) VALUES ($1) ON CONFLICT (user_id) DO UPDATE SET last_at=now() RETURNING 1 x`, [me]).catch(() => {});
    // Chess Crown: t.me/<bot>?start=chess opens the game; an admin's /chess_final declares the champion.
    if (/^\/start\s+chess/.test(text)) {
      await tg('sendMessage', { chat_id: msg.chat.id, parse_mode: 'HTML', reply_markup: ccAppKb('♛ Chess Crown’ga kirish'),
        text: '♛ <b>Millat Umidi Chess Crown</b>\n\n6 fakultet — 6 jamoa. Har bir talaba bitta shaxmat donasi, har jamoada bitta yashirin shoh.\n\nTanishingni uchratsang, uning @username’i yoki kodini kiritib duelga chaqir: kuchli dona yutadi. Raqib shohini topsang — mat, jamoangga +1 ochko 👇' });
      return json({ ok: true });
    }
    if (text.trim() === '/chess_final' && (await q('SELECT 1 x FROM admins WHERE user_id=$1 AND scope IS NULL', [me])).rowCount) {
      const ch = await ccFinish();
      await tg('sendMessage', { chat_id: msg.chat.id, parse_mode: 'HTML', text: `🏆 Chess Crown yakunlandi. Chempion: <b>${esc(ch.team)}</b> (${String(ch.points).replace('.', ',')} ochko). G‘olib jamoa a’zolariga ♛ belgisi berildi.` });
      return json({ ok: true });
    }
    // Round 2 (Dec 2026): duel invite t.me/<bot>?start=duel_<tgid>, archa t.me/<bot>?start=archa_<tgid>
    const dm2 = text.match(/^\/start\s+(duel|archa)_(\d+)/);
    if (dm2) {
      const nm = [msg.from.first_name, msg.from.last_name].filter(Boolean).join(' ').slice(0, 60) || msg.from.username || 'Talaba';
      const existed = (await q('SELECT 1 x FROM users WHERE id=$1', [me])).rowCount > 0;
      await q('INSERT INTO users (id, name, username) VALUES ($1,$2,$3) ON CONFLICT (id) DO NOTHING RETURNING 1 x', [me, nm, msg.from.username ? String(msg.from.username).toLowerCase().slice(0, 40) : null]);
      const host = 'tg' + dm2[2]; const myName = msg.from.first_name || callName(nm);
      const hv = host !== me ? (await q('SELECT name, major FROM users WHERE id=$1', [host])).rows[0] : null;
      const base = WEBAPP_URL ? WEBAPP_URL.replace(/[?#].*$/, '') : '';
      if (dm2[1] === 'archa') {
        const kb = { inline_keyboard: base ? [[{ text: hv ? '❄️ Javob berib, qor to‘pi otish' : '☃️ Qor uyumimni ochish', web_app: { url: `${base}?archa=${host}` } }]] : [] };
        await tg('sendMessage', { chat_id: msg.chat.id, parse_mode: 'HTML', reply_markup: kb,
          text: hv ? `☃️ <b>${esc(callName(hv.name))} seni sinayapti!</b>\n\nU haqida 7 ta savol — qanchalik yaxshi bilasan? Oxirida unga qor to‘pi otasan: ichiga u haqida bitta jumla yozasan ❄️ (buni faqat uning o‘zi o‘qiydi)` : '☃️ Qor uyumingizni oching 👇' });
        if (hv) await warInviteAward(host, me, existed, myName);
        return json({ ok: true });
      }
      // duel
      const kb = { inline_keyboard: base ? [[{ text: '⚔️ Duelni ochish', web_app: { url: warAppUrl() } }]] : [] };
      let reply = '';
      if (!hv) reply = '⚔️ O‘zingizni duelga chaqira olmaysiz 🙂 Havolani boshqa fakultetdagi do‘stingizga yuboring.';
      else {
        await warInviteAward(host, me, existed, myName);
        const u = (await q('SELECT major FROM users WHERE id=$1', [me])).rows[0]; const myTeam = warTeam(u && u.major), hTeam = warTeam(hv.major);
        const rn = await warRound();
        if (!(await warActive())) reply = '⚔️ Hozir qor jangi to‘xtagan. Qor yana yog‘sa — duel qaytadi!';
        else if (!myTeam) reply = `⚔️ <b>${esc(callName(hv.name))}</b> sizni duelga chaqirdi!\n\nAvval ilovada profilingizda yo‘nalishingizni tanlang, keyin shu havolani yana bir marta oching.`;
        else if (!hTeam || myTeam === hTeam) reply = `⚔️ Siz va ${esc(callName(hv.name))} bir jamoadasiz (${esc(WAR_ABBR[myTeam] || myTeam)}). Duel faqat boshqa fakultet bilan bo‘ladi — birga raqiblarga qor oting! ❄️`;
        else if ((await q('SELECT 1 x FROM war_duels WHERE round=$3 AND NOT settled AND ((a=$1 AND b=$2) OR (a=$2 AND b=$1))', [host, me, rn])).rowCount) reply = '⚔️ Sizlarning duelingiz allaqachon ketyapti! Ilovada hisobni ko‘ring.';
        else if ((await q('SELECT count(*)::int n FROM war_duels WHERE NOT settled AND (a=$1 OR b=$1)', [me])).rows[0].n >= 3) reply = '⚔️ Sizda allaqachon 3 ta faol duel bor. Bittasi tugashini kuting.';
        else if ((await q('SELECT count(*)::int n FROM war_duels WHERE NOT settled AND (a=$1 OR b=$1)', [host])).rows[0].n >= 3) reply = `⚔️ ${esc(callName(hv.name))}da allaqachon 3 ta faol duel bor. Ertaroq qayta urinib ko‘ring.`;
        else {
          await q("INSERT INTO war_duels (round, a, b, a_team, b_team, ends) VALUES ($1,$2,$3,$4,$5, now() + interval '24 hours') RETURNING id", [rn, host, me, hTeam, myTeam]);
          reply = `⚔️ <b>Duel boshlandi!</b>\n\nSiz (${esc(WAR_ABBR[myTeam] || myTeam)}) vs <b>${esc(callName(hv.name))}</b> (${esc(WAR_ABBR[hTeam] || hTeam)})\n\n24 soat ichida kim ko‘proq qor balli yig‘sa — o‘sha jamoasiga <b>+10</b> olib keladi. Durang bo‘lsa — ikkalasiga +5.`;
          const note = { chat_id: dm2[2], parse_mode: 'HTML', text: `⚔️ <b>${esc(myName)}</b> duelingizni qabul qildi! (${esc(WAR_ABBR[myTeam] || myTeam)})\n\n24 soat ichida kim ko‘proq qor balli yig‘sa — jamoasiga +10.`, reply_markup: kb };
          const r1 = await tg('sendMessage', note).catch(() => null);
          if (!(r1 && r1.ok) && moved()) await tg('sendMessage', { ...note, reply_markup: undefined }, OLD_TOKEN).catch(() => {});
        }
      }
      await tg('sendMessage', { chat_id: msg.chat.id, parse_mode: 'HTML', text: reply, reply_markup: kb });
      return json({ ok: true });
    }
    // Faculty snow war invite: t.me/<bot>?start=jang_<tgid>
    const jm = text.match(/^\/start\s+jang_(\d+)/);
    if (jm) {
      const nm = [msg.from.first_name, msg.from.last_name].filter(Boolean).join(' ').slice(0, 60) || msg.from.username || 'Talaba';
      const existed = (await q('SELECT 1 x FROM users WHERE id=$1', [me])).rowCount > 0;
      await q('INSERT INTO users (id, name, username) VALUES ($1,$2,$3) ON CONFLICT (id) DO NOTHING RETURNING 1 x', [me, nm, msg.from.username ? String(msg.from.username).toLowerCase().slice(0, 40) : null]);
      const inviter = 'tg' + jm[1]; const myName = msg.from.first_name || callName(nm);
      const iv = inviter !== me ? (await q('SELECT name, major FROM users WHERE id=$1', [inviter])).rows[0] : null;
      const kb = { inline_keyboard: [] };
      if (WEBAPP_URL) kb.inline_keyboard.push([{ text: '❄️ Qor jangiga kirish', web_app: { url: warAppUrl() } }]);
      await tg('sendMessage', { chat_id: msg.chat.id, parse_mode: 'HTML', reply_markup: kb,
        text: `❄️ <b>Fakultetlar qor jangi!</b>\n\n${iv ? `<b>${esc(callName(iv.name))}</b> seni yordamga chaqirdi.\n\n` : ''}Har bir talaba o‘z yo‘nalishi uchun o‘ynaydi: kuniga 10 ta qor otasan, do‘stlaringni chaqirsang — yana ko‘proq ball.\n\nJang ko‘chada qor erigunicha davom etadi ⛄\n\n${existed ? 'Tugmani bosib, jamoangga qor ot 👇' : 'Avval profilingda yo‘nalishingni tanla — jamoang shunga qarab belgilanadi 👇'}` });
      if (iv) await warInviteAward(inviter, me, existed, myName);
      return json({ ok: true });
    }
    // First-snow care note: t.me/<bot>?start=gm_<tgid> — someone told you to dress warmly.
    const gm = text.match(/^\/start\s+gm_(\d+)/);
    if (gm) {
      const nm = [msg.from.first_name, msg.from.last_name].filter(Boolean).join(' ').slice(0, 60) || msg.from.username || 'Talaba';
      await q('INSERT INTO users (id, name, username) VALUES ($1,$2,$3) ON CONFLICT (id) DO NOTHING RETURNING 1 x', [me, nm, msg.from.username ? String(msg.from.username).toLowerCase().slice(0, 40) : null]);
      const myName = msg.from.first_name || callName(nm), fromId = 'tg' + gm[1];
      const sender = fromId !== me ? (await q('SELECT name FROM users WHERE id=$1', [fromId])).rows[0] : null;
      const sName = sender ? callName(sender.name) : '';
      const kb = { inline_keyboard: [[{ text: '🧣 Men ham aytib qo‘yay', url: careShare(msg.from.id, myName) }]] };
      if (WEBAPP_URL) kb.inline_keyboard.push([{ text: '☃️ UniVoice’ni ochish', web_app: { url: WEBAPP_URL } }]);
      await tg('sendMessage', { chat_id: msg.chat.id, parse_mode: 'HTML', text: `🧣 ${sName ? `<b>${esc(sName)}</b> siz haqingizda o‘ylayapti` : 'Kimdir siz haqingizda o‘ylayapti'}:\n\n<i>«Qalinroq kiyining, bosh kiyimni unutmang!»</i>\n\nBirinchi qor muborak ❄️ Siz ham kimgadir shu gapni aytib qo‘ying 👇`, reply_markup: kb });
      if (sender) {
        const note = { chat_id: fromId.slice(2), parse_mode: 'HTML', text: `🧣 ${esc(myName)} xabaringizni o‘qidi. G‘amxo‘rligingiz yetib bordi ❄️` };
        const r1 = await tg('sendMessage', note).catch(() => null);
        if (!(r1 && r1.ok) && moved()) await tg('sendMessage', note, OLD_TOKEN).catch(() => {});
      }
      return json({ ok: true });
    }
    // First-snow game: t.me/<bot>?start=qor_<tgid> — a friend "threw a snowball"; the receiver can throw one back.
    const qm = text.match(/^\/start\s+qor(?:_(\d+))?/);
    if (qm) {
      const nm = [msg.from.first_name, msg.from.last_name].filter(Boolean).join(' ').slice(0, 60) || msg.from.username || 'Talaba';
      await q('INSERT INTO users (id, name, username) VALUES ($1,$2,$3) ON CONFLICT (id) DO NOTHING RETURNING 1 x', [me, nm, msg.from.username ? String(msg.from.username).toLowerCase().slice(0, 40) : null]);
      const myName = msg.from.first_name || callName(nm);
      const kb = { inline_keyboard: [[{ text: '❄️ Qaytarib otish', url: snowShare(msg.from.id, myName) }]] };
      if (WEBAPP_URL) kb.inline_keyboard.push([{ text: '☃️ UniVoice’ni ochish', web_app: { url: WEBAPP_URL } }]);
      const fromId = qm[1] ? 'tg' + qm[1] : '';
      if (!fromId || fromId === me) {
        kb.inline_keyboard[0][0].text = '❄️ Do‘stimga qor otish';
        await tg('sendMessage', { chat_id: msg.chat.id, parse_mode: 'HTML', text: '☃️ <b>Qor jangi boshlandi!</b>\n\nPastdagi tugmani bosing, do‘stingizni tanlang — unga sizdan qor uchib boradi 😄', reply_markup: kb });
        return json({ ok: true });
      }
      const thrower = (await q('SELECT name FROM users WHERE id=$1', [fromId])).rows[0];
      const tName = thrower ? callName(thrower.name) : 'Do‘stingiz';
      const ins = await q('INSERT INTO snowballs (from_id, to_id) VALUES ($1,$2) ON CONFLICT DO NOTHING RETURNING 1 x', [fromId, me]);
      await tg('sendMessage', { chat_id: msg.chat.id, parse_mode: 'HTML', text: `❄️💥 <b>${esc(tName)}</b> senga qor otdi!\n\nJimgina turma — qaytarib ot 👇\n\n<i>UniVoice — talabalar ijtimoiy tarmog‘i. Birinchi qor muborak!</i>`, reply_markup: kb });
      if (ins.rowCount) {
        await warAward(fromId, 'friend', 3, `${fromId}>${me}`).catch(() => {});
        const hits = (await q('SELECT count(*)::int n FROM snowballs WHERE from_id=$1', [fromId])).rows[0].n;
        const note = { chat_id: fromId.slice(2), parse_mode: 'HTML', text: `🎯 <b>Tegdi!</b> ${esc(myName)} qoringizni oldi ❄️${hits > 1 ? `\n\nSiz jami <b>${hits} ta</b> do‘stingizga qor otdingiz ☃️` : ''}` };
        const r1 = await tg('sendMessage', note).catch(() => null);
        if (!(r1 && r1.ok) && moved()) await tg('sendMessage', note, OLD_TOKEN).catch(() => {});
      }
      return json({ ok: true });
    }
    // Club link: t.me/<bot>?start=club_<id> — tapping it makes you a member right away.
    const clm = text.match(/^\/start\s+club_(\d+)/);
    if (clm) {
      const c = await clubOf(+clm[1]);
      if (!c) { await tg('sendMessage', { chat_id: msg.chat.id, text: 'Bu klub topilmadi yoki yopilgan.', reply_markup: openKb() }); return json({ ok: true }); }
      const nm = [msg.from.first_name, msg.from.last_name].filter(Boolean).join(' ').slice(0, 60) || msg.from.username || 'Talaba';
      await q('INSERT INTO users (id, name, username) VALUES ($1,$2,$3) ON CONFLICT (id) DO NOTHING RETURNING 1 x', [me, nm, msg.from.username ? String(msg.from.username).toLowerCase().slice(0, 40) : null]);
      const ins = await q('INSERT INTO club_members (club_id, user_id) VALUES ($1,$2) ON CONFLICT DO NOTHING RETURNING 1 x', [c.id, me]);
      if (ins.rowCount) await clubWelcome(msg.chat.id, c);
      else await tg('sendMessage', { chat_id: msg.chat.id, parse_mode: 'HTML', text: `Siz allaqachon <b>${esc(c.name)}</b> klubi a’zosisiz ✓`, reply_markup: openKb() });
      return json({ ok: true });
    }
    // Event link: t.me/<bot>?start=ev_<id> — shows the event with the «Qatnashaman» button.
    const evm = text.match(/^\/start\s+ev_(\d+)/);
    if (evm) {
      const e = (await q('SELECT * FROM events WHERE id=$1', [+evm[1]])).rows[0];
      if (!e) { await tg('sendMessage', { chat_id: msg.chat.id, text: 'Bu tadbir topilmadi.', reply_markup: openKb() }); return json({ ok: true }); }
      const nm = [msg.from.first_name, msg.from.last_name].filter(Boolean).join(' ').slice(0, 60) || msg.from.username || 'Talaba';
      await q('INSERT INTO users (id, name, username) VALUES ($1,$2,$3) ON CONFLICT (id) DO NOTHING RETURNING 1 x', [me, nm, msg.from.username ? String(msg.from.username).toLowerCase().slice(0, 40) : null]);
      const custom = (await q('SELECT value FROM settings WHERE key=$1', ['event_caption_' + e.id])).rows[0];
      const kb = { inline_keyboard: [[{ text: '✅ Qatnashaman', callback_data: 'ev:' + e.id }]] };
      if (WEBAPP_URL) kb.inline_keyboard.push([{ text: 'UniVoice’ni ochish', web_app: { url: WEBAPP_URL } }]);
      await tg('sendMessage', { chat_id: msg.chat.id, parse_mode: 'HTML', text: custom ? custom.value : eventCaption(e), reply_markup: kb });
      return json({ ok: true });
    }
    const dmm = text.match(/^\/start\s+dm_(\d+)/);
    if (dmm) {
      const peerId = 'tg' + dmm[1];
      const peer = (await q('SELECT id, name, username FROM users WHERE id=$1', [peerId])).rows[0];
      if (!peer || !(await canContact(me, peerId))) {
        await tg('sendMessage', { chat_id: msg.chat.id, text: 'Bu talabaga yozish uchun avval tanishish so‘rovi qabul qilinishi kerak.', reply_markup: openKb() });
      } else if (peer.username) {
        await tg('sendMessage', { chat_id: msg.chat.id, text: `${firstName(peer.name)} bilan yozishish:`, reply_markup: { inline_keyboard: [[{ text: `✉️ ${firstName(peer.name)}ga yozish`, url: `https://t.me/${peer.username}` }]] } });
      } else {
        await q(`INSERT INTO dm_sessions (user_id, peer_id) VALUES ($1,$2) ON CONFLICT (user_id) DO UPDATE SET peer_id=$2, updated_at=now() RETURNING 1 x`, [me, peerId]);
        await tg('sendMessage', { chat_id: msg.chat.id, parse_mode: 'HTML', text: `✉️ Endi shu yerga yozgan xabarlaringiz <b>${esc(peer.name)}</b>ga bot orqali yetkaziladi (matn, rasm, ovozli xabar).\n\nYozishishni tugatish: /stop` });
      }
      return json({ ok: true });
    }
    if (text.startsWith('/stop')) {
      await q('DELETE FROM dm_sessions WHERE user_id=$1 RETURNING 1 x', [me]);
      await tg('sendMessage', { chat_id: msg.chat.id, text: 'Yozishish to‘xtatildi.', reply_markup: openKb() });
      return json({ ok: true });
    }
    if (!text.startsWith('/')) {
      const ses = (await q(`SELECT peer_id FROM dm_sessions WHERE user_id=$1 AND updated_at > now() - interval '7 days'`, [me])).rows[0];
      if (ses && (await canContact(me, ses.peer_id))) {
        const sender = (await q('SELECT id, name, username FROM users WHERE id=$1', [me])).rows[0] || { id: me, name: 'Talaba' };
        const head = await tg('sendMessage', { chat_id: ses.peer_id.slice(2), parse_mode: 'HTML', text: `✉️ <b>${esc(sender.name)}</b> sizga yozdi:`,
          reply_markup: { inline_keyboard: [[{ text: '↩️ Javob berish', url: dmLink(sender) }]] } });
        const cp = await tg('copyMessage', { chat_id: ses.peer_id.slice(2), from_chat_id: msg.chat.id, message_id: msg.message_id });
        await q('UPDATE dm_sessions SET updated_at=now() WHERE user_id=$1 RETURNING 1 x', [me]);
        await tg('sendMessage', { chat_id: msg.chat.id, text: cp && cp.ok ? '✓ Yetkazildi' : 'Xabar yetkazilmadi: u botni to‘xtatgan bo‘lishi mumkin.' });
        return json({ ok: true });
      }
    }
    if (text.startsWith('/vazifam')) {
      await ensurePositions();
      const hp = (await q("SELECT p.id, u.name FROM positions p JOIN users u ON u.id=p.holder_id WHERE p.holder_id=$1 ORDER BY (p.id LIKE 'm\\_%')", [me])).rows[0];
      if (hp) await sendOnboard(me, hp.id, hp.name);
      else await tg('sendMessage', { chat_id: msg.chat.id, text: 'Siz hozircha Kengash lavozimida emassiz. Vakansiyalar: ilova → Profil → Jamoa.', reply_markup: openKb() });
      return json({ ok: true });
    }
    if (text.startsWith('/start') || text.startsWith('/qollanma')) await sendGuide(msg.chat.id);
    if (!text.startsWith('/start')) await tg('sendMessage', { chat_id: msg.chat.id, text: 'Ilovani ochish uchun pastdagi tugmani bosing. Qo‘llanma videoni qayta ko‘rish: /qollanma', reply_markup: openKb() });
  }
  return json({ ok: true });
}

// ---- Bot move: the old bot answers everything with a button to the new one.
const MOVE_TEXT = () => `🔔 <b>UniVoice yangi botga ko‘chdi!</b>\n\nEndi bu yerda: @${BOT_USERNAME}\n\nYangi nima bor:\n💬 Davra — post yozing, kuzating, layk va repost qiling\n🔒 Anonim savol va muammolar\n💼 Karyera — sizga mos ish chiqsa, bot o‘zi xabar beradi\n\nProfilingiz va postlaringiz to‘liq saqlangan. Pastdagi tugmani bosing va «Start»ni bosing 👇`;
const moveKb = (tag) => ({ inline_keyboard: [[{ text: '🚀 Yangi botga o‘tish', url: `https://t.me/${BOT_USERNAME}?start=${tag || 'moved'}` }]] });
async function oldBotReply(upd) {
  const cb = upd.callback_query;
  if (cb) {
    await tg('answerCallbackQuery', { callback_query_id: cb.id, text: `Bot ko‘chdi: @${BOT_USERNAME}`, show_alert: true }, OLD_TOKEN).catch(() => {});
    if (cb.message) await tg('sendMessage', { chat_id: cb.message.chat.id, text: MOVE_TEXT(), parse_mode: 'HTML', reply_markup: moveKb() }, OLD_TOKEN).catch(() => {});
    return;
  }
  const msg = upd.message;
  if (!msg || !msg.chat || msg.chat.type !== 'private') return;
  await tg('sendMessage', { chat_id: msg.chat.id, text: MOVE_TEXT(), parse_mode: 'HTML', reply_markup: moveKb() }, OLD_TOKEN).catch(() => {});
}
// Sends the move notice from the OLD bot to everyone who ever used it. Runs only while settings 'migrate'='armed';
// 'migrate_to' = one tg id → a single test copy. Resumable: each person gets it once (reminders kind 'move1').
async function migrateJob() {
  const armed = (await q("SELECT value FROM settings WHERE key='migrate'")).rows[0];
  if (!armed || armed.value !== 'armed' || !moved()) return bad('not armed', 403);
  // Scheduled sends: nothing goes out before settings 'migrate_after' (ISO time).
  const after = ((await q("SELECT value FROM settings WHERE key='migrate_after'")).rows[0] || {}).value;
  if (after && Date.now() < Date.parse(after)) return json({ waiting: after });
  const to = ((await q("SELECT value FROM settings WHERE key='migrate_to'")).rows[0] || {}).value;
  const kind = 'move1';
  let rows;
  if (to) rows = [{ user_id: to }];
  else rows = (await q(`SELECT user_id FROM (SELECT user_id FROM bot_starts UNION SELECT id AS user_id FROM users WHERE id LIKE 'tg%') a
    EXCEPT SELECT user_id FROM reminders WHERE kind=$1`, [kind])).rows;
  const t0 = Date.now(); let sent = 0, failed = 0;
  for (const r of rows) {
    if (Date.now() - t0 > 40000) break;
    const t = await tg('sendMessage', { chat_id: String(r.user_id).replace(/^tg/, ''), text: MOVE_TEXT(), parse_mode: 'HTML', reply_markup: moveKb('moved') }, OLD_TOKEN).catch(() => null);
    const ok = !!(t && t.ok); ok ? sent++ : failed++;
    if (!to) await q('INSERT INTO reminders (user_id, kind, ok) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING RETURNING 1 x', [r.user_id, kind, ok]).catch(() => {});
    await new Promise((res) => setTimeout(res, 60));
  }
  if (to) await q("DELETE FROM settings WHERE key IN ('migrate','migrate_to') RETURNING 1 x").catch(() => {});
  const left = to ? 0 : Math.max(0, rows.length - sent - failed);
  if (!to && !left) await q("DELETE FROM settings WHERE key='migrate' RETURNING 1 x").catch(() => {});
  await q('INSERT INTO selftest (result) VALUES ($1) RETURNING 1 x', [JSON.stringify({ migrate: { sent, failed, left, test: !!to } })]).catch(() => {});
  return json({ sent, failed, left });
}

async function tgSetup() {
  const out = {};
  out.before = await tg('getWebhookInfo', {});
  out.webhook = await tg('setWebhook', { url: SELF_URL + '/tg/webhook', secret_token: hookSecret(BOT_TOKEN), allowed_updates: ['message', 'callback_query', 'my_chat_member'] });
  if (WEBAPP_URL) out.menu = await tg('setChatMenuButton', { menu_button: { type: 'web_app', text: 'Ochish', web_app: { url: WEBAPP_URL } } });
  out.commands = await tg('setMyCommands', { commands: [{ command: 'start', description: 'UniVoice ilovasini ochish' }, { command: 'qollanma', description: 'Qo‘llanma video' }, { command: 'vazifam', description: 'Lavozimim: vazifa va huquqlar' }] });
  out.desc = await tg('setMyShortDescription', { short_description: 'UniVoice — talabalar ijtimoiy tarmog‘i: Davra, klublar, tadbirlar, karyera.' });
  out.about = await tg('setMyDescription', { description: 'UniVoice — talabalar uchun ijtimoiy tarmoq.\n\n💬 Davra: yozing, kuzating, savol bering\n📅 Klublar, tadbirlar, volontyorlik\n💼 Karyera: mos ish chiqsa, bot xabar beradi\n\n«Start»ni bosing 👇' });
  out.me = await tg('getMe', {});
  if (moved()) {
    out.old_menu = await tg('setChatMenuButton', { menu_button: { type: 'default' } }, OLD_TOKEN).catch((e) => String(e));
    out.old_cmds = await tg('setMyCommands', { commands: [{ command: 'start', description: 'Yangi botga o‘tish' }] }, OLD_TOKEN).catch((e) => String(e));
    out.old_desc = await tg('setMyShortDescription', { short_description: 'Bot ko‘chdi: @' + BOT_USERNAME }, OLD_TOKEN).catch((e) => String(e));
  }
  try { const r = await fetch(SELF_URL + '/api/health'); out.selfcall = r.status + ' ' + (await r.text()).slice(0, 100); } catch (e) { out.selfcall = 'ERR ' + e.message; }
  await q('INSERT INTO selftest (result) VALUES ($1) RETURNING 1 x', [JSON.stringify({ tgsetup: out })]).catch(() => {});
  return json(out);
}

// ======================= ADMIN PANEL =======================
const TZ = 'Asia/Tashkent';
const REAL = "id NOT LIKE 'selftest%' AND id NOT LIKE 'tg99000000%'";
const FILLED = "(coalesce(major,'')<>'' AND (coalesce(year,'')<>'' OR cardinality(coalesce(interests,'{}'))>0 OR coalesce(teach,'')<>'' OR coalesce(learn,'')<>''))";
// Broadcast audiences: who receives a message from the admin panel.
const SEGMENTS = {
  all: `SELECT id user_id FROM users WHERE id LIKE 'tg%' AND ${REAL} UNION SELECT user_id FROM bot_starts WHERE user_id LIKE 'tg%' AND user_id NOT LIKE 'tg99000000%'`,
  app: `SELECT id user_id FROM users WHERE id LIKE 'tg%' AND ${REAL}`,
  noapp: `SELECT user_id FROM bot_starts b WHERE user_id NOT LIKE 'tg99000000%' AND NOT EXISTS (SELECT 1 FROM users u WHERE u.id=b.user_id)`,
  filled: `SELECT id user_id FROM users WHERE id LIKE 'tg%' AND ${REAL} AND ${FILLED}`,
  nofill: `SELECT id user_id FROM users WHERE id LIKE 'tg%' AND ${REAL} AND NOT ${FILLED}`,
  knights: `SELECT id user_id FROM users WHERE id LIKE 'tg%' AND knight_no IS NOT NULL`,
  volunteers: `SELECT id user_id FROM users WHERE id LIKE 'tg%' AND role='volunteer'`,
  team: `SELECT user_id FROM admins WHERE user_id LIKE 'tg%'`,
};
const SEG_LABELS = { all: 'Hammasi (bot + ilova)', app: 'Ilovani ochganlar', noapp: 'Faqat botga kirganlar', filled: 'Profili to‘liq', nofill: 'Profili to‘lmagan', knights: 'Asoschilar ✦', volunteers: 'Volontyorlar', team: 'Jamoa' };
// Admin text: HTML-escaped, *bold* and _italic_ allowed.
const fmtMsg = (t) => esc(t).replace(/\*([^*\n]+)\*/g, '<b>$1</b>').replace(/(^|\s)_([^_\n]+)_/g, '$1<i>$2</i>');

async function dashboard(days) {
  const d = Math.min(Math.max(days || 30, 7), 120);
  const one = async (s, ps = []) => (await q(s, ps)).rows[0];
  const all = async (s, ps = []) => (await q(s, ps)).rows;
  const [kpi, series, funnel, cats, statuses, kinds, majors, years, topProblems, referrers, events, broadcasts, recentUsers, recentPosts, hours, weekdays, interests, skills] = await Promise.all([
    one(`SELECT
      (SELECT count(*) FROM users WHERE ${REAL})::int users,
      (SELECT count(*) FROM users WHERE ${REAL} AND created_at >= date_trunc('day', now() AT TIME ZONE '${TZ}') AT TIME ZONE '${TZ}')::int users_today,
      (SELECT count(*) FROM users WHERE ${REAL} AND created_at > now() - interval '7 days')::int users_7d,
      (SELECT count(*) FROM users WHERE ${REAL} AND created_at BETWEEN now() - interval '14 days' AND now() - interval '7 days')::int users_prev7d,
      (SELECT count(*) FROM bot_starts WHERE user_id NOT LIKE 'tg99000000%')::int bot_starts,
      (SELECT count(*) FROM bot_starts WHERE user_id NOT LIKE 'tg99000000%' AND last_at > now() - interval '1 day')::int bot_active_1d,
      (SELECT count(*) FROM users WHERE ${REAL} AND ${FILLED})::int filled,
      (SELECT count(*) FROM users WHERE knight_no IS NOT NULL)::int knights,
      (SELECT count(*) FROM problems)::int posts,
      (SELECT count(*) FROM problems WHERE created_at > now() - interval '7 days')::int posts_7d,
      (SELECT count(*) FROM problems WHERE kind='muammo')::int problems,
      (SELECT count(*) FROM problems WHERE kind='muammo' AND status<>'hal')::int problems_open,
      (SELECT count(*) FROM problems WHERE kind='muammo' AND status='yangi')::int problems_new,
      (SELECT count(*) FROM problems WHERE kind='muammo' AND status='hal')::int problems_done,
      (SELECT round(avg(extract(epoch FROM resolved_at - created_at)/86400)::numeric,1) FROM problems WHERE status='hal' AND resolved_at IS NOT NULL)::float avg_resolve_days,
      (SELECT count(*) FROM votes)::int votes,
      (SELECT count(DISTINCT user_id) FROM votes)::int voters,
      (SELECT count(*) FROM events)::int events,
      (SELECT count(*) FROM events WHERE starts_at > now())::int events_upcoming,
      ((SELECT count(*) FROM rsvps) + (SELECT count(*) FROM event_guests))::int rsvps,
      (SELECT count(*) FROM referrals)::int referrals,
      (SELECT count(*) FROM referrals WHERE credited)::int referrals_credited,
      (SELECT count(*) FROM contact_requests)::int requests,
      (SELECT count(*) FROM contact_requests WHERE status='accepted')::int requests_accepted,
      (SELECT count(*) FROM contact_requests WHERE status='pending')::int requests_pending,
      (SELECT count(*) FROM users WHERE role='volunteer')::int volunteers,
      (SELECT coalesce(sum(hours),0) FROM service_log)::float service_hours,
      (SELECT count(*) FROM admins)::int admins,
      (SELECT count(*) FROM users WHERE role='leader')::int leaders,
      (SELECT count(*) FROM users WHERE last_seen > now() - interval '1 day')::int dau,
      (SELECT count(*) FROM users WHERE last_seen > now() - interval '7 days')::int wau,
      (SELECT count(*) FROM users WHERE last_seen > now() - interval '30 days')::int mau,
      (SELECT count(*) FROM problems WHERE kind='muammo' AND status='yangi' AND created_at < now() - interval '3 days')::int stale_new,
      (SELECT count(*) FROM problems WHERE kind IN ('savol','kerak') AND status<>'hal' AND created_at < now() - interval '7 days')::int stale_other,
      (SELECT count(*) FROM contact_requests WHERE status='pending' AND created_at < now() - interval '2 days')::int stale_requests,
      (SELECT count(*) FROM bot_starts b WHERE user_id NOT LIKE 'tg99000000%' AND NOT EXISTS (SELECT 1 FROM users u WHERE u.id=b.user_id))::int noapp,
      (SELECT count(*) FROM users WHERE id LIKE 'tg%' AND ${REAL} AND NOT ${FILLED})::int nofill,
      (SELECT count(*) FROM problems p WHERE p.status<>'hal' AND (SELECT count(*) FROM votes v WHERE v.problem_id=p.id) >= 10)::int hot,
      (SELECT count(*) FROM listings WHERE status='faol')::int listings_active,
      (SELECT count(*) FROM listings WHERE status='yashirin')::int listings_hidden,
      (SELECT count(*) FROM listings WHERE status='sotildi')::int listings_sold,
      (SELECT count(*) FROM market_wants)::int market_wants,
      (SELECT count(*) FROM listings l WHERE l.status='faol' AND EXISTS (SELECT 1 FROM market_reports r WHERE r.listing_id=l.id))::int listings_reported`),
    all(`SELECT to_char(g.dd,'YYYY-MM-DD') AS day,
      (SELECT count(*) FROM users u WHERE ${REAL.replace(/id/g, 'u.id')} AND (u.created_at AT TIME ZONE '${TZ}')::date = g.dd::date)::int users,
      (SELECT count(*) FROM bot_starts b WHERE (b.first_at AT TIME ZONE '${TZ}')::date = g.dd::date)::int starts,
      (SELECT count(*) FROM problems p WHERE (p.created_at AT TIME ZONE '${TZ}')::date = g.dd::date)::int posts,
      (SELECT count(*) FROM referrals r WHERE (r.created_at AT TIME ZONE '${TZ}')::date = g.dd::date)::int refs
      FROM generate_series((now() AT TIME ZONE '${TZ}')::date - ${d - 1}, (now() AT TIME ZONE '${TZ}')::date, interval '1 day') g(dd) ORDER BY 1`),
    one(`SELECT
      (SELECT count(*) FROM (SELECT user_id FROM bot_starts WHERE user_id NOT LIKE 'tg99000000%' UNION SELECT id FROM users WHERE id LIKE 'tg%' AND ${REAL}) x)::int reached,
      (SELECT count(*) FROM users WHERE ${REAL})::int opened,
      (SELECT count(*) FROM users WHERE ${REAL} AND ${FILLED})::int filled,
      (SELECT count(DISTINCT v.user_id) FROM votes v WHERE v.user_id NOT LIKE 'selftest%')::int voted,
      (SELECT count(DISTINCT author_id) FROM problems)::int posted,
      (SELECT count(*) FROM users WHERE knight_no IS NOT NULL)::int knights`),
    all(`SELECT category, count(*)::int n, count(*) FILTER (WHERE status='hal')::int done FROM problems WHERE kind='muammo' GROUP BY 1 ORDER BY 2 DESC`),
    all(`SELECT status, count(*)::int n FROM problems WHERE kind='muammo' GROUP BY 1`),
    all(`SELECT kind, count(*)::int n FROM problems GROUP BY 1 ORDER BY 2 DESC`),
    all(`SELECT coalesce(nullif(major,''),'Ko‘rsatilmagan') major, count(*)::int n FROM users WHERE ${REAL} GROUP BY 1 ORDER BY 2 DESC LIMIT 10`),
    all(`SELECT coalesce(nullif(year,''),'—') y, count(*)::int n FROM users WHERE ${REAL} GROUP BY 1 ORDER BY 1`),
    all(`SELECT p.id, p.title, p.kind, p.category, p.status, p.created_at, (SELECT count(*) FROM votes v WHERE v.problem_id=p.id)::int votes
      FROM problems p WHERE p.status<>'hal' ORDER BY votes DESC, p.created_at DESC LIMIT 8`),
    all(`SELECT u.id, u.name, u.username, count(*)::int total, count(*) FILTER (WHERE r.credited)::int credited
      FROM referrals r JOIN users u ON u.id=r.referrer_id GROUP BY u.id ORDER BY credited DESC, total DESC LIMIT 10`),
    all(`SELECT e.id, e.title, e.starts_at, e.place, e.capacity,
      (SELECT count(*) FROM rsvps r WHERE r.event_id=e.id)::int app, (SELECT count(*) FROM event_guests g WHERE g.event_id=e.id)::int bot,
      (SELECT count(*) FROM event_attendance a WHERE a.event_id=e.id AND a.came)::int came,
      (SELECT count(*) FROM event_attendance a WHERE a.event_id=e.id AND NOT a.came)::int missed
      FROM events e ORDER BY e.starts_at DESC LIMIT 10`),
    all(`SELECT kind, count(*) FILTER (WHERE ok)::int ok, count(*) FILTER (WHERE NOT ok)::int failed, max(sent_at) last_at,
      (SELECT value FROM settings s WHERE s.key='bcmeta_'||substr(r.kind,4)) meta
      FROM reminders r GROUP BY kind ORDER BY max(sent_at) DESC LIMIT 30`),
    all(`SELECT id, name, username, major, year, photo_url, created_at, knight_no FROM users WHERE ${REAL} ORDER BY created_at DESC LIMIT 12`),
    all(`SELECT p.id, p.title, p.kind, p.status, p.created_at, CASE WHEN p.anon THEN NULL ELSE u.name END author FROM problems p LEFT JOIN users u ON u.id=p.author_id ORDER BY p.created_at DESC LIMIT 8`),
    all(`SELECT extract(hour FROM created_at AT TIME ZONE '${TZ}')::int h, count(*)::int n FROM users WHERE ${REAL} GROUP BY 1 ORDER BY 1`),
    all(`SELECT extract(isodow FROM created_at AT TIME ZONE '${TZ}')::int d, count(*)::int n FROM users WHERE ${REAL} GROUP BY 1 ORDER BY 1`),
    all(`SELECT lower(i) tag, count(*)::int n FROM users, unnest(interests) i WHERE ${REAL} GROUP BY 1 ORDER BY 2 DESC LIMIT 12`),
    all(`SELECT 'teach' side, lower(teach) skill, count(*)::int n FROM users WHERE coalesce(teach,'')<>'' AND ${REAL} GROUP BY 2 UNION ALL
      SELECT 'learn', lower(learn), count(*)::int FROM users WHERE coalesce(learn,'')<>'' AND ${REAL} GROUP BY 2 ORDER BY 3 DESC LIMIT 20`),
  ]);
  return { generated_at: new Date().toISOString(), days: d, kpi, series, funnel, cats, statuses, kinds, majors, years, top_problems: topProblems, referrers, events, broadcasts, recent_users: recentUsers, recent_posts: recentPosts, hours, weekdays, interests, skills, knight_limit: KNIGHT_LIMIT, segments: SEG_LABELS };
}

async function adminRoute(p, m, url, body, uid, tu) {
  let mm;
  if (p === '/api/admin/dashboard' && m === 'GET') return json(await dashboard(parseInt(url.searchParams.get('days'))));

  // Full user list with activity numbers; filters run in SQL.
  if (p === '/api/admin/users' && m === 'GET') {
    const term = str(url.searchParams.get('q') || '', 60).replace(/^@/, '');
    const f = url.searchParams.get('filter') || 'all';
    const filters = { all: 'true', filled: FILLED, empty: `NOT ${FILLED}`, knight: 'knight_no IS NOT NULL', volunteer: "role='volunteer'", leader: "role='leader'",
      team: 'EXISTS (SELECT 1 FROM admins a WHERE a.user_id=u.id)', today: "created_at > now() - interval '1 day'", web: "id NOT LIKE 'tg%'" };
    filters.active = "last_seen > now() - interval '7 days'"; filters.sleeping = "(last_seen IS NULL OR last_seen < now() - interval '7 days')";
    const where = filters[f] || 'true';
    const r = await q(`SELECT u.id, u.name, u.username, u.major, u.year, u.interests, u.teach, u.learn, u.photo_url, u.created_at, u.knight_no, u.role, u.position, u.contact, u.last_seen,
      ${FILLED} filled, EXISTS (SELECT 1 FROM admins a WHERE a.user_id=u.id) team,
      (SELECT count(*) FROM problems p WHERE p.author_id=u.id)::int posts,
      (SELECT count(*) FROM votes v WHERE v.user_id=u.id)::int votes,
      (SELECT count(*) FROM votes v JOIN problems p ON p.id=v.problem_id WHERE p.author_id=u.id AND v.user_id<>u.id)::int votes_recv,
      (SELECT count(*) FROM referrals r WHERE r.referrer_id=u.id)::int invites,
      (SELECT count(*) FROM referrals r WHERE r.referrer_id=u.id AND r.credited)::int invites_ok,
      (SELECT count(*) FROM rsvps r WHERE r.user_id=u.id)::int events,
      (SELECT coalesce(sum(hours),0) FROM service_log s WHERE s.user_id=u.id)::float hours,
      (SELECT ru.name FROM referrals r JOIN users ru ON ru.id=r.referrer_id WHERE r.user_id=u.id) invited_by
      FROM users u WHERE ${REAL.replace(/id/g, 'u.id')} AND ${where}
      AND ($1='' OR u.name ILIKE '%'||$1||'%' OR u.username ILIKE '%'||$1||'%' OR u.major ILIKE '%'||$1||'%' OR u.id=$1)
      ORDER BY u.created_at DESC LIMIT 1000`, [term]);
    const users = r.rows.map((u) => ({ ...u, points: u.posts * 10 + u.votes_recv * 2 + u.invites_ok * 15 }));
    const botOnly = f === 'all' && !term ? (await q(`SELECT user_id id, first_at, last_at FROM bot_starts b WHERE user_id NOT LIKE 'tg99000000%' AND NOT EXISTS (SELECT 1 FROM users u WHERE u.id=b.user_id) ORDER BY first_at DESC`)).rows : [];
    return json({ users, bot_only: botOnly });
  }

  // Every post, including resolved ones; anonymous authors stay hidden even from admins.
  if (p === '/api/admin/problems' && m === 'GET') {
    const st = STATUSES.includes(url.searchParams.get('status')) ? url.searchParams.get('status') : '';
    const kind = KINDS.includes(url.searchParams.get('kind')) ? url.searchParams.get('kind') : '';
    const cat = CATS.includes(url.searchParams.get('cat')) ? url.searchParams.get('cat') : '';
    const term = str(url.searchParams.get('q') || '', 80);
    const r = await q(`SELECT p.id, p.kind, p.title, p.body, p.category, p.status, p.created_at, p.resolved_at, p.anon, p.assigned_pos,
      CASE WHEN p.anon THEN NULL ELSE u.name END author, CASE WHEN p.anon THEN NULL ELSE u.username END author_username, CASE WHEN p.anon THEN NULL ELSE u.id END author_id,
      (SELECT count(*) FROM votes v WHERE v.problem_id=p.id)::int votes
      FROM problems p LEFT JOIN users u ON u.id=p.author_id
      WHERE ($1='' OR p.status=$1) AND ($2='' OR p.kind=$2) AND ($3='' OR p.category=$3) AND ($4='' OR p.title ILIKE '%'||$4||'%' OR p.body ILIKE '%'||$4||'%')
      ORDER BY p.created_at DESC LIMIT 500`, [st, kind, cat, term]);
    return json({ problems: r.rows, categories: CATS, statuses: STATUSES, kinds: KINDS });
  }

  // Edit an event's fields (title, time, place, capacity, group link).
  if ((mm = p.match(/^\/api\/admin\/events\/(\d+)$/)) && m === 'PATCH') {
    const starts = body.starts_at ? new Date(body.starts_at) : null;
    if (starts && isNaN(starts)) return bad('Sana noto‘g‘ri');
    const link = str(body.link, 200);
    if (link && !/^https:\/\/t\.me\//.test(link)) return bad('Guruh havolasi https://t.me/ bilan boshlansin');
    const r = await q(`UPDATE events SET title=coalesce(nullif($1,''),title), description=$2, starts_at=coalesce($3::timestamptz,starts_at), place=$4,
      capacity=$5, link=nullif($6,'') WHERE id=$7 RETURNING id`,
      [str(body.title, 120), str(body.description, 1000), starts ? starts.toISOString() : null, str(body.place, 80), Math.max(0, parseInt(body.capacity) || 0), link, +mm[1]]);
    if (!r.rowCount) return bad('Tadbir topilmadi', 404);
    return json({ ok: true });
  }

  // Market moderation: every listing with its reports; the team reopens, hides, or deletes.
  if (p === '/api/admin/market' && m === 'GET') {
    const st = ['faol', 'yashirin', 'sotildi'].includes(url.searchParams.get('status')) ? url.searchParams.get('status') : '';
    const rep = url.searchParams.get('reported') === '1';
    const term = str(url.searchParams.get('q') || '', 60);
    const r = await q(`SELECT l.id, l.title, l.description, l.price, l.category, l.condition, l.status, l.created_at, l.sold_at,
      u.id seller_id, u.name seller, u.username seller_username,
      (SELECT coalesce(json_agg(id ORDER BY pos), '[]') FROM listing_photos ph WHERE ph.listing_id=l.id) photos,
      (SELECT count(*) FROM market_wants w WHERE w.listing_id=l.id)::int wants,
      (SELECT coalesce(json_agg(json_build_object('reason', mr.reason, 'at', mr.created_at) ORDER BY mr.created_at DESC), '[]') FROM market_reports mr WHERE mr.listing_id=l.id) reports
      FROM listings l JOIN users u ON u.id=l.seller_id
      WHERE ($1='' OR l.status=$1) AND (NOT $2 OR EXISTS (SELECT 1 FROM market_reports mr WHERE mr.listing_id=l.id))
        AND ($3='' OR l.title ILIKE '%'||$3||'%' OR l.description ILIKE '%'||$3||'%' OR u.name ILIKE '%'||$3||'%')
      ORDER BY (l.status='yashirin') DESC, l.created_at DESC LIMIT 300`, [st, rep, term]);
    return json({ listings: r.rows });
  }
  if ((mm = p.match(/^\/api\/admin\/market\/(\d+)$/)) && m === 'POST') {
    const id = +mm[1];
    const l = (await q('SELECT id, title, seller_id, status FROM listings WHERE id=$1', [id])).rows[0];
    if (!l) return bad('E’lon topilmadi', 404);
    if (body.action === 'reopen') {
      // Reviewed and fine: back on the market, old reports cleared so they don't re-hide it.
      await q("UPDATE listings SET status='faol', sold_at=NULL, updated_at=now() WHERE id=$1 RETURNING 1 x", [id]);
      await q('DELETE FROM market_reports WHERE listing_id=$1 RETURNING 1 x', [id]);
      if (l.status === 'yashirin') await notify(l.seller_id, `✅ «${esc(l.title)}» e’loningiz jamoa tomonidan tekshirildi va qayta Market’ga chiqdi.`);
      return json({ ok: true, status: 'faol' });
    }
    if (body.action === 'hide') {
      await q("UPDATE listings SET status='yashirin', updated_at=now() WHERE id=$1 RETURNING 1 x", [id]);
      const why = str(body.reason, 200);
      await notify(l.seller_id, `⚠️ «${esc(l.title)}» e’loningiz UniVoice jamoasi tomonidan yashirildi.${why ? '\nSabab: ' + esc(why) : ''}`);
      return json({ ok: true, status: 'yashirin' });
    }
    return bad('Noto‘g‘ri amal');
  }

  // Segment sizes for the broadcast form.
  if (p === '/api/admin/segments' && m === 'GET') {
    const out = {};
    await Promise.all(Object.keys(SEGMENTS).map(async (k) => { out[k] = (await q(`SELECT count(*)::int n FROM (${SEGMENTS[k]}) x`)).rows[0].n; }));
    return json({ sizes: out, labels: SEG_LABELS });
  }

  // Broadcast: to='me' sends one test copy; to='all' sends to the segment.
  // Each message+segment has a fixed id, so pressing again resumes instead of sending twice.
  if (p === '/api/admin/broadcast' && m === 'POST') {
    const text = str(body.text, 3500);
    if (text.length < 3) return bad('Xabar matnini yozing');
    const seg = SEGMENTS[body.segment] ? body.segment : 'all';
    const withBtn = body.button !== false;
    const html = fmtMsg(text);
    const reply_markup = withBtn ? openKb() : undefined;
    if (body.to !== 'all') {
      if (!tu || !tu.id) return bad('Sinov xabari uchun panelni Telegram ichida oching');
      const t = await tg('sendMessage', { chat_id: tu.id, text: html, parse_mode: 'HTML', reply_markup, disable_web_page_preview: true });
      return json({ test: true, ok: !!(t && t.ok), error: t && !t.ok ? t.description : undefined });
    }
    const hash = createHash('sha256').update(seg + '\n' + text).digest('hex').slice(0, 12);
    const kind = 'bc_' + hash;
    await q(`INSERT INTO settings (key,value) VALUES ($1,$2) ON CONFLICT (key) DO NOTHING RETURNING 1 x`,
      ['bcmeta_' + hash, JSON.stringify({ text: text.slice(0, 300), segment: seg, by: uid || 'key', at: new Date().toISOString() })]);
    const rows = (await q(`${SEGMENTS[seg]} EXCEPT SELECT user_id FROM reminders WHERE kind=$1`, [kind])).rows;
    const res = { id: hash, sent: 0, failed: 0, remaining: 0, total: rows.length };
    const started = Date.now();
    for (const r of rows) {
      if (Date.now() - started > 45000) { res.remaining = rows.length - res.sent - res.failed; break; }
      const t = await tg('sendMessage', { chat_id: r.user_id.slice(2), text: html, parse_mode: 'HTML', reply_markup, disable_web_page_preview: true }).catch(() => null);
      if (t && t.error_code === 429) { res.remaining = rows.length - res.sent - res.failed; break; }
      const ok = !!(t && t.ok); res[ok ? 'sent' : 'failed']++;
      await q('INSERT INTO reminders (user_id, kind, ok) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING RETURNING 1 x', [r.user_id, kind, ok]);
      await new Promise((z) => setTimeout(z, 45));
    }
    return json(res);
  }

  // Raw CSV-ready export of one table the admin may need offline.
  if ((mm = p.match(/^\/api\/admin\/export\/(users|problems|referrals|requests|market)$/)) && m === 'GET') {
    const sqls = {
      users: `SELECT id, name, username, major, year, array_to_string(interests,'; ') interests, teach, learn, knight_no, role, position, created_at FROM users WHERE ${REAL} ORDER BY created_at`,
      problems: `SELECT p.id, p.kind, p.category, p.status, p.title, p.body, CASE WHEN p.anon THEN 'Anonim' ELSE u.name END author, (SELECT count(*) FROM votes v WHERE v.problem_id=p.id)::int votes, p.created_at, p.resolved_at FROM problems p LEFT JOIN users u ON u.id=p.author_id ORDER BY p.id`,
      referrals: `SELECT ru.name referrer, u.name invited, r.credited, r.created_at FROM referrals r LEFT JOIN users ru ON ru.id=r.referrer_id LEFT JOIN users u ON u.id=r.user_id ORDER BY r.created_at`,
      market: `SELECT l.id, l.title, l.category, l.condition, l.price, l.status, u.name seller, u.username, (SELECT count(*) FROM market_wants w WHERE w.listing_id=l.id)::int wants, l.created_at, l.sold_at FROM listings l LEFT JOIN users u ON u.id=l.seller_id ORDER BY l.id`,
      requests: `SELECT c.id, f.name from_name, t.name to_name, c.status, c.created_at, c.answered_at FROM contact_requests c LEFT JOIN users f ON f.id=c.from_id LEFT JOIN users t ON t.id=c.to_id ORDER BY c.id`,
    };
    return json({ rows: (await q(sqls[mm[1]])).rows });
  }
  return null;
}

// ---- UniVoice jamoasi: positions, vacancies, heads (Konstitutsiya, 2-tahrir)
// Each muammo category routes to one position; '@fac' means the author's faculty Head.
const CAT_ROUTE = {
  "O'quv jarayoni": '@fac', 'Ustozlar bilan': '@fac', Infratuzilma: 'dorm', Yotoqxona: 'dorm', 'Oshxona va bufet': 'dorm',
  Sport: 'sport', Tadbirlar: 'culture', 'Karyera va amaliyot': 'career', "Startap va g'oyalar": 'startup',
  'Hamkorlik va chegirma': 'pr', 'Platforma (bot/sayt)': 'cto', 'Huquq va adolat': 'legal', Boshqa: 'vp',
};
const FACULTIES = [
  ['bm', 'BM', 'Business Management', /^(bm|business management|biznes boshqaruv)/i],
  ['ba', 'BA', 'Business Administration', /^(ba|business administration)/i],
  ['elt', 'ELT', 'ELT', /^(elt|english)/i],
  ['tm', 'TM', 'Tourism Management', /^(tm|tour|turizm|turozm)/i],
  ['aaf', 'AAF', 'Accounting & Finance', /^(aaf|accounting|finance|moliya)/i],
  ['it', 'IT', 'IT', /^(it|information)/i],
];
const facultyOf = (major) => { const f = FACULTIES.find((x) => x[3].test(String(major || '').trim())); return f ? f[1] : null; };
const facPos = (major) => { const f = FACULTIES.find((x) => x[3].test(String(major || '').trim())); return f ? f[0] : null; };
const EVENT_POS = ['culture', 'sport', 'startup', 'career', 'vol', 'pr'];

const P_ = (id, block, emoji, title, o) => { const x = { id, block, emoji, title, faculty: null, full: false, rights: [], ...o }; if (!/Profil to‘liq/.test(x.req)) x.req = 'Profil to‘liq (yo‘nalish va kurs). ' + x.req; return x; };
const FAC_DUTY = (name) => `${name} talabalarining akademik va kundalik masalalari, o‘quv jarayoni va ustozlar bilan bog‘liq murojaatlar, fakultet ichidagi amaliy loyihalar.`;
const POSITIONS = [
  P_('president', 'exec', '🔥', 'Prezident', { full: true, hours: '8–10 soat', req: 'Kamida 2-kurs, akademik qarzdorlik yo‘q.',
    duty: 'Parlamentning umumiy strategiyasi, rektorat oldida vakillik, Kengash yig‘ilishlarini olib borish, oylik ochiq hisobot.',
    rights: ['Barcha bo‘limlarni ko‘rish va boshqarish (to‘liq admin)', 'Kengash yig‘ilishini chaqirish; ovozlar teng bo‘lsa hal qiluvchi ovoz', '500 000 – 3 000 000 so‘mgacha xarajatni AAF Head bilan tasdiqlash'] }),
  P_('vp', 'exec', '🛡', 'Vitse-prezident', { full: true, hours: '6–8 soat', req: 'Kamida 2-kurs.',
    duty: 'Head’lar faoliyati va muddatlar nazorati, «Boshqa» toifasidagi murojaatlarni saralash, Prezident o‘rnini bosish.',
    rights: ['Barcha bo‘limlarni ko‘rish va boshqarish (to‘liq admin)', 'Bo‘sh lavozim murojaatlarini vaqtincha yuritish', 'Head’lar o‘rtasidagi nizoda vositachilik (80-modda)'] }),
  ...FACULTIES.map(([id, code, name], i) => P_(id, 'fac', ['💣', '💼', '⚡️', '✈️', '📥', '💻'][i], code === 'IT' ? 'IT Faculty Head' : code + ' Head', {
    faculty: code, hours: '4–5 soat', req: `${name} yo‘nalishi talabasi.`,
    duty: FAC_DUTY(name) + (code === 'AAF' ? ' Qo‘shimcha: Parlament g‘aznachisi — byudjet va oylik moliya reyestri.' : code === 'ELT' ? ' Debating va speaking klublar.' : code === 'TM' ? ' Amaliyot, mehmondo‘stlik va sayohat loyihalari.' : code === 'IT' ? ' Laboratoriyalar holati va texnik to‘garaklar.' : ''),
    rights: code === 'AAF' ? ['Faqat o‘z fakultetingiz talabalarining O‘quv va Ustoz murojaatlari sizga keladi', '500 000 so‘mgacha xarajatni Head bilan birga tasdiqlash (66-modda)', 'O‘z xarajatingizni o‘zingiz tasdiqlay olmaysiz'] : ['Faqat o‘z fakultetingiz talabalarining O‘quv va Ustoz murojaatlari sizga keladi'] })),
  P_('legal', 'tech', '⚖️', 'Legal & Ethics Head', { hours: '3–4 soat', req: 'Xolis, Prezident juftligi a’zosi emas.',
    duty: 'Konstitutsiya va odob-axloq nazorati, saylov xolisligi, strike shikoyatlari va «Huquq va adolat» murojaatlari.',
    rights: ['Prezident va Asoschiga bo‘ysunmaysiz (47-modda)', 'Qarorga 48 soat ichida asosli veto qo‘yish (48-modda)', 'Admin harakatlari jurnalini ko‘rish (5-modda)', 'Strike shikoyatlarini ko‘rib chiqish (53-modda)'] }),
  P_('hr', 'tech', '🎖', 'HR & Talent Head', { full: true, hours: '5–6 soat', req: 'Muloqotchan, adolatli, jadval bilan ishlay oladi.',
    duty: 'Jamoa intizomi, strike reyestri, vakansiyalar va nomzodlar zaxirasi.',
    rights: ['Barcha bo‘limlarni ko‘rish (to‘liq admin)', 'Vakansiya ochish, arizalarni ko‘rish, suhbatga chaqirish', 'Strike qayd etish (51-modda)'] }),
  P_('cto', 'tech', '🛠', 'Platform Tech Lead (CTO)', { hours: '8–10 soat', req: 'JavaScript/Node.js, Git; Telegram Bot API tajribasi afzal. Asoschi roziligi kerak.',
    duty: 'Bot va sayt kodi, serverlar xavfsizligi, ovoz berish daxlsizligi, «Platforma» murojaatlari.',
    rights: ['Platforma texnik xatolari bo‘yicha murojaatlar sizga keladi', 'Fors-majorda platformani zaxira nusxadan tiklash (78-modda)'] }),
  P_('data', 'tech', '📊', 'Analytics & Data Head', { hours: '4–5 soat', req: 'Excel / Google Sheets, raqamlar bilan ishlash.',
    duty: 'Murojaatlar va ovozlar statistikasi, Head’larning oylik KPI bali, moliya reyestrini tekshirish.',
    rights: ['Oylik KPI’ni e’lon qilish (57-modda)', 'AAF reyestrini tekshirib xulosa berish (67-modda)'] }),
  P_('vol', 'tech', '🔗', 'Volunteer Head', { hours: '4–5 soat', req: 'Tadbir tashkil qilish tajribasi.',
    duty: 'Volontyorlar bazasi, ularni tadbir va vazifalarga taqsimlash.', rights: ['Tadbir yaratish va ishtirokchilarni ko‘rish'] }),
  P_('dorm', 'life', '🏡', 'Dormitory & Social Head', { hours: '4–5 soat', req: 'Yotoqxonada yashovchi talaba afzal.',
    duty: 'Yotoqxona, infratuzilma, oshxona va bufet narxlari, tozalik va maishiy muammolar.',
    rights: ['Yotoqxona, Infratuzilma, Oshxona murojaatlari sizga keladi'] }),
  P_('sport', 'life', '🏆', 'Sport Head', { hours: '4–5 soat', req: 'Sportga qiziqish, tashkilotchilik.',
    duty: 'Universitet sport ligalari, turnirlar, sog‘lom turmush loyihalari.', rights: ['Sport murojaatlari sizga keladi', 'Tadbir yaratish'] }),
  P_('culture', 'life', '🎭', 'Culture & Events Head', { hours: '5–6 soat', req: 'Tadbir tashkil qilish tajribasi.',
    duty: 'Festivallar, konsertlar, Zakovat va madaniy kechalar.', rights: ['Tadbirlar murojaatlari sizga keladi', 'Tadbir yaratish va e’lon qilish'] }),
  P_('startup', 'grow', '🚀', 'Innovation & Startups Head', { hours: '4–5 soat', req: 'Startap yoki xakaton tajribasi.',
    duty: 'Talabalarning startap g‘oyalari, xakatonlar va pitch day’lar.', rights: ['Startap murojaatlari sizga keladi', 'Tadbir yaratish'] }),
  P_('pr', 'grow', '🤝', 'Partnership & PR Head', { hours: '5–6 soat', req: 'Muzokara qila oladi, ishonchli muloqot.',
    duty: 'Kafe, o‘quv markazlari va brendlar bilan hamkorlik, chegirmalar va homiylik.', rights: ['Hamkorlik murojaatlari sizga keladi', 'Homiylik shartnomasini tayyorlash (68-modda)', 'Tadbir yaratish'] }),
  P_('career', 'grow', '💼', 'Career & Internship Head', { hours: '3–4 soat', req: 'Kompaniyalar bilan aloqa, LinkedIn.',
    duty: 'Bo‘sh ish o‘rinlari, stajirovkalar va rezyume bazasi.', rights: ['Karyera murojaatlari sizga keladi', 'Tadbir yaratish'] }),
  P_('media', 'grow', '💡', 'Media Head', { hours: '5–6 soat', req: 'Portfolio: SMM, foto, video yoki dizayn.',
    duty: 'SMM, foto/video hisobotlar, Parlament ishini ochiq yoritish.', rights: ['Kanal uchun kontent tayyorlash va e’lon qilish'] }),
];
// Media jamoasi: team seats under Media Head. Not Kengash seats, no admin access; only full admins decide on them.
const T_ = (id, emoji, title, duty, req) => P_(id, 'mteam', emoji, title, { team: 'media', hours: '3–5 soat', duty, req });
POSITIONS.push(
  T_('m_video', '🎬', 'Videograf / montajchi', 'Reels va tadbir videolarini suratga olish va montaj qilish.', 'Telefon yoki kamerada video olish, CapCut / Premiere. Ishlaringizdan namuna.'),
  T_('m_photo', '📸', 'Fotograf', 'Tadbirlardan foto hisobot, jamoa va kampus suratlari.', 'Foto olish va qayta ishlash (Lightroom). Portfolio.'),
  T_('m_design', '🎨', 'Dizayner', 'Postlar, afishalar, stikerlar va brend materiallari.', 'Figma / Canva / Photoshop. Ishlaringizdan namuna.'),
  T_('m_smm', '📱', 'SMM menejer', 'Kanal va Instagram, post jadvali, auditoriya o‘sishi.', 'SMM tajribasi yoki o‘z sahifangiz natijalari.'),
  T_('m_copy', '✍️', 'Kopirayter', 'Post matnlari, e’lonlar va bot xabarlari.', 'Savodli va qiziqarli yozish. 2–3 ta matn namunasi.'),
);
const POS = Object.fromEntries(POSITIONS.map((p, i) => [p.id, { ...p, sort: i }]));
const BLOCKS = { exec: 'Oliy boshqaruv', fac: 'Fakultet yetakchilari', tech: 'Nazorat, tizim va intizom', life: 'Talabalar hayoti', grow: 'Biznes va rivojlanish', mteam: 'Media jamoasi' };
const TEAM_DUTY = ['Media jamoasi topshiriqlarini kelishilgan muddatda bajarish', 'Haftalik kontent rejasiga qatnashish', 'Ishlarni faqat UniVoice nomidan, kelishilgan uslubda e’lon qilish', 'Talabalar suratini ularning roziligi bilan ishlatish'];
const TEAM_RIGHTS = ['✧ jamoa a’zosi belgisi va xizmat daftari (soatlar hisobi)', 'Ishlaringizni o‘z portfoliongizda ko‘rsatish (9-modda)', 'Jamoa tadbirlarida qatnashish', 'Istalgan vaqt xabar berib jamoadan chiqish'];
const COMMON_DUTY = [
  'Sizga kelgan murojaatni <b>48 soat</b> ichida ko‘rib chiqing: «Qabul qilindi» yoki asosli rad (50-modda).',
  '5 ish kunida reja va talabaga javob, 30 kunda hal qiling yoki rektoratga uzating.',
  'Sizga tegishli bo‘lmagan murojaatni 24 soatda tegishli Head’ga yo‘naltiring.',
  'Oyiga kamida bitta yozma hisobot, Kengash yig‘ilishlarining kamida 75 foiziga qatnashish.',
  'O‘z o‘rningizga bitta zaxira nomzod tayyorlang.',
  'Anonim muallifni aniqlashga urinmang, shaxsiy ma’lumotni sir saqlang (18–20-moddalar).',
];
const COMMON_RIGHTS = [
  'O‘z murojaatlaringiz holatini o‘zgartirish — muallifga bot o‘zi xabar beradi',
  'Murojaatni boshqa Head’ga yo‘naltirish',
  'Kengashda ovoz berish va masala kiritish',
  'Strike ustidan 72 soat ichida shikoyat (53-modda)',
  'Imtihon, kasallik va ta’tilda muddatlar to‘xtaydi (52-modda)',
  '14 kun oldin xabar berib iste’foga chiqish (37-modda)',
];
const catsOf = (pid) => Object.keys(CAT_ROUTE).filter((c) => CAT_ROUTE[c] === pid || (CAT_ROUTE[c] === '@fac' && POS[pid] && POS[pid].faculty));
function posBrief(pid) {
  const p = POS[pid];
  if (p.team) return { ...p, block_name: BLOCKS[p.block], cats: [], common_duty: TEAM_DUTY, common_rights: TEAM_RIGHTS };
  return { ...p, block_name: BLOCKS[p.block], cats: catsOf(pid), common_duty: COMMON_DUTY.map((s) => s.replace(/<\/?b>/g, '')), common_rights: COMMON_RIGHTS };
}
function onboardText(pid, name) {
  const p = POS[pid], cats = catsOf(pid);
  if (p.team) return `✧ <b>Tabriklaymiz, ${esc(firstName(name))}!</b>\nSiz UniVoice <b>Media jamoasi</b>ga <b>${esc(p.emoji + ' ' + p.title)}</b> sifatida qabul qilindingiz.

<b>Vazifangiz</b>
${esc(p.duty)}

<b>Mas’uliyatingiz</b>
${TEAM_DUTY.map((s) => '• ' + esc(s)).join('\n')}

<b>Huquqlaringiz</b>
${TEAM_RIGHTS.map((s) => '• ' + esc(s)).join('\n')}

Jamoa a’zosi siz bilan tez orada bog‘lanadi. Bu eslatmani qayta olish: /vazifam`;
  return `🎖 <b>Tabriklaymiz, ${esc(firstName(name))}!</b>\nSiz UniVoice jamoasining <b>${esc(p.emoji + ' ' + p.title)}</b> lavozimiga tayinlandingiz.

<b>Vazifangiz</b>
${esc(p.duty)}

<b>Sizga keladigan murojaatlar</b>
${p.full ? 'Siz to‘liq adminsiz: barcha murojaatlarni ko‘rasiz.' : cats.length ? (p.faculty ? `Faqat ${p.faculty} talabalaridan: ` : '') + cats.map((c) => '«' + esc(c) + '»').join(', ') : 'Sizga murojaatlar avtomatik kelmaydi; boshqa Head’lar sizga yo‘naltirishi mumkin.'}
Yangi murojaat tushishi bilan bot sizga yozadi.

<b>Mas’uliyatingiz</b>
${COMMON_DUTY.map((s) => '• ' + s).join('\n')}

<b>Huquqlaringiz</b>
${[...p.rights.map(esc), ...COMMON_RIGHTS].map((s) => '• ' + s).join('\n')}

⚠️ Dastlabki 30 kun — sinov muddati (36-modda). Bir semestrda 3 strike — lavozimdan avtomatik ozod qilinish (54-modda).

Ishni boshlash: ilovada <b>Profil → Mening bo‘limim</b>. Bu eslatmani qayta olish: /vazifam`;
}
const headKb = () => (WEBAPP_URL ? { inline_keyboard: [[{ text: '🎖 Mening bo‘limim', web_app: { url: WEBAPP_URL.replace(/[?#].*$/, '') + '?open=bolim' } }]] } : undefined);
const sendOnboard = (uid, pid, name) => (uid && uid.startsWith('tg') ? tg('sendMessage', { chat_id: uid.slice(2), parse_mode: 'HTML', text: onboardText(pid, name), reply_markup: headKb() }).catch(() => {}) : null);

let posReady = false;
async function ensurePositions() {
  if (posReady) return;
  const L = POSITIONS;
  await q(`INSERT INTO positions (id,block,emoji,title,duty,req,hours,faculty,full_access,sort)
    SELECT * FROM unnest($1::text[],$2::text[],$3::text[],$4::text[],$5::text[],$6::text[],$7::text[],$8::text[],$9::bool[],$10::int[])
    ON CONFLICT (id) DO UPDATE SET block=EXCLUDED.block, emoji=EXCLUDED.emoji, title=EXCLUDED.title, duty=EXCLUDED.duty, req=EXCLUDED.req,
      hours=EXCLUDED.hours, faculty=EXCLUDED.faculty, full_access=EXCLUDED.full_access, sort=EXCLUDED.sort RETURNING 1 x`,
  [L.map((p) => p.id), L.map((p) => p.block), L.map((p) => p.emoji), L.map((p) => p.title), L.map((p) => p.duty), L.map((p) => p.req), L.map((p) => p.hours),
    L.map((p) => p.faculty), L.map((p) => !!p.full), L.map((p, i) => i)]);
  posReady = true;
}
async function holderOf(pid) { return pid ? (await q('SELECT holder_id FROM positions WHERE id=$1', [pid])).rows[0]?.holder_id || null : null; }
async function fullAdmins() { return (await q("SELECT user_id FROM admins WHERE scope IS NULL AND user_id LIKE 'tg%'")).rows.map((r) => r.user_id); }

// Picks the Head for a new muammo and tells them; vacant seats fall back to the Vitse-prezident.
async function routeProblem(id, category, authorId, title) {
  let pid = CAT_ROUTE[category] || 'vp';
  if (pid === '@fac') pid = facPos((await q('SELECT major FROM users WHERE id=$1', [authorId])).rows[0]?.major) || 'vp';
  await q('UPDATE problems SET assigned_pos=$1, routed_at=now() WHERE id=$2 RETURNING 1 x', [pid, id]);
  await pingHead(pid, id, title, category);
  return pid;
}
// Moves a muammo up the ladder as votes come in; each step happens once.
async function ladderCheck(id, n) {
  if (n >= REVIEW_AT) {
    const up = await q("UPDATE problems SET status='qabul' WHERE id=$1 AND status='yangi' RETURNING author_id, title, assigned_pos", [id]);
    if (up.rowCount) {
      const pr = up.rows[0];
      await notify(pr.author_id, `📥 Murojaatingiz <b>${REVIEW_AT} ta ovoz</b> to‘pladi va <b>ko‘rib chiqilmoqda</b>:\n«${esc(pr.title)}»\n\nJamoa 24 soat ichida javob yozadi.`);
      const to = new Set(await fullAdmins());
      const h = await holderOf(pr.assigned_pos); if (h) to.add(h);
      for (const u of to) await tg('sendMessage', { chat_id: u.slice(2), parse_mode: 'HTML', reply_markup: headKb(),
        text: `⏱ <b>${REVIEW_AT} ovoz — javob kerak</b>\n«${esc(pr.title)}»\n\nHolat avtomatik «Ko‘rib chiqilmoqda»ga o‘tdi. 24 soat ichida postga jamoa nomidan izoh yozing.` }).catch(() => {});
    }
  }
  if (n >= DEKANAT_AT) {
    const up = await q('UPDATE problems SET dekanat_at=now() WHERE id=$1 AND dekanat_at IS NULL RETURNING author_id, title', [id]);
    if (up.rowCount) {
      await notify(up.rows[0].author_id, `🏛 Murojaatingiz <b>${DEKANAT_AT} ta ovoz</b> to‘pladi — jamoa uni dekanatga olib chiqadi:\n«${esc(up.rows[0].title)}»`);
      for (const u of await fullAdmins()) await tg('sendMessage', { chat_id: u.slice(2), parse_mode: 'HTML',
        text: `🏛 <b>${DEKANAT_AT} ovoz</b>: «${esc(up.rows[0].title)}»\nBu murojaatni dekanatga olib chiqish vaqti keldi.` }).catch(() => {});
    }
  }
}
async function pingHead(pid, id, title, category, from) {
  const holder = (await holderOf(pid)) || (pid !== 'vp' ? await holderOf('vp') : null);
  if (!holder) return;
  await tg('sendMessage', { chat_id: holder.slice(2), parse_mode: 'HTML', reply_markup: headKb(),
    text: `📥 <b>Sizga yangi murojaat</b>${from ? ` (${esc(from)} yo‘naltirdi)` : ''}\n«${esc(title)}»\nToifa: ${esc(category || '—')}${holder !== (await holderOf(pid)) ? `\n\n${esc(POS[pid].title)} lavozimi bo‘sh, shuning uchun sizga keldi.` : ''}\n\n⏱ 48 soat ichida ko‘rib chiqing.` }).catch(() => {});
}

async function assignHolder(pid, userId, by, notifyIt = true) {
  const p = POS[pid];
  const cur = (await q('SELECT holder_id FROM positions WHERE id=$1', [pid])).rows[0];
  if (cur && cur.holder_id && cur.holder_id !== userId) await releaseHolder(pid, false);
  // One seat per person (25-modda): leaving any other seat first.
  for (const o of (await q('SELECT id FROM positions WHERE holder_id=$1 AND id<>$2', [userId, pid])).rows) if (!!POS[o.id].team === !!p.team) await releaseHolder(o.id, false);
  await q('UPDATE positions SET holder_id=$1, holder_since=now(), open=false WHERE id=$2 RETURNING 1 x', [userId, pid]);
  await q('UPDATE users SET position=$1 WHERE id=$2 RETURNING 1 x', [p.title, userId]);
  if (p.team) await q("UPDATE users SET role='volunteer' WHERE id=$1 AND role IS NULL RETURNING 1 x", [userId]);
  // Full-access seats are plain admins; every other Head is scoped to their own seat (the Founder stays full).
  if (!p.team) await q(`INSERT INTO admins (user_id, added_by, scope) VALUES ($1,$2,$3)
    ON CONFLICT (user_id) DO UPDATE SET scope = CASE WHEN (SELECT title FROM users WHERE id=$1)='Founder' THEN NULL ELSE EXCLUDED.scope END RETURNING 1 x`, [userId, by || 'key', p.full ? null : pid]);
  if (p.full && !p.team) await q('UPDATE admins SET scope=NULL WHERE user_id=$1 RETURNING 1 x', [userId]);
  const others = (await q(`UPDATE applications SET status='rad', decided_at=now(), decided_by=$2 WHERE position_id=$1 AND user_id<>$3 AND status IN ('yangi','suhbat') RETURNING user_id`, [pid, by || 'key', userId])).rows;
  for (const o of others) await notify(o.user_id, `Rahmat! «${esc(p.title)}» lavozimiga boshqa nomzod tanlandi.\nSiz zaxira ro‘yxatidasiz — boshqa vakansiyalarga ham ariza bera olasiz.`);
  const u = (await q('SELECT name FROM users WHERE id=$1', [userId])).rows[0];
  if (notifyIt) await sendOnboard(userId, pid, u && u.name);
  return u;
}
async function releaseHolder(pid, reopen = true) {
  const cur = (await q('SELECT holder_id FROM positions WHERE id=$1', [pid])).rows[0];
  if (!cur || !cur.holder_id) return;
  await q('UPDATE positions SET holder_id=NULL, holder_since=NULL, open=$2 WHERE id=$1 RETURNING 1 x', [pid, reopen]);
  if (POS[pid].team) { await q('UPDATE users SET position=NULL WHERE id=$1 AND position=$2 RETURNING 1 x', [cur.holder_id, POS[pid].title]); return; }
  // Losing the seat ends the access it gave; the Founder always stays a full admin.
  await q(`DELETE FROM admins WHERE user_id=$1 AND (scope=$2 OR ($3 AND scope IS NULL))
    AND coalesce((SELECT title FROM users WHERE id=$1),'')<>'Founder' RETURNING 1 x`, [cur.holder_id, pid, !!POS[pid].full]);
  await q('UPDATE users SET position=NULL WHERE id=$1 AND position=$2 RETURNING 1 x', [cur.holder_id, POS[pid].title]);
}

const APP_ST = { yangi: 'Yangi', suhbat: 'Suhbat', qabul: 'Qabul qilindi', rad: 'Rad etildi' };
async function teamRoute(p, m, url, body, uid, tu, admin, myPos) {
  let mm;
  await ensurePositions();
  if (p === '/api/team' && m === 'GET') {
    const r = await q(`SELECT p.id, p.open, p.holder_since, u.id holder_id, u.name holder_name, u.photo_url holder_photo,
      (SELECT a.status FROM applications a WHERE a.position_id=p.id AND a.user_id=$1) my_status,
      (SELECT count(*) FROM applications a WHERE a.position_id=p.id AND a.status IN ('yangi','suhbat'))::int pending
      FROM positions p LEFT JOIN users u ON u.id=p.holder_id ORDER BY p.sort`, [uid || '']);
    const me = uid ? (await q('SELECT id, major, year, interests, teach, learn, knight_no FROM users WHERE id=$1', [uid])).rows[0] : null;
    const filled = profileFilled(me), sub = !!(tu && tu.id && filled && (await isKnight(me)));
    return json({ blocks: BLOCKS, my_faculty: me ? facultyOf(me.major) : null, my_pos: myPos,
      my_knight: { filled, subscribed: sub, ok: filled && sub }, channel: CHANNEL ? 'https://t.me/' + CHANNEL.replace(/^@/, '') : null,
      positions: r.rows.map((x) => ({ ...posBrief(x.id), open: x.open, holder: x.holder_id ? { id: x.holder_id, name: x.holder_name, photo_url: x.holder_photo, since: x.holder_since } : null,
        my_status: x.my_status, pending: admin ? x.pending : undefined })) });
  }
  if ((mm = p.match(/^\/api\/team\/([a-z_]+)\/apply$/)) && m === 'POST') {
    if (!tu || !tu.id) return bad('Ariza faqat Telegram ichida topshiriladi', 401);
    const pos = POS[mm[1]]; if (!pos) return bad('Lavozim topilmadi', 404);
    const st = (await q('SELECT open, holder_id FROM positions WHERE id=$1', [pos.id])).rows[0];
    if (!st.open || st.holder_id) return bad('Bu vakansiya hozir yopiq');
    const me = (await q('SELECT * FROM users WHERE id=$1', [uid])).rows[0];
    // Only Knights apply: a filled profile and a live channel subscription (30-modda).
    if (!profileFilled(me)) return bad('Ariza uchun avval profilingizni to‘ldiring: yo‘nalish va kurs', 403);
    
    if (pos.faculty && facultyOf(me.major) !== pos.faculty) return bad(`Bu lavozimga faqat ${pos.faculty} yo‘nalishi talabalari ariza bera oladi`, 403);
    if (myPos) return bad('Siz allaqachon Kengash a’zosisiz. Bir kishi bitta lavozimni egallaydi (25-modda)');
    const active = (await q("SELECT count(*)::int n FROM applications WHERE user_id=$1 AND status IN ('yangi','suhbat')", [uid])).rows[0].n;
    if (active >= 2) return bad('Bir vaqtda ko‘pi bilan 2 ta faol ariza bo‘ladi. Avvalgilariga javobni kuting.', 429);
    const why = str(body.why, 800), exp = str(body.exp, 800), hours = str(body.hours, 20), link = str(body.link, 200);
    if (why.length < 10 || !exp || !hours) return bad('Birinchi uchta savolga javob bering');
    const ins = await q(`INSERT INTO applications (position_id,user_id,why,exp,hours,link) VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING RETURNING id`, [pos.id, uid, why, exp, hours, link]);
    if (!ins.rowCount) return bad('Bu lavozimga ariza topshirgansiz');
    await notify(uid, `✅ «${esc(pos.emoji + ' ' + pos.title)}» lavozimiga arizangiz qabul qilindi.\nJamoa 3 ish kuni ichida ko‘rib chiqadi va natijani shu yerga yozadi.`);
    for (const a of await fullAdmins()) await tg('sendMessage', { chat_id: a.slice(2), parse_mode: 'HTML',
      text: `🆕 <b>Yangi ariza</b>\n${esc(me.name)} (${esc(me.major || '—')}${me.year ? ', ' + esc(me.year) + '-kurs' : ''}) → ${esc(pos.emoji + ' ' + pos.title)}\n\nAdmin panel → Vakansiyalar bo‘limida ko‘ring.`,
      reply_markup: WEBAPP_URL ? { inline_keyboard: [[{ text: 'Arizani ko‘rish', web_app: { url: WEBAPP_URL.replace(/[?#].*$/, '').replace(/\/$/, '') + '/admin.html?tab=vacancy' } }]] } : undefined }).catch(() => {});
    return json({ ok: true, id: ins.rows[0].id }, 201);
  }

  // Head's own desk: duties, rights and the murojaatlar routed to their seat.
  if (p === '/api/head' && m === 'GET') {
    const pid = url.searchParams.get('pos') && admin ? url.searchParams.get('pos') : myPos;
    if (!pid || !POS[pid]) return bad('Siz Kengash a’zosi emassiz', 403);
    const r = await q(`SELECT p.id, p.kind, p.title, p.body, p.category, p.status, p.created_at, p.routed_at, p.anon,
      CASE WHEN p.anon THEN NULL ELSE u.name END author, CASE WHEN p.anon THEN NULL ELSE u.major END author_major,
      (SELECT count(*) FROM votes v WHERE v.problem_id=p.id)::int votes,
      (p.status='yangi' AND coalesce(p.routed_at,p.created_at) < now() - interval '48 hours') overdue
      FROM problems p LEFT JOIN users u ON u.id=p.author_id WHERE p.assigned_pos=$1 ORDER BY (p.status='hal'), overdue DESC, p.created_at DESC LIMIT 200`, [pid]);
    const since = (await q('SELECT holder_since FROM positions WHERE id=$1', [pid])).rows[0]?.holder_since;
    return json({ position: posBrief(pid), since, inbox: r.rows,
      route_to: POSITIONS.filter((x) => x.id !== pid).map((x) => ({ id: x.id, title: x.emoji + ' ' + x.title })) });
  }
  if ((mm = p.match(/^\/api\/problems\/(\d+)\/route$/)) && m === 'POST') {
    const pr = (await q('SELECT id, title, category, assigned_pos FROM problems WHERE id=$1', [+mm[1]])).rows[0];
    if (!pr) return bad('Murojaat topilmadi', 404);
    if (!admin && (!myPos || pr.assigned_pos !== myPos)) return bad('Bu murojaat sizga tegishli emas', 403);
    if (!POS[body.to]) return bad('Lavozimni tanlang');
    await q('UPDATE problems SET assigned_pos=$1, routed_at=now() WHERE id=$2 RETURNING 1 x', [body.to, pr.id]);
    await pingHead(body.to, pr.id, pr.title, pr.category, POS[myPos || 'vp'] ? POS[myPos || 'vp'].title : 'Admin');
    return json({ ok: true });
  }
  if (p === '/api/head/remind' && m === 'POST') {
    if (!myPos) return bad('Siz Kengash a’zosi emassiz', 403);
    await sendOnboard(uid, myPos, (await q('SELECT name FROM users WHERE id=$1', [uid])).rows[0]?.name);
    return json({ ok: true });
  }

  // ---- full admins: vacancies and applications
  if (p.startsWith('/api/admin/applications') || p.startsWith('/api/admin/positions') || p === '/api/admin/vacpromo') {
    if (!admin) return bad('Ruxsat yo‘q', 403);
    if (p === '/api/admin/vacpromo') {
      if (m === 'POST') {
        if (body.action === 'test') { if (!tu || !tu.id) return bad('Sinov uchun Telegram ichida oching'); const open = await vacOpen(); if (!open.length) return bad('Ochiq o‘rin yo‘q'); const t = await sendVacPromo(uid, open, true); return json({ ok: !!(t && t.ok) }); }
        if (body.action === 'on' || body.action === 'off') await setVacState(body.action);
      }
      const st = (await q(`SELECT (SELECT count(*) FROM (${SEGMENTS.all}) a)::int total,
        (SELECT count(*) FROM reminders WHERE kind=$1 AND ok)::int sent, (SELECT count(*) FROM reminders WHERE kind=$1 AND NOT ok)::int failed`, [VAC_KIND])).rows[0];
      return json({ state: await vacState(), open: (await vacOpen()).length, ...st });
    }
    if (p === '/api/admin/applications' && m === 'GET') {
      const r = await q(`SELECT a.*, u.name, u.username, u.major, u.year, u.photo_url, u.knight_no, po.title pos_title, po.emoji pos_emoji
        FROM applications a JOIN users u ON u.id=a.user_id JOIN positions po ON po.id=a.position_id ORDER BY (a.status IN ('yangi','suhbat')) DESC, a.created_at DESC LIMIT 300`);
      return json({ applications: r.rows });
    }
    if ((mm = p.match(/^\/api\/admin\/applications\/(\d+)$/)) && m === 'POST') {
      const a = (await q('SELECT a.*, u.name FROM applications a JOIN users u ON u.id=a.user_id WHERE a.id=$1', [+mm[1]])).rows[0];
      if (!a) return bad('Ariza topilmadi', 404);
      const act = body.action, pos = POS[a.position_id], note = str(body.note, 300);
      if (!['suhbat', 'qabul', 'rad'].includes(act)) return bad('Noto‘g‘ri amal');
      if (!['yangi', 'suhbat'].includes(a.status)) return bad('Bu arizaga allaqachon javob berilgan');
      if (act === 'qabul' && pos.id === 'cto' && !body.founder_ok) return bad('CTO uchun Asoschi roziligi kerak (34-modda)');
      await q('UPDATE applications SET status=$1, note=$2, decided_at=now(), decided_by=$3 WHERE id=$4 RETURNING 1 x', [act, note || null, uid || 'key', a.id]);
      if (act === 'suhbat') await notify(a.user_id, `📅 Salom, ${esc(firstName(a.name))}! «${esc(pos.title)}» bo‘yicha arizangiz yoqdi — sizni suhbatga taklif qilamiz.${note ? '\n\n' + esc(note) : '\nJamoa a’zosi siz bilan bog‘lanadi.'}`);
      if (act === 'rad') await notify(a.user_id, `Rahmat, ${esc(firstName(a.name))}. «${esc(pos.title)}» uchun boshqa nomzod tanlandi.${note ? '\n\n' + esc(note) : ''}\nSiz zaxira ro‘yxatidasiz — boshqa vakansiyalarga ham ariza bera olasiz.`);
      if (act === 'qabul') await assignHolder(pos.id, a.user_id, uid);
      return json({ ok: true });
    }
    if ((mm = p.match(/^\/api\/admin\/positions\/([a-z_]+)$/)) && m === 'POST') {
      const pos = POS[mm[1]]; if (!pos) return bad('Lavozim topilmadi', 404);
      if (body.action === 'open' || body.action === 'close') { await q('UPDATE positions SET open=$1 WHERE id=$2 AND holder_id IS NULL RETURNING 1 x', [body.action === 'open', pos.id]); return json({ ok: true }); }
      if (body.action === 'release') { await releaseHolder(pos.id, true); return json({ ok: true }); }
      if (body.action === 'remind') { const h = await holderOf(pos.id); if (!h) return bad('Lavozim bo‘sh'); await sendOnboard(h, pos.id, (await q('SELECT name FROM users WHERE id=$1', [h])).rows[0]?.name); return json({ ok: true }); }
      if (body.action === 'assign') {
        const uname = str(body.username, 40).replace(/^@/, '').toLowerCase();
        const u = (await q('SELECT id, name FROM users WHERE username=$1 OR id=$1', [uname])).rows[0];
        if (!u) return bad(`@${uname} hali ilovani ochmagan`, 404);
        await assignHolder(pos.id, u.id, uid, body.notify !== false);
        return json({ ok: true, name: u.name });
      }
      return bad('Noto‘g‘ri amal');
    }
  }
  return null;
}

// ---- Vacancy announcement: every bot user gets it once, newcomers too, until no seat is open.
const VAC_KIND = 'vac_promo_1';
async function vacOpen() {
  await ensurePositions();
  return (await q('SELECT id FROM positions WHERE open AND holder_id IS NULL ORDER BY sort')).rows.map((r) => POS[r.id]).filter(Boolean);
}
async function vacState() { return ((await q("SELECT value FROM settings WHERE key='vac_promo'")).rows[0] || {}).value || 'off'; }
async function setVacState(v) { await q("INSERT INTO settings (key,value) VALUES ('vac_promo',$1) ON CONFLICT (key) DO UPDATE SET value=$1, updated_at=now() RETURNING 1 x", [v]); }
function vacText(open) {
  const heads = open.filter((p) => !p.team), team = open.filter((p) => p.team);
  return `◆ <b>UniVoice jamoasiga ${open.length} ta o‘rin ochiq</b>
${heads.length ? `\n🎖 <b>Head’lar:</b> ${heads.map((p) => esc(p.title.replace(/ Head$/, ''))).join(', ')}` : ''}${team.length ? `\n🎬 <b>Media jamoasi:</b> ${team.map((p) => esc(p.title.toLowerCase())).join(', ')}` : ''}

Head bo‘lsangiz, o‘z yo‘nalishingiz bo‘yicha talabalar murojaatlari to‘g‘ridan-to‘g‘ri sizga keladi.

Ariza uchun profilingiz to‘liq bo‘lsa yetarli.
Pastdagi tugmani bosing → o‘rinni tanlang. 2 daqiqa oladi, javob botga keladi.`;
}
const vacKb = () => (WEBAPP_URL ? { inline_keyboard: [[{ text: '◆ Jamoa — ariza berish', web_app: { url: WEBAPP_URL.replace(/[?#].*$/, '') + '?open=jamoa' } }]] } : undefined);
async function sendVacPromo(uid, open, test) {
  const t = await tg('sendMessage', { chat_id: uid.slice(2), parse_mode: 'HTML', text: vacText(open), reply_markup: vacKb() }).catch(() => null);
  const ok = !!(t && t.ok);
  if (!test && (ok || (t && (t.error_code === 403 || /chat not found|blocked|deactivated/i.test(t.description || '')))))
    await q('INSERT INTO reminders (user_id, kind, ok) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING RETURNING 1 x', [uid, VAC_KIND, ok]);
  return t;
}
// Newcomer on /start: send right away when the campaign is on.
async function vacForNewcomer(uid) {
  if ((await vacState()) !== 'on') return;
  if ((await q('SELECT 1 x FROM reminders WHERE user_id=$1 AND kind=$2', [uid, VAC_KIND])).rowCount) return;
  const open = await vacOpen();
  if (open.length) await sendVacPromo(uid, open);
}
// Scheduled every few minutes; daytime only (09–21 Tashkent), ~50 s per run, resumes where it stopped.
async function vacJob() {
  if ((await vacState()) !== 'on') return json({ state: 'off' });
  const open = await vacOpen();
  if (!open.length) { await setVacState('done'); return json({ state: 'done' }); }
  const h = +new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', hour12: false }).format(new Date());
  if (h < 9 || h >= 21) return json({ state: 'on', paused: 'night' });
  const rows = (await q(`${SEGMENTS.knights} EXCEPT SELECT user_id FROM reminders WHERE kind=$1`, [VAC_KIND])).rows;
  const res = { total: rows.length, sent: 0, failed: 0, stopped: null }, started = Date.now();
  for (const r of rows) {
    if (Date.now() - started > 50000) { res.stopped = 'time'; break; }
    const t = await sendVacPromo(r.user_id, open);
    if (t && t.ok) res.sent++;
    else if (t && (t.error_code === 403 || /chat not found|blocked|deactivated/i.test(t.description || ''))) res.failed++;
    else { res.stopped = t ? t.description : 'network'; break; }
    await new Promise((z) => setTimeout(z, 50));
  }
  return json(res);
}

// ===================== Clubs and volunteering =====================
// Clubs: admins open a club and name its leader; the leader runs it (members, events, attendance, messages).
// Attendance marked by the leader earns CLUB_ATT_POINTS in the common points ladder.
// Volunteering: admins, Heads and club leaders post tasks with seats and hours; marking a seat "done"
// writes the hours into the service log. From CERT_HOURS hours a volunteer can get a certificate in the bot.
const CLUB_ATT_POINTS = 5;
const CERT_HOURS = 10;

// A club's picture: any image or a saved sticker, squared and shrunk in the app (webp/png keep transparency).
function logoOf(v) {
  if (v === '') return { clear: true };
  const mt = typeof v === 'string' && v.match(/^data:(image\/(?:webp|png|jpeg));base64,([A-Za-z0-9+/=]+)$/);
  if (!mt) return null;
  if (mt[2].length > 400000) return { error: 'Rasm juda katta' };
  return { mime: mt[1], data: mt[2] };
}
// Cover: a wide background photo for the club card and page (shrunk in the app to ~1000px).
function coverOf(v) {
  if (v === '') return { clear: true };
  const mt = typeof v === 'string' && v.match(/^data:(image\/(?:webp|jpeg));base64,([A-Za-z0-9+/=]+)$/);
  if (!mt) return null;
  if (mt[2].length > 1200000) return { error: 'Fon rasmi juda katta' };
  return { mime: mt[1], data: mt[2] };
}
async function saveEventCover(id, v) {
  const cv = coverOf(v);
  if (!cv) return 'Rasm noto‘g‘ri';
  if (cv.error) return cv.error;
  if (cv.clear) await q('DELETE FROM event_covers WHERE event_id=$1 RETURNING 1 x', [id]);
  else await q(`INSERT INTO event_covers (event_id, mime, data) VALUES ($1,$2,$3)
    ON CONFLICT (event_id) DO UPDATE SET mime=EXCLUDED.mime, data=EXCLUDED.data, v=event_covers.v+1 RETURNING 1 x`, [id, cv.mime, cv.data]);
  return null;
}
async function saveCover(id, v) {
  const cv = coverOf(v);
  if (!cv) return null;
  if (cv.error) return cv.error;
  if (cv.clear) await q('UPDATE clubs SET cover=NULL, cover_mime=NULL, cover_v=coalesce(cover_v,0)+1 WHERE id=$1 RETURNING 1 x', [id]);
  else await q('UPDATE clubs SET cover=$2, cover_mime=$3, cover_v=coalesce(cover_v,0)+1 WHERE id=$1 RETURNING 1 x', [id, cv.data, cv.mime]);
  return null;
}
async function clubOf(id) { return (await q('SELECT id, name, emoji, description, tg_link, tg_channel, leader_id, logo_v, active FROM clubs WHERE id=$1 AND active', [id])).rows[0] || null; }
const canRunClub = (club, me, admin) => !!club && (!!admin || (!!me && club.leader_id === me));

async function notifyMany(ids, text, kb) {
  let sent = 0;
  for (const u of ids) {
    if (!u || !u.startsWith('tg')) continue;
    const r = await tg('sendMessage', { chat_id: u.slice(2), text, parse_mode: 'HTML', reply_markup: kb || openKb() }).catch(() => null);
    if (r && r.ok) sent++;
  }
  return sent;
}

async function clubsRoute(p, m, url, body, uid, me, admin, myPos) {
  let mm;
  // ---------- clubs
  if (p === '/api/clubs' && m === 'GET') {
    const r = await q(`SELECT c.id, c.name, c.emoji, c.description, c.tg_link, c.tg_channel, c.leader_id, CASE WHEN c.logo IS NOT NULL THEN c.logo_v END logo_v, CASE WHEN c.cover IS NOT NULL THEN c.cover_v END cover_v,
      lu.name leader_name, (c.leader_id=$1) mine,
      (SELECT count(*) FROM club_members x WHERE x.club_id=c.id)::int members,
      EXISTS(SELECT 1 FROM club_members x WHERE x.club_id=c.id AND x.user_id=$1) joined,
      (SELECT json_build_object('id', e.id, 'title', e.title, 'starts_at', e.starts_at, 'place', e.place) FROM events e
         WHERE e.club_id=c.id AND e.starts_at > now() - interval '3 hours' ORDER BY e.starts_at LIMIT 1) next_event
      FROM clubs c LEFT JOIN users lu ON lu.id=c.leader_id WHERE c.active ORDER BY members DESC, c.name`, [uid]);
    return json({ clubs: r.rows });
  }
  if (p === '/api/clubs' && m === 'POST') {
    if (!admin) return bad('Klubni faqat to‘liq adminlar ochadi', 403);
    const name = str(body.name, 60);
    if (name.length < 2) return bad('Klub nomini yozing');
    const leader = str(body.leader_id, 64) || null;
    if (leader && !(await userExists(leader))) return bad('Rahbar topilmadi', 404);
    const lg = logoOf(body.logo);
    if (lg && lg.error) return bad(lg.error);
    const r = await q('INSERT INTO clubs (name, emoji, description, tg_link, tg_channel, leader_id) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id',
      [name, str(body.emoji, 8) || '♟', str(body.description, 600), safeLink(body.tg_link), safeLink(body.tg_channel), leader]);
    const id = r.rows[0].id;
    if (lg && lg.data) await q('UPDATE clubs SET logo=$2, logo_mime=$3, logo_v=1 WHERE id=$1 RETURNING 1 x', [id, lg.data, lg.mime]);
    const ce = await saveCover(id, body.cover); if (ce) return bad(ce);
    if (leader) {
      await q('INSERT INTO club_members (club_id, user_id) VALUES ($1,$2) ON CONFLICT DO NOTHING RETURNING 1 x', [id, leader]);
      await notify(leader, `🏛 Siz <b>${esc(name)}</b> klubining rahbari etib tayinlandingiz.\n\nIlovada: Ko‘proq → Klublar → ${esc(name)}. U yerda a’zolarni ko‘rasiz, tadbir e’lon qilasiz, davomatni belgilaysiz va volontyor so‘raysiz.`);
    }
    return json({ id }, 201);
  }
  if ((mm = p.match(/^\/api\/clubs\/cover\/(\d+)$/)) && m === 'GET') {
    const r = await q('SELECT cover_mime, cover FROM clubs WHERE id=$1 AND cover IS NOT NULL', [+mm[1]]);
    if (!r.rowCount) return new Response('not found', { status: 404, headers: CORS });
    return new Response(Buffer.from(r.rows[0].cover, 'base64'), { headers: { 'content-type': r.rows[0].cover_mime, 'cache-control': 'public, max-age=31536000, immutable', ...CORS } });
  }
  if ((mm = p.match(/^\/api\/clubs\/img\/(\d+)$/)) && m === 'GET') {
    const r = await q('SELECT logo_mime, logo FROM clubs WHERE id=$1 AND logo IS NOT NULL', [+mm[1]]);
    if (!r.rowCount) return new Response('not found', { status: 404, headers: CORS });
    return new Response(Buffer.from(r.rows[0].logo, 'base64'), { headers: { 'content-type': r.rows[0].logo_mime, 'cache-control': 'public, max-age=31536000, immutable', ...CORS } });
  }
  if ((mm = p.match(/^\/api\/clubs\/(\d+)$/)) && m === 'GET') {
    const c = (await q(`SELECT c.id, c.name, c.emoji, c.description, c.tg_link, c.tg_channel, c.leader_id, CASE WHEN c.logo IS NOT NULL THEN c.logo_v END logo_v, CASE WHEN c.cover IS NOT NULL THEN c.cover_v END cover_v, c.active, lu.name leader_name, (SELECT count(*) FROM club_members x WHERE x.club_id=c.id)::int members,
      EXISTS(SELECT 1 FROM club_members x WHERE x.club_id=c.id AND x.user_id=$2) joined FROM clubs c LEFT JOIN users lu ON lu.id=c.leader_id
      WHERE c.id=$1 AND c.active`, [+mm[1], uid])).rows[0];
    if (!c) return bad('Klub topilmadi', 404);
    const manage = canRunClub(c, me, admin);
    const events = (await q(`SELECT e.id, e.title, e.starts_at, e.place, e.capacity, e.date_only,
      ((SELECT count(*) FROM rsvps r WHERE r.event_id=e.id))::int going,
      EXISTS(SELECT 1 FROM rsvps r WHERE r.event_id=e.id AND r.user_id=$2) joined,
      (SELECT count(*) FROM club_attendance a WHERE a.event_id=e.id)::int attended
      FROM events e WHERE e.club_id=$1 AND e.starts_at > now() - interval '${manage ? '30 days' : '3 hours'}' ORDER BY e.starts_at LIMIT 20`, [c.id, uid])).rows;
    const tasks = (await q(`SELECT t.id, t.title, t.starts_at, t.hours, t.slots, (SELECT count(*) FROM vol_signups s WHERE s.task_id=t.id)::int taken
      FROM vol_tasks t WHERE t.club_id=$1 AND t.status='open' ORDER BY t.starts_at NULLS LAST LIMIT 10`, [c.id])).rows;
    const out = { club: { ...c, manage, mine: !!me && c.leader_id === me, link: clubLink(c.id) }, events, tasks };
    if (manage) out.people = (await q(`SELECT u.id, u.name, u.major, u.year, u.photo_url, x.joined_at FROM club_members x JOIN users u ON u.id=x.user_id
      WHERE x.club_id=$1 ORDER BY x.joined_at DESC LIMIT 300`, [c.id])).rows;
    return json(out);
  }
  if ((mm = p.match(/^\/api\/clubs\/(\d+)$/)) && m === 'PATCH') {
    const c = await clubOf(+mm[1]);
    if (!canRunClub(c, me, admin)) return bad('Ruxsat yo‘q', 403);
    const name = body.name !== undefined ? str(body.name, 60) : c.name;
    if (name.length < 2) return bad('Klub nomini yozing');
    let leader = c.leader_id;
    if (admin && body.leader_id !== undefined) {
      leader = str(body.leader_id, 64) || null;
      if (leader && !(await userExists(leader))) return bad('Rahbar topilmadi', 404);
    }
    await q('UPDATE clubs SET tg_channel=$2 WHERE id=$1 RETURNING 1 x', [c.id, body.tg_channel !== undefined ? safeLink(body.tg_channel) : c.tg_channel]);
    await q('UPDATE clubs SET name=$2, emoji=$3, description=$4, tg_link=$5, leader_id=$6 WHERE id=$1 RETURNING 1 x',
      [c.id, name, body.emoji !== undefined ? (str(body.emoji, 8) || '♟') : c.emoji, body.description !== undefined ? str(body.description, 600) : c.description,
        body.tg_link !== undefined ? safeLink(body.tg_link) : c.tg_link, leader]);
    const lg = logoOf(body.logo);
    if (lg && lg.error) return bad(lg.error);
    const ce = await saveCover(c.id, body.cover); if (ce) return bad(ce);
    if (lg && lg.clear) await q('UPDATE clubs SET logo=NULL, logo_mime=NULL, logo_v=coalesce(logo_v,0)+1 WHERE id=$1 RETURNING 1 x', [c.id]);
    else if (lg) await q('UPDATE clubs SET logo=$2, logo_mime=$3, logo_v=coalesce(logo_v,0)+1 WHERE id=$1 RETURNING 1 x', [c.id, lg.data, lg.mime]);
    if (leader && leader !== c.leader_id) {
      await q('INSERT INTO club_members (club_id, user_id) VALUES ($1,$2) ON CONFLICT DO NOTHING RETURNING 1 x', [c.id, leader]);
      await notify(leader, `🏛 Siz <b>${esc(name)}</b> klubining rahbari etib tayinlandingiz. Ilovada: Ko‘proq → Klublar.`);
    }
    return json({ ok: true });
  }
  if ((mm = p.match(/^\/api\/clubs\/(\d+)$/)) && m === 'DELETE') {
    if (!admin) return bad('Ruxsat yo‘q', 403);
    await q('UPDATE clubs SET active=false WHERE id=$1 RETURNING 1 x', [+mm[1]]);
    return json({ ok: true });
  }
  if ((mm = p.match(/^\/api\/clubs\/(\d+)\/join$/)) && m === 'POST') {
    if (!validUid(body.uid) || !(await userExists(body.uid))) return bad('Avval profilni to‘ldiring', 401);
    const c = await clubOf(+mm[1]);
    if (!c) return bad('Klub topilmadi', 404);
    const del = await q('DELETE FROM club_members WHERE club_id=$1 AND user_id=$2 AND user_id IS DISTINCT FROM $3 RETURNING 1 x', [c.id, body.uid, c.leader_id]);
    if (!del.rowCount) {
      if (body.uid === c.leader_id) return bad('Rahbar klubdan chiqa olmaydi');
      await q('INSERT INTO club_members (club_id, user_id) VALUES ($1,$2) ON CONFLICT DO NOTHING RETURNING 1 x', [c.id, body.uid]);
      if (body.uid.startsWith('tg')) await clubWelcome(body.uid.slice(2), c);
    }
    return json({ joined: !del.rowCount });
  }
  if ((mm = p.match(/^\/api\/clubs\/(\d+)\/message$/)) && m === 'POST') {
    const c = await clubOf(+mm[1]);
    if (!canRunClub(c, me, admin)) return bad('Ruxsat yo‘q', 403);
    const text = str(body.text, 1500);
    if (text.length < 5) return bad('Xabar matnini yozing');
    const ids = (await q('SELECT user_id FROM club_members WHERE club_id=$1', [c.id])).rows.map((r) => r.user_id);
    const sent = await notifyMany(ids, `🏛 <b>${esc(c.name)}</b>\n\n${esc(text)}`);
    return json({ sent, total: ids.length });
  }
  // Attendance for a club event: the leader ticks who came; each tick is worth CLUB_ATT_POINTS.
  if ((mm = p.match(/^\/api\/events\/(\d+)\/attendance$/)) && m === 'GET') {
    const ev = (await q('SELECT id, club_id, title FROM events WHERE id=$1', [+mm[1]])).rows[0];
    if (!ev || !ev.club_id) return bad('Bu klub tadbiri emas', 404);
    if (!canRunClub(await clubOf(ev.club_id), me, admin)) return bad('Ruxsat yo‘q', 403);
    const r = await q(`SELECT u.id, u.name, u.major, EXISTS(SELECT 1 FROM rsvps r WHERE r.event_id=$1 AND r.user_id=u.id) going,
      EXISTS(SELECT 1 FROM club_attendance a WHERE a.event_id=$1 AND a.user_id=u.id) present
      FROM users u WHERE u.id IN (SELECT user_id FROM club_members WHERE club_id=$2 UNION SELECT user_id FROM rsvps WHERE event_id=$1 UNION SELECT user_id FROM club_attendance WHERE event_id=$1)
      ORDER BY going DESC, u.name LIMIT 400`, [ev.id, ev.club_id]);
    return json({ event: ev, people: r.rows, points: CLUB_ATT_POINTS });
  }
  if ((mm = p.match(/^\/api\/events\/(\d+)\/attendance$/)) && m === 'POST') {
    const ev = (await q('SELECT id, club_id, title FROM events WHERE id=$1', [+mm[1]])).rows[0];
    if (!ev || !ev.club_id) return bad('Bu klub tadbiri emas', 404);
    if (!canRunClub(await clubOf(ev.club_id), me, admin)) return bad('Ruxsat yo‘q', 403);
    const who = str(body.user_id, 64);
    if (!(await userExists(who))) return bad('Talaba topilmadi', 404);
    if (body.present) {
      const ins = await q('INSERT INTO club_attendance (event_id, user_id, marked_by) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING RETURNING 1 x', [ev.id, who, me || 'key']);
      if (ins.rowCount) await notify(who, `✅ «${esc(ev.title)}» tadbirida qatnashganingiz belgilandi: <b>+${CLUB_ATT_POINTS} ball</b>.`);
    } else await q('DELETE FROM club_attendance WHERE event_id=$1 AND user_id=$2 RETURNING 1 x', [ev.id, who]);
    return json({ ok: true });
  }

  // ---------- volunteering
  const leadsClub = me ? (await q('SELECT id FROM clubs WHERE leader_id=$1 AND active', [me])).rows.map((r) => r.id) : [];
  const canPostTasks = !!admin || !!myPos || leadsClub.length > 0;
  if (p === '/api/vol' && m === 'GET') {
    const tasks = (await q(`SELECT t.id, t.title, t.description, t.place, t.starts_at, t.slots, t.hours, t.status, t.club_id, c.name club_name, c.emoji club_emoji, CASE WHEN c.logo IS NOT NULL THEN c.logo_v END club_logo_v,
      ou.name owner_name, (t.owner_id=$1) mine,
      (SELECT count(*) FROM vol_signups s WHERE s.task_id=t.id)::int taken,
      (SELECT status FROM vol_signups s WHERE s.task_id=t.id AND s.user_id=$1) my_status
      FROM vol_tasks t LEFT JOIN clubs c ON c.id=t.club_id LEFT JOIN users ou ON ou.id=t.owner_id
      WHERE (t.status='open' AND (t.starts_at IS NULL OR t.starts_at > now() - interval '1 day'))
         OR ((t.owner_id=$1 OR $2) AND t.created_at > now() - interval '30 days')
         OR EXISTS(SELECT 1 FROM vol_signups s WHERE s.task_id=t.id AND s.user_id=$1 AND t.created_at > now() - interval '30 days')
      ORDER BY (t.status='open') DESC, t.starts_at NULLS LAST LIMIT 60`, [uid, !!admin])).rows;
    const top = (await q(`SELECT u.id, u.name, u.photo_url, sum(s.hours)::float hours FROM service_log s JOIN users u ON u.id=s.user_id
      WHERE u.id NOT LIKE 'selftest%' GROUP BY u.id ORDER BY hours DESC LIMIT 10`)).rows.map((r) => ({ ...r, ...vlevel(r.hours) }));
    const mine = validUid(uid) ? await serviceOf(uid) : null;
    const cert = validUid(uid) ? (await q('SELECT id, hours, issued_at FROM certificates WHERE user_id=$1 ORDER BY issued_at DESC LIMIT 1', [uid])).rows[0] || null : null;
    return json({ tasks, top, mine, cert, cert_hours: CERT_HOURS, can_post: canPostTasks, clubs: leadsClub });
  }
  if (p === '/api/vol/tasks' && m === 'POST') {
    if (!canPostTasks) return bad('Vazifani jamoa, Head yoki klub rahbari qo‘shadi', 403);
    const title = str(body.title, 120);
    if (title.length < 5) return bad('Vazifa nomini yozing');
    const hours = Math.round(parseFloat(body.hours) * 2) / 2;
    if (!(hours > 0 && hours <= 24)) return bad('Soat 0.5 dan 24 gacha bo‘lsin');
    const slots = Math.max(1, Math.min(200, parseInt(body.slots) || 1));
    const starts = body.starts_at ? new Date(body.starts_at) : null;
    if (starts && isNaN(starts)) return bad('Sana noto‘g‘ri');
    let club = parseInt(body.club_id) || null;
    if (club && !admin && !leadsClub.includes(club)) return bad('Bu klub sizniki emas', 403);
    const r = await q('INSERT INTO vol_tasks (title, description, place, starts_at, slots, hours, owner_id, club_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id',
      [title, str(body.description, 800), str(body.place, 80), starts ? starts.toISOString() : null, slots, hours, me || 'key', club]);
    let sent = 0;
    if (body.announce) {
      const ids = (await q(`SELECT id user_id FROM users WHERE role='volunteer' AND id LIKE 'tg%'
        UNION SELECT user_id FROM volunteer_interest WHERE user_id LIKE 'tg%'
        ${club ? 'UNION SELECT user_id FROM club_members WHERE club_id=' + club : ''} LIMIT 300`)).rows.map((x) => x.user_id).filter((x) => x !== me);
      sent = await notifyMany(ids, `🤝 <b>Volontyor kerak</b>\n«${esc(title)}»\n${starts ? '🗓 ' + starts.toLocaleString('uz-UZ', { timeZone: 'Asia/Tashkent', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' }) + '\n' : ''}⏱ ${hours} soat · ${slots} ta joy\n\nIlovada: Ko‘proq → Volontyorlik.`);
    }
    return json({ id: r.rows[0].id, sent }, 201);
  }
  if ((mm = p.match(/^\/api\/vol\/tasks\/(\d+)\/join$/)) && m === 'POST') {
    if (!validUid(body.uid) || !(await userExists(body.uid))) return bad('Avval profilni to‘ldiring', 401);
    const t = (await q(`SELECT t.*, (SELECT count(*) FROM vol_signups s WHERE s.task_id=t.id)::int taken FROM vol_tasks t WHERE t.id=$1`, [+mm[1]])).rows[0];
    if (!t) return bad('Vazifa topilmadi', 404);
    const del = await q("DELETE FROM vol_signups WHERE task_id=$1 AND user_id=$2 AND status='joined' RETURNING 1 x", [t.id, body.uid]);
    if (del.rowCount) return json({ joined: false });
    if (t.status !== 'open') return bad('Bu vazifa yopilgan', 409);
    if (t.taken >= t.slots) return bad('Joylar tugagan', 409);
    const ins = await q('INSERT INTO vol_signups (task_id, user_id) VALUES ($1,$2) ON CONFLICT DO NOTHING RETURNING 1 x', [t.id, body.uid]);
    if (!ins.rowCount) return bad('Bu vazifa bo‘yicha belgingiz bor');
    if (t.owner_id && t.owner_id !== body.uid) {
      const u = (await q('SELECT name FROM users WHERE id=$1', [body.uid])).rows[0];
      await notify(t.owner_id, `🤝 <b>${esc(u ? u.name : 'Talaba')}</b> «${esc(t.title)}» vazifasiga yozildi (${t.taken + 1}/${t.slots}).`);
    }
    return json({ joined: true });
  }
  if ((mm = p.match(/^\/api\/vol\/tasks\/(\d+)$/)) && m === 'GET') {
    const t = (await q('SELECT * FROM vol_tasks WHERE id=$1', [+mm[1]])).rows[0];
    if (!t) return bad('Vazifa topilmadi', 404);
    if (!admin && t.owner_id !== me) return bad('Ruxsat yo‘q', 403);
    const r = await q(`SELECT u.id, u.name, u.major, u.username, s.status, s.at FROM vol_signups s JOIN users u ON u.id=s.user_id WHERE s.task_id=$1 ORDER BY s.at`, [t.id]);
    return json({ task: t, people: r.rows });
  }
  if ((mm = p.match(/^\/api\/vol\/tasks\/(\d+)$/)) && m === 'PATCH') {
    const t = (await q('SELECT * FROM vol_tasks WHERE id=$1', [+mm[1]])).rows[0];
    if (!t) return bad('Vazifa topilmadi', 404);
    if (!admin && t.owner_id !== me) return bad('Ruxsat yo‘q', 403);
    const st = ['open', 'closed'].includes(body.status) ? body.status : t.status;
    await q('UPDATE vol_tasks SET status=$2 WHERE id=$1 RETURNING 1 x', [t.id, st]);
    return json({ ok: true });
  }
  if ((mm = p.match(/^\/api\/vol\/tasks\/(\d+)$/)) && m === 'DELETE') {
    const d = await q(`DELETE FROM vol_tasks t WHERE t.id=$1 AND ($2 OR t.owner_id=$3)
      AND NOT EXISTS(SELECT 1 FROM vol_signups s WHERE s.task_id=t.id AND s.status='done') RETURNING 1 x`, [+mm[1], !!admin, me]);
    if (!d.rowCount) return bad('O‘chirib bo‘lmaydi: vazifa sizniki emas yoki soatlar allaqachon yozilgan', 403);
    return json({ ok: true });
  }
  // The task owner marks each volunteer: done (hours go to the service log), noshow, or back to joined.
  if ((mm = p.match(/^\/api\/vol\/tasks\/(\d+)\/mark$/)) && m === 'POST') {
    const t = (await q('SELECT * FROM vol_tasks WHERE id=$1', [+mm[1]])).rows[0];
    if (!t) return bad('Vazifa topilmadi', 404);
    if (!admin && t.owner_id !== me) return bad('Ruxsat yo‘q', 403);
    const who = str(body.user_id, 64);
    const s = (await q('SELECT * FROM vol_signups WHERE task_id=$1 AND user_id=$2', [t.id, who])).rows[0];
    if (!s) return bad('Bu talaba vazifaga yozilmagan', 404);
    const to = ['done', 'noshow', 'joined'].includes(body.status) ? body.status : null;
    if (!to) return bad('Holat noto‘g‘ri');
    if (to === s.status) return json({ ok: true });
    if (s.status === 'done' && s.log_id) await q('DELETE FROM service_log WHERE id=$1 RETURNING 1 x', [s.log_id]);
    let logId = null;
    if (to === 'done') {
      const before = await serviceOf(who);
      logId = (await q('INSERT INTO service_log (user_id,hours,note,event_id,added_by) VALUES ($1,$2,$3,NULL,$4) RETURNING id',
        [who, t.hours, ('Volontyorlik: ' + t.title).slice(0, 200), me || 'key'])).rows[0].id;
      await q("UPDATE users SET role='volunteer' WHERE id=$1 AND role IS NULL RETURNING 1 x", [who]);
      const after = await serviceOf(who);
      let msg = `🤝 «${esc(t.title)}» — rahmat! Xizmat daftaringizga <b>+${t.hours} soat</b> yozildi.\nJami: <b>${after.hours} soat</b>.`;
      if (after.level !== before.level) msg += `\n\n🎖 Tabriklaymiz! Endi siz — <b>${after.level}</b>.`;
      if (before.hours < CERT_HOURS && after.hours >= CERT_HOURS) msg += `\n\n📜 ${CERT_HOURS} soatdan oshdingiz — ilovada (Ko‘proq → Volontyorlik) sertifikatingizni oling.`;
      await notify(who, msg);
    }
    await q('UPDATE vol_signups SET status=$3, log_id=$4 WHERE task_id=$1 AND user_id=$2 RETURNING 1 x', [t.id, who, to, logId]);
    return json({ ok: true });
  }
  // Certificate: the app draws the PNG; the server checks the hours, keeps a verification code and sends the file in the bot.
  if (p === '/api/vol/certificate' && m === 'POST') {
    if (!me) return bad('Sertifikatni Telegram ichida oling');
    const sv = await serviceOf(me);
    if (sv.hours < CERT_HOURS) return bad(`Sertifikat ${CERT_HOURS} soatdan keyin beriladi`);
    const img = typeof body.image === 'string' && body.image.match(/^data:image\/png;base64,([A-Za-z0-9+/=]+)$/);
    let cert = (await q('SELECT * FROM certificates WHERE user_id=$1 AND hours=$2', [me, sv.hours])).rows[0];
    if (!cert) {
      const code = 'BK-' + Date.now().toString(36).toUpperCase().slice(-5) + '-' + Math.random().toString(36).slice(2, 6).toUpperCase();
      cert = (await q('INSERT INTO certificates (id, user_id, hours, level) VALUES ($1,$2,$3,$4) RETURNING *', [code, me, sv.hours, sv.level])).rows[0];
    }
    if (!img) return json({ cert });
    if (img[1].length > 3000000) return bad('Rasm juda katta');
    const fd = new FormData();
    fd.append('chat_id', me.slice(2));
    fd.append('caption', `📜 Volontyorlik sertifikati · ${sv.hours} soat · ${sv.level}\nTekshirish kodi: ${cert.id}`);
    fd.append('document', new Blob([Buffer.from(img[1], 'base64')], { type: 'image/png' }), `UniVoice-sertifikat-${cert.id}.png`);
    const r = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendDocument`, { method: 'POST', body: fd }).then((x) => x.json()).catch(() => null);
    return json({ cert, sent: !!(r && r.ok) });
  }
  if ((mm = p.match(/^\/api\/vol\/cert\/([A-Z0-9-]{6,30})$/)) && m === 'GET') {
    const r = await q('SELECT c.id, c.hours, c.level, c.issued_at, u.name FROM certificates c JOIN users u ON u.id=c.user_id WHERE c.id=$1', [mm[1]]);
    if (!r.rowCount) return bad('Sertifikat topilmadi', 404);
    return json({ cert: r.rows[0] });
  }
  return null;
}
// Sent when someone joins: the club's group and channel as buttons, plus the app.
async function clubWelcome(chatId, c) {
  const kb = [];
  const row = [];
  if (c.tg_link) row.push({ text: '👥 Klub guruhi', url: c.tg_link });
  if (c.tg_channel) row.push({ text: '📢 Klub kanali', url: c.tg_channel });
  if (row.length) kb.push(row);
  if (WEBAPP_URL) kb.push([{ text: 'Klubni ilovada ochish', web_app: { url: `${WEBAPP_URL}${WEBAPP_URL.includes('?') ? '&' : '?'}open=club_${c.id}` } }]);
  await tg('sendMessage', { chat_id: chatId, parse_mode: 'HTML',
    text: `🏛 Siz <b>${esc(c.name)}</b> klubi a’zosiga aylandingiz!

Klub tadbirlari haqida shu bot orqali xabar olasiz. Har bir qatnashgan tadbir uchun +${CLUB_ATT_POINTS} ball.`,
    reply_markup: kb.length ? { inline_keyboard: kb } : undefined }).catch(() => {});
}
const clubLink = (id) => `https://t.me/${BOT_USERNAME}?start=club_${id}`;
const safeLink = (v) => { const s = str(v, 200); return /^https:\/\/(t\.me|telegram\.me)\//.test(s) ? s : null; };

async function route(req) {
  const url = new URL(req.url);
  const p = url.pathname.replace(/\/+$/, '') || '/';
  const m = req.method;
  let uid = url.searchParams.get('uid') || '';
  // Video uploads come as raw bytes; everything else is JSON.
  const body = m === 'GET' || p === '/api/media/video' ? {} : await req.json().catch(() => ({}));

  // A valid Telegram identity always wins over a client-chosen uid.
  if (p === '/api/auth/telegram' && m === 'POST') {
    const u = loginWidgetUser(body);
    if (!u) return bad('Telegram orqali kirish tasdiqlanmadi — qayta urinib ko‘ring', 401);
    return json({ token: makeSession(u), uid: 'tg' + u.id, days: SESSION_DAYS });
  }
  const tu = tgUser(req.headers.get('x-tg-init')) || sessionUser(req.headers.get('x-uv-token'));
  if (tu && tu.id) {
    uid = 'tg' + tu.id;
    body.uid = uid;
    const name = [tu.first_name, tu.last_name].filter(Boolean).join(' ').slice(0, 60) || tu.username || 'Talaba';
    const uname = tu.username ? String(tu.username).toLowerCase().slice(0, 40) : null;
    // Creates the user on first visit; afterwards keeps only the Telegram username current.
    const photo = typeof tu.photo_url === 'string' && tu.photo_url.startsWith('https://') ? tu.photo_url.slice(0, 500) : null;
    const up = await q(`INSERT INTO users (id,name,username,photo_url) VALUES ($1,$2,$3,$4)
      ON CONFLICT (id) DO UPDATE SET username=EXCLUDED.username, photo_url=EXCLUDED.photo_url
      WHERE users.username IS DISTINCT FROM EXCLUDED.username OR users.photo_url IS DISTINCT FROM EXCLUDED.photo_url
      RETURNING (xmax = 0) AS inserted`, [uid, name, uname, photo]);
    await q(`UPDATE users SET last_seen=now() WHERE id=$1 AND (last_seen IS NULL OR last_seen < now() - interval '5 minutes') RETURNING 1 x`, [uid]).catch(() => {});
    if (up.rowCount && up.rows[0].inserted) {
      const ref = await q('SELECT referrer_id FROM referrals WHERE user_id=$1', [uid]);
      if (ref.rowCount) await notify(ref.rows[0].referrer_id, `👥 Do‘stingiz <b>${esc(name)}</b> UniVoice'ga qo‘shildi. U profilini to‘ldirsa, sizga +15 ball beriladi.`);
    }
  }

  // Without a verified Telegram identity a client may not speak as a Telegram account:
  // user ids are public (people directory), so a bare 'tg…' uid would let anyone act as anyone.
  if (!(tu && tu.id) && !isAdmin(req)) {
    if (uid.startsWith('tg')) uid = '';
    if (typeof body.uid === 'string' && body.uid.startsWith('tg')) body.uid = '';
  }

  // Admin = the server key (scripts) or a Telegram account listed in admins.
  let mm;
  let admin = isAdmin(req);
  // Scoped admins (Heads) are not full admins: they only get their own seat's desk.
  if (!admin && tu && tu.id) admin = (await q('SELECT 1 x FROM admins WHERE user_id=$1 AND scope IS NULL', [uid])).rowCount > 0;
  const myPos = tu && tu.id ? (await q("SELECT id FROM positions WHERE holder_id=$1 AND id NOT LIKE 'm\\_%'", [uid]).catch(() => ({ rows: [] }))).rows[0]?.id || null : null;
  // Leaders (◇): recognized rival teams — may post announcements and run events, nothing else. Event-type Heads may too.
  const leader = !admin && tu && tu.id ? ((await q("SELECT 1 x FROM users WHERE id=$1 AND role='leader'", [uid])).rowCount > 0 || EVENT_POS.includes(myPos)) : false;

  if (p === '/' || p === '/api/health') {
    const r = await q('SELECT 1 AS one');
    return json({ ok: r.rows[0].one === 1, name: 'UniVoice API' });
  }

  if (p === '/api/admin/check' && m === 'GET') return json({ admin: !!admin, head: myPos });
  if (p.startsWith('/api/team') || p.startsWith('/api/head') || /^\/api\/problems\/\d+\/route$/.test(p) || p.startsWith('/api/admin/applications') || p.startsWith('/api/admin/positions') || p === '/api/admin/vacpromo') {
    const r = await teamRoute(p, m, url, body, uid, tu, admin, myPos);
    if (r) return r;
  }
  if (p.startsWith('/api/admin/')) {
    if (!admin) return bad('Ruxsat yo‘q', 403);
    const r = await adminRoute(p, m, url, body, uid, tu);
    if (r) return r;
  }

  // ---- admin management (Telegram accounts)
  if (p === '/api/admins' && m === 'GET') {
    if (!admin) return bad('Ruxsat yo‘q', 403);
    const r = await q(`SELECT u.id, u.name, u.username, u.position, a.added_at, a.scope FROM admins a JOIN users u ON u.id=a.user_id ORDER BY a.scope NULLS FIRST, a.added_at`);
    return json({ admins: r.rows });
  }
  if (p === '/api/admins' && m === 'POST') {
    if (!admin) return bad('Ruxsat yo‘q', 403);
    const uname = str(body.username, 40).replace(/^@/, '').toLowerCase();
    if (!uname) return bad('Telegram username kiriting');
    const u = await q('SELECT id, name FROM users WHERE username=$1', [uname]);
    if (!u.rowCount) return bad(`@${uname} hali ilovani ochmagan. Avval u botga kirib, ilovani bir marta ochsin.`, 404);
    await q('INSERT INTO admins (user_id, added_by) VALUES ($1,$2) ON CONFLICT DO NOTHING RETURNING 1 x', [u.rows[0].id, uid || 'key']);
    const pos = str(body.position, 60);
    if (pos) await q('UPDATE users SET position=$1 WHERE id=$2 RETURNING id', [pos, u.rows[0].id]);
    await notify(u.rows[0].id, `◆ Siz UniVoice jamoasiga qo‘shildingiz.${pos ? `\nVazifangiz: <b>${esc(pos)}</b>` : ''}\n\nMas’uliyat — sharaf. Omad!`);
    return json({ ok: true, name: u.rows[0].name, position: pos || null }, 201);
  }
  if ((mm = p.match(/^\/api\/admins\/([a-zA-Z0-9_-]+)$/)) && m === 'DELETE') {
    if (!admin) return bad('Ruxsat yo‘q', 403);
    const c = await q('SELECT count(*)::int n FROM admins WHERE scope IS NULL AND user_id<>$1', [mm[1]]);
    if (!c.rows[0].n) return bad('Oxirgi adminni o‘chirib bo‘lmaydi');
    await ensurePositions();
    for (const o of (await q('SELECT id FROM positions WHERE holder_id=$1', [mm[1]])).rows) await releaseHolder(o.id, true);
    await q('DELETE FROM admins WHERE user_id=$1 RETURNING 1 x', [mm[1]]);
    return json({ ok: true });
  }

  if (p === '/api/stats' && m === 'GET') {
    const r = await q(`SELECT count(*)::int total,
      count(*) FILTER (WHERE status IN ('qabul','jarayonda'))::int progress,
      count(*) FILTER (WHERE status='hal')::int done,
      count(*) FILTER (WHERE status='hal' AND resolved_at > date_trunc('month', now()))::int done_month,
      (SELECT count(*) FROM votes v JOIN problems pp ON pp.id=v.problem_id WHERE pp.kind='muammo')::int votes
      FROM problems WHERE kind='muammo'`);
    const u = await q('SELECT count(*)::int n FROM users');
    return json({ ...r.rows[0], members: u.rows[0].n, review_at: REVIEW_AT, dekanat_at: DEKANAT_AT });
  }

  // ---- me / profile
  if (p === '/api/me' && m === 'GET') {
    if (!validUid(uid)) return bad('uid kerak');
    const r = await q('SELECT * FROM users WHERE id=$1', [uid]);
    if (!r.rowCount) return json({ user: null });
    if (!r.rows[0].knight_no && tu && profileFilled(r.rows[0]) && (await tryAwardKnight(uid)) === 'awarded') r.rows[0] = (await q('SELECT * FROM users WHERE id=$1', [uid])).rows[0];
    const s = await q(`SELECT
      (SELECT count(*) FROM problems WHERE author_id=$1)::int problems,
      (SELECT count(*) FROM votes WHERE user_id=$1)::int votes,
      (SELECT count(*) FROM rsvps WHERE user_id=$1)::int events`, [uid]);
    const score = await scoreOf(uid);
    return json({ user: r.rows[0], stats: s.rows[0], score, service: await serviceOf(uid),
      team: (await q('SELECT 1 x FROM admins WHERE user_id=$1', [uid])).rowCount > 0, leader: r.rows[0].role === 'leader', knight_limit: KNIGHT_LIMIT,
      head: myPos ? { id: myPos, title: POS[myPos].title, emoji: POS[myPos].emoji,
        open: (await q("SELECT count(*)::int n FROM problems WHERE assigned_pos=$1 AND status='yangi'", [myPos])).rows[0].n } : null,
      knights: (await q('SELECT count(*)::int n FROM users WHERE knight_no IS NOT NULL')).rows[0].n,
      ref_link: uid.startsWith('tg') ? `https://t.me/${BOT_USERNAME}?start=ref_${uid.slice(2)}` : null });
  }
  if (p === '/api/me' && m === 'PUT') {
    const id = body.uid;
    if (!validUid(id)) return bad('uid kerak');
    const name = str(body.name, 60);
    if (!name) return bad('Ismingizni yozing');
    const interests = Array.isArray(body.interests)
      ? body.interests.map((x) => str(x, 30)).filter(Boolean).slice(0, 8) : [];
    const contact = body.contact === 'open' ? 'open' : 'request';
    // university: kept as is when the client does not send it (older forms).
    const r = await q(`INSERT INTO users (id,name,major,year,interests,teach,learn,contact,university) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,nullif($9,''))
      ON CONFLICT (id) DO UPDATE SET name=$2, major=$3, year=$4, interests=$5, teach=$6, learn=$7, contact=$8, university=coalesce(nullif($9,''), users.university) RETURNING *`,
      [id, name, str(body.major, 80), str(body.year, 20), interests, str(body.teach, 80), str(body.learn, 80), contact, str(body.university, 80)]);
    const knight = tu ? await tryAwardKnight(id) : 'no-tg';
    // Invite points count only once the invited friend has a filled profile.
    if (profileFilled(r.rows[0])) {
      const cr = await q('UPDATE referrals SET credited=true WHERE user_id=$1 AND NOT credited RETURNING referrer_id', [id]);
      if (cr.rowCount) await notify(cr.rows[0].referrer_id, `👥 Do‘stingiz <b>${esc(name)}</b> profilini to‘ldirdi — sizga <b>+15 ball</b>!`);
    }
    const user = knight === 'awarded' ? (await q('SELECT * FROM users WHERE id=$1', [id])).rows[0] : r.rows[0];
    return json({ user, knight });
  }
  // ---- people directory and contact requests
  if (p === '/api/people' && m === 'GET') {
    const term = str(url.searchParams.get('q') || '', 60).replace(/^@/, '');
    const r = await q(`SELECT u.id, u.name, u.major, u.year, u.interests, u.teach, u.learn, u.photo_url, u.knight_no, u.title, u.role, u.position, u.badges, EXISTS(SELECT 1 FROM admins a WHERE a.user_id=u.id) team
      FROM users u WHERE u.id NOT LIKE 'selftest%' AND u.id<>$1
      AND ($2='' OR u.name ILIKE '%'||$2||'%' OR u.username ILIKE '%'||$2||'%' OR u.major ILIKE '%'||$2||'%'
           OR u.teach ILIKE '%'||$2||'%' OR array_to_string(u.interests,' ') ILIKE '%'||$2||'%')
      ORDER BY u.created_at DESC LIMIT 60`, [uid, term]);
    return json({ people: r.rows });
  }
  if ((mm = p.match(/^\/api\/people\/([a-zA-Z0-9_-]+)$/)) && m === 'GET') {
    const r = await q(`SELECT u.id, u.name, u.major, u.year, u.interests, u.teach, u.learn, u.photo_url, u.contact, u.knight_no, u.title, u.role, u.position, u.badges, EXISTS(SELECT 1 FROM admins a WHERE a.user_id=u.id) team,
      u.username, (u.id LIKE 'tg%') tg,
      (SELECT status FROM contact_requests WHERE from_id=$2 AND to_id=u.id) out_status,
      (SELECT json_build_object('id', id, 'status', status) FROM contact_requests WHERE from_id=u.id AND to_id=$2) incoming,
      (SELECT count(*) FROM follows WHERE followee_id=u.id)::int followers, (SELECT count(*) FROM follows WHERE follower_id=u.id)::int follows_n,
      EXISTS(SELECT 1 FROM follows WHERE follower_id=$2 AND followee_id=u.id) i_follow,
      (SELECT count(*) FROM problems WHERE author_id=u.id AND NOT anon)::int posts_n
      FROM users u WHERE u.id=$1`, [mm[1], uid]);
    if (!r.rowCount) return bad('Talaba topilmadi', 404);
    const u = r.rows[0];
    const inc = u.incoming;
    // Contact opens when the person allows everyone, or a request between the two was accepted.
    const canWrite = u.tg && u.id !== uid && (u.contact === 'open' || u.out_status === 'accepted' || (inc && inc.status === 'accepted'));
    const relation = u.id === uid ? 'me' : canWrite ? 'open' : inc && inc.status === 'pending' ? 'incoming'
      : u.out_status ? 'pending' : !u.tg ? 'unavailable' : 'none';
    return json({ person: { followers: u.followers, follows_n: u.follows_n, i_follow: u.i_follow, posts_n: u.posts_n, position: u.team || u.role === 'leader' ? u.position : null, role: u.role, team: u.team, service: await serviceOf(u.id), title: u.title, knight_no: u.knight_no, badges: u.badges, id: u.id, name: u.name, major: u.major, year: u.year, interests: u.interests, teach: u.teach, learn: u.learn,
      photo_url: u.photo_url, relation, username: canWrite ? u.username : null, request_id: inc ? inc.id : null } });
  }
  if ((mm = p.match(/^\/api\/people\/([a-zA-Z0-9_-]+)\/write$/)) && m === 'POST') {
    // For people without a public @username: the bot sends the requester a tappable link to them.
    if (!tu) return bad('Bu amal faqat Telegram ichida ishlaydi', 401);
    const r = await q(`SELECT u.id, u.name, u.contact, u.username FROM users u WHERE u.id=$1`, [mm[1]]);
    if (!r.rowCount || !r.rows[0].id.startsWith('tg')) return bad('Talaba topilmadi', 404);
    const t = r.rows[0];
    const ok = t.contact === 'open' || (await q(`SELECT 1 x FROM contact_requests WHERE status='accepted' AND
      ((from_id=$1 AND to_id=$2) OR (from_id=$2 AND to_id=$1))`, [uid, t.id])).rowCount > 0;
    if (!ok) return bad('Avval tanishish so‘rovi yuboring', 403);
    await tg('sendMessage', { chat_id: tu.id, parse_mode: 'HTML',
      text: `${esc(t.name)} bilan bog‘lanish: <a href="tg://user?id=${t.id.slice(2)}">profilini ochish</a>` });
    return json({ ok: true });
  }
  if (p === '/api/requests' && m === 'GET') {
    const r = await q(`SELECT c.id, c.note, c.created_at, u.id user_id, u.name, u.major, u.year, u.photo_url
      FROM contact_requests c JOIN users u ON u.id=c.from_id WHERE c.to_id=$1 AND c.status='pending' ORDER BY c.created_at DESC`, [uid]);
    return json({ incoming: r.rows });
  }
  if (p === '/api/requests' && m === 'POST') {
    if (!tu) return bad('Tanishish so‘rovi faqat Telegram ichida yuboriladi', 401);
    const to = str(body.to, 64);
    if (!to.startsWith('tg') || to === uid) return bad('Bu talabaga so‘rov yuborib bo‘lmaydi');
    const day = await q(`SELECT count(*)::int n FROM contact_requests WHERE from_id=$1 AND created_at > now() - interval '1 day'`, [uid]);
    if (day.rows[0].n >= 15) return bad('Bir kunda 15 tadan ko‘p so‘rov yuborib bo‘lmaydi', 429);
    const note = str(body.note, 200);
    const ins = await q(`INSERT INTO contact_requests (from_id,to_id,note) SELECT $1,$2,$3 WHERE EXISTS (SELECT 1 FROM users WHERE id=$2)
      ON CONFLICT (from_id,to_id) DO NOTHING RETURNING id`, [uid, to, note]);
    if (!ins.rowCount) return json({ ok: true, already: true });
    const me = (await q('SELECT name, major, year FROM users WHERE id=$1', [uid])).rows[0] || {};
    const who = [me.major, me.year && me.year + '-kurs'].filter(Boolean).join(', ');
    await tg('sendMessage', { chat_id: to.slice(2), parse_mode: 'HTML',
      text: `🤝 <b>${esc(me.name || 'Talaba')}</b>${who ? ' (' + esc(who) + ')' : ''} siz bilan tanishmoqchi.${note ? '\n\n«' + esc(note) + '»' : ''}\n\nRozi bo‘lsangiz, u sizga Telegram'da yoza oladi.`,
      reply_markup: { inline_keyboard: [[{ text: '✅ Qabul qilish', callback_data: `rq:${ins.rows[0].id}:a` }, { text: 'Rad etish', callback_data: `rq:${ins.rows[0].id}:d` }]] },
    }).catch(() => {});
    return json({ ok: true }, 201);
  }
  if ((mm = p.match(/^\/api\/requests\/(\d+)$/)) && m === 'POST') {
    if (!tu) return bad('Bu amal faqat Telegram ichida ishlaydi', 401);
    const res = await answerRequest(+mm[1], uid, body.action === 'accept');
    return res.ok ? json(res) : bad(res.error, 404);
  }

  if (p === '/api/contacts' && m === 'GET') {
    if (!validUid(uid)) return bad('uid kerak');
    const r = await q(`SELECT u.id, u.name, u.username, u.major, u.photo_url, c.answered_at
      FROM contact_requests c JOIN users u ON u.id = CASE WHEN c.from_id=$1 THEN c.to_id ELSE c.from_id END
      WHERE c.status='accepted' AND (c.from_id=$1 OR c.to_id=$1) ORDER BY c.answered_at DESC NULLS LAST LIMIT 100`, [uid]);
    return json({ contacts: r.rows });
  }
  if (p === '/api/matches' && m === 'GET') {
    if (!validUid(uid)) return bad('uid kerak');
    const r = await q(`SELECT u.id, u.name, u.major, u.teach, u.learn FROM users u, users me
      WHERE me.id=$1 AND u.id<>me.id AND (
        (me.learn<>'' AND u.teach<>'' AND (u.teach ILIKE '%'||me.learn||'%' OR me.learn ILIKE '%'||u.teach||'%'))
        OR (me.teach<>'' AND u.learn<>'' AND (u.learn ILIKE '%'||me.teach||'%' OR me.teach ILIKE '%'||u.learn||'%')))
      LIMIT 20`, [uid]);
    return json({ matches: r.rows });
  }

  // ---- service log (xizmat daftari): only the team writes it, anyone can read it
  if ((mm = p.match(/^\/api\/service\/([a-zA-Z0-9_-]+)$/)) && m === 'GET') {
    const r = await q(`SELECT s.id, s.hours::float hours, s.note, s.created_at, e.title event_title
      FROM service_log s LEFT JOIN events e ON e.id=s.event_id WHERE s.user_id=$1 ORDER BY s.created_at DESC LIMIT 50`, [mm[1]]);
    return json({ summary: await serviceOf(mm[1]), entries: r.rows, can_edit: !!admin });
  }
  if (p === '/api/service' && m === 'POST') {
    if (!admin) return bad('Xizmat daftariga faqat jamoa yozadi', 403);
    const target = str(body.user_id, 64);
    const hours = Math.round(parseFloat(body.hours) * 2) / 2;
    const note = str(body.note, 200);
    if (!(hours > 0 && hours <= 24)) return bad('Soat 0.5 dan 24 gacha bo‘lsin');
    if (note.length < 3) return bad('Nima ish qilinganini yozing');
    const u = await q('SELECT id, role FROM users WHERE id=$1', [target]);
    if (!u.rowCount) return bad('Talaba topilmadi', 404);
    const before = await serviceOf(target);
    const eid = parseInt(body.event_id) || null;
    await q('INSERT INTO service_log (user_id,hours,note,event_id,added_by) VALUES ($1,$2,$3,(SELECT id FROM events WHERE id=$4),$5) RETURNING id',
      [target, hours, note, eid, uid || 'key']);
    if (!u.rows[0].role) await q("UPDATE users SET role='volunteer' WHERE id=$1 RETURNING 1 x", [target]);
    const after = await serviceOf(target);
    let msg = `🤝 Xizmat daftaringizga <b>+${hours} soat</b> yozildi:\n«${esc(note)}»\n\nJami: <b>${after.hours} soat</b>. Rahmat!`;
    if (after.level !== before.level) msg += `\n\n🎖 Tabriklaymiz! Endi siz — <b>${after.level}</b>.`;
    await notify(target, msg);
    return json({ ok: true, summary: after }, 201);
  }
  if ((mm = p.match(/^\/api\/service\/entry\/(\d+)$/)) && m === 'DELETE') {
    if (!admin) return bad('Ruxsat yo‘q', 403);
    await q('DELETE FROM service_log WHERE id=$1 RETURNING 1 x', [+mm[1]]);
    return json({ ok: true });
  }
  if ((mm = p.match(/^\/api\/people\/([a-zA-Z0-9_-]+)\/role$/)) && m === 'POST') {
    if (!admin) return bad('Ruxsat yo‘q', 403);
    const role = body.role === 'volunteer' ? 'volunteer' : null;
    const r = await q('UPDATE users SET role=$1 WHERE id=$2 RETURNING id', [role, mm[1]]);
    if (!r.rowCount) return bad('Talaba topilmadi', 404);
    if (role) await notify(mm[1], '✧ Siz UniVoice <b>volontyori</b> sifatida belgilandingiz. Xizmatlaringiz endi daftaringizda yozib boriladi. Xush kelibsiz!');
    return json({ ok: true, role });
  }
  // Pagon: a team member's responsibility, set by the team; replaces points for them.
  if ((mm = p.match(/^\/api\/people\/([a-zA-Z0-9_-]+)\/position$/)) && m === 'POST') {
    if (!admin) return bad('Ruxsat yo‘q', 403);
    const pos = str(body.position, 60);
    const r = await q(`UPDATE users SET position=$1 WHERE id=$2 AND EXISTS (SELECT 1 FROM admins WHERE user_id=$2) RETURNING id`, [pos || null, mm[1]]);
    if (!r.rowCount) return bad('Mas’uliyat faqat jamoa a’zosiga beriladi', 404);
    if (pos) await notify(mm[1], `◆ Sizga jamoada mas’uliyat berildi:\n<b>${esc(pos)}</b>\n\nMas’uliyat — sharaf. Omad!`);
    return json({ ok: true, position: pos || null });
  }
  if ((mm = p.match(/^\/api\/people\/([a-zA-Z0-9_-]+)\/leader$/)) && m === 'POST') {
    if (!admin) return bad('Ruxsat yo‘q', 403);
    const name = str(body.name, 60);
    if ((await q('SELECT 1 x FROM admins WHERE user_id=$1', [mm[1]])).rowCount) return bad('Jamoa a’zosiga ◇ belgisi berilmaydi');
    const r = name
      ? await q("UPDATE users SET role='leader', position=$1 WHERE id=$2 RETURNING id", [name, mm[1]])
      : await q("UPDATE users SET role=NULL, position=NULL WHERE id=$1 AND role='leader' RETURNING id", [mm[1]]);
    if (!r.rowCount) return bad('Talaba topilmadi', 404);
    if (name) await notify(mm[1], `◇ Siz UniVoice platformasida <b>${esc(name)}</b> sifatida tan olindingiz.\n\nEndi ilovada e’lon joylashingiz va tadbir qo‘shishingiz mumkin. Talabalar ovozi — hammamizniki.`);
    return json({ ok: true });
  }
  if (p === '/api/volunteers' && m === 'GET') {
    const r = await q(`SELECT u.id, u.name, u.major, u.photo_url, coalesce(sum(s.hours),0)::float hours, count(s.id)::int entries
      FROM users u LEFT JOIN service_log s ON s.user_id=u.id
      WHERE u.role='volunteer' AND u.id NOT LIKE 'selftest%' GROUP BY u.id ORDER BY hours DESC, u.name LIMIT 200`);
    return json({ volunteers: r.rows.map((v) => ({ ...v, level: vlevel(v.hours).level })) });
  }

  // ---- imkoniyatlar
  if (p === '/api/opps' && m === 'GET') {
    const cat = url.searchParams.get('cat');
    const rows = (await q(`SELECT source, msg_id, text, posted_at, cats, to_char(deadline,'YYYY-MM-DD') AS deadline FROM opps
      WHERE (deadline IS NULL OR deadline >= (now() AT TIME ZONE 'Asia/Tashkent')::date) AND coalesce(posted_at, fetched_at) > now() - interval '60 days'
        AND ($1::text IS NULL OR $1 = ANY(cats)) ORDER BY coalesce(posted_at, fetched_at) DESC LIMIT 60`, [OPP_CATS[cat] ? cat : null])).rows;
    const counts = Object.fromEntries((await q(`SELECT c, count(*)::int n FROM opps, unnest(cats) c WHERE (deadline IS NULL OR deadline >= (now() AT TIME ZONE 'Asia/Tashkent')::date) AND coalesce(posted_at, fetched_at) > now() - interval '60 days' GROUP BY c`)).rows.map((r) => [r.c, r.n]));
    const subs = validUid(uid) ? (((await q('SELECT cats FROM opp_subs WHERE user_id=$1', [uid])).rows[0] || {}).cats || []) : [];
    return json({ items: rows, counts, subs, labels: OPP_LABEL });
  }
  if (p === '/api/opps/subs' && m === 'POST') {
    if (!validUid(body.uid) || !(await userExists(body.uid))) return bad('Avval profilni to‘ldiring', 401);
    const cats = (Array.isArray(body.cats) ? body.cats : []).filter((c) => OPP_CATS[c]);
    await q('INSERT INTO opp_subs (user_id, cats, updated_at) VALUES ($1,$2,now()) ON CONFLICT (user_id) DO UPDATE SET cats=$2, updated_at=now() RETURNING 1 x', [body.uid, cats]);
    return json({ ok: true, cats });
  }
  if (p.startsWith('/api/chess')) { const r = await chessRoute(p, m, body, uid, tu); if (r) return r; }
  if (p === '/api/admin/chess/finish' && m === 'POST') { if (!admin) return bad('Ruxsat yo‘q', 403); return json({ champion: await ccFinish() }); }
  // ---- faculty snow war
  if (p === '/api/snowwar' && m === 'GET') {
    const end = await warEnd(); const board = await warBoard();
    let me = null;
    if (validUid(uid)) {
      const u = (await q('SELECT major FROM users WHERE id=$1', [uid])).rows[0]; const team = warTeam(u && u.major);
      if (team) {
        const used = (await q("SELECT count(*)::int n FROM snow_war WHERE user_id=$1 AND kind='throw' AND (created_at AT TIME ZONE 'Asia/Tashkent')::date = (now() AT TIME ZONE 'Asia/Tashkent')::date", [uid])).rows[0].n;
        const mine = (await q(`SELECT coalesce(sum(points),0)::int p FROM snow_war WHERE user_id=$1 AND ${WR}`, [uid])).rows[0].p;
        const rev = (await q(`SELECT a.team FROM (SELECT team, count(*) n FROM snow_war WHERE kind='throw' AND target=$1 AND points > 0 AND created_at > now() - interval '3 hours' GROUP BY team) a
          LEFT JOIN (SELECT target, count(*) n FROM snow_war WHERE kind='throw' AND team=$1 AND points = 2 AND created_at > now() - interval '3 hours' GROUP BY target) b ON b.target=a.team
          WHERE a.n > coalesce(b.n, 0)`, [team])).rows.map((r) => r.team);
        me = { team, left: Math.max(0, WAR_DAILY - used), points: mine, place: board.findIndex((b) => b.team === team) + 1, revenge: rev };
      }
    }
    const feed = (await q(`SELECT w.team, w.kind, w.points, w.target, u.name FROM snow_war w LEFT JOIN users u ON u.id=w.user_id WHERE w.${WR} ORDER BY w.id DESC LIMIT 8`)).rows
      .map((r) => ({ who: callName(r.name), team: r.team, kind: r.kind, points: r.points, target: r.target }));
    const rn = await warRound();
    if (me) {
      const ds = await duelScores((await q("SELECT * FROM war_duels WHERE round=$2 AND (a=$1 OR b=$1) AND (NOT settled OR ends > now() - interval '24 hours') ORDER BY id DESC LIMIT 5", [uid, rn])).rows);
      const nm = ds.length ? Object.fromEntries((await q('SELECT id, name FROM users WHERE id = ANY($1)', [ds.map((d) => (d.a === uid ? d.b : d.a))])).rows.map((r) => [r.id, callName(r.name)])) : {};
      me.duels = ds.map((d) => { const mine = d.a === uid; const op = mine ? d.b : d.a; return { op: nm[op] || 'Raqib', opTeam: mine ? d.b_team : d.a_team, my: mine ? d.ap : d.bp, their: mine ? d.bp : d.ap, ends: d.ends, settled: d.settled, won: d.settled ? (d.winner === 'tie' ? 'tie' : d.winner === uid ? 'yes' : 'no') : null }; });
      me.archa = (await q('SELECT 1 x FROM archa WHERE owner=$1', [uid])).rowCount > 0;
    }
    board.forEach((b) => { b.stage = snowStage(b.avg); });
    const fin = await warFinish();
    return json({ winner: fin && fin.round === rn ? fin.team : null, end, active: !!end && Date.now() < end.getTime(), board, me, feed, round: rn, cup: await warCup(), steps: SNOW_STEPS, stageNames: SNOW_NAMES });
  }
  if (p === '/api/archa' && m === 'GET') {
    const owner = String(url.searchParams.get('owner') || uid || '');
    if (!/^tg\d+$/.test(owner)) return bad('Archa topilmadi', 404);
    const o = (await q('SELECT u.name, u.major, a.owner FROM users u LEFT JOIN archa a ON a.owner=u.id WHERE u.id=$1', [owner])).rows[0];
    if (!o) return bad('Archa topilmadi', 404);
    const own = owner === uid && validUid(uid);
    const guesses = (await q('SELECT g.guest, g.score, g.note, g.hidden, u.name FROM archa_guess g LEFT JOIN users u ON u.id=g.guest WHERE g.owner=$1 ORDER BY g.score DESC, g.created_at LIMIT 60', [owner])).rows.map((r) => ({ name: callName(r.name), score: r.score, me: r.guest === uid, ...(own ? { note: r.hidden ? '' : (r.note || ''), gid: r.guest } : {}) }));
    const mine = validUid(uid) ? (await q('SELECT score, answers FROM archa_guess WHERE owner=$1 AND guest=$2', [owner, uid])).rows[0] : null;
    let correct = null; if (mine || owner === uid) correct = ((await q('SELECT answers FROM archa WHERE owner=$1', [owner])).rows[0] || {}).answers || null;
    return json({ owner, name: callName(o.name), team: warTeam(o.major), exists: !!o.owner, isMe: owner === uid, questions: ARCHA_Q, guesses, myGuess: mine ? { score: mine.score, answers: mine.answers } : null, correct, total: guesses.length });
  }
  if (p === '/api/archa/create' && m === 'POST') {
    if (!validUid(body.uid) || !(await userExists(body.uid))) return bad('Avval profilni to‘ldiring', 401);
    const a = Array.isArray(body.answers) ? body.answers.map(Number) : [];
    if (a.length !== ARCHA_Q.length || a.some((x, i) => !(x >= 0 && x < ARCHA_Q[i][1].length))) return bad('Hamma savolga javob bering');
    if ((await q('SELECT 1 x FROM archa_guess WHERE owner=$1', [body.uid])).rowCount) return bad('Sizga qor to‘plari otilgan — javoblarni endi o‘zgartirib bo‘lmaydi');
    await q('INSERT INTO archa (owner, answers) VALUES ($1,$2) ON CONFLICT (owner) DO UPDATE SET answers=$2 RETURNING 1 x', [body.uid, a]);
    return json({ ok: true });
  }
  if (p === '/api/archa/hide' && m === 'POST') {
    if (!validUid(body.uid)) return bad('Ruxsat yo‘q', 401);
    await q('UPDATE archa_guess SET hidden=true WHERE owner=$1 AND guest=$2 RETURNING 1 x', [body.uid, String(body.guest || '')]);
    return json({ ok: true });
  }
  if (p === '/api/archa/guess' && m === 'POST') {
    if (!validUid(body.uid) || !(await userExists(body.uid))) return bad('Avval botga kiring', 401);
    const owner = String(body.owner || ''); if (owner === body.uid) return bad('O‘z archangizga o‘zingiz javob bera olmaysiz 🙂');
    const ar = (await q('SELECT answers FROM archa WHERE owner=$1', [owner])).rows[0]; if (!ar) return bad('Bu archa hali yaratilmagan');
    const a = Array.isArray(body.answers) ? body.answers.map(Number) : [];
    if (a.length !== ARCHA_Q.length) return bad('Hamma savolga javob bering');
    const score = a.filter((x, i) => x === ar.answers[i]).length;
    const note = String(body.note || '').replace(/\s+/g, ' ').trim().slice(0, 120);
    if (note.length < 3) return bad('Qor to‘pi ichiga bitta jumla yozing');
    if (/https?:|t\.me\/|@\w{4,}/i.test(note)) return bad('Havola yoki @username yozib bo‘lmaydi');
    const r = await q('INSERT INTO archa_guess (owner, guest, score, answers, note) VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING RETURNING 1 x', [owner, body.uid, score, a, note]);
    if (!r.rowCount) return bad('Siz unga allaqachon qor to‘pi otgansiz');
    const gn = callName(((await q('SELECT name FROM users WHERE id=$1', [body.uid])).rows[0] || {}).name);
    const base = WEBAPP_URL ? WEBAPP_URL.replace(/[?#].*$/, '') : '';
    const ownerNote = { chat_id: owner.slice(2), parse_mode: 'HTML', text: `❄️ <b>${esc(gn)}</b> sizga qor to‘pi otdi! U sizni <b>${score}/7</b> bildi${score === 7 ? ' — mukammal! ⭐' : score <= 2 ? ' — hali tanishishingiz kerak ekan 😄' : ''}.\n\nTo‘p ichida bir jumla bor — ochib o‘qing 👇`, reply_markup: base ? { inline_keyboard: [[{ text: '☃️ Qor to‘pini ochish', web_app: { url: `${base}?archa=${owner}` } }]] } : undefined };
    const r1 = await tg('sendMessage', ownerNote).catch(() => null);
    if (!(r1 && r1.ok) && moved()) await tg('sendMessage', { ...ownerNote, reply_markup: undefined }, OLD_TOKEN).catch(() => {});
    return json({ ok: true, score, correct: ar.answers });
  }
  if (p === '/api/snowwar/throw' && m === 'POST') {
    if (!validUid(body.uid) || !(await userExists(body.uid))) return bad('Avval profilni to‘ldiring', 401);
    if (!(await warActive())) return bad('Qor jangi yakunlangan');
    const u = (await q('SELECT major FROM users WHERE id=$1', [body.uid])).rows[0]; const team = warTeam(u && u.major);
    if (!team) return bad('Profilda yo‘nalishingizni tanlang — jamoangiz shunga qarab belgilanadi');
    if ((await warBanned()).includes(body.uid)) return bad('Bu akkaunt qor jangidan chetlatilgan', 403);
    const used = (await q("SELECT count(*)::int n FROM snow_war WHERE user_id=$1 AND kind='throw' AND (created_at AT TIME ZONE 'Asia/Tashkent')::date = (now() AT TIME ZONE 'Asia/Tashkent')::date", [body.uid])).rows[0].n;
    if (used >= WAR_DAILY) return bad('Bugungi 10 ta qoringiz tugadi. Do‘stlaringizni chaqiring — har biri +3/+5 ball!', 429);
    const target = [...WAR_TEAMS, WAR_OTHER].includes(body.target) && body.target !== team ? body.target : null;
    if (!target) return bad('Qaysi jamoaga otishni tanlang');
    const rv = (await q(`SELECT (SELECT count(*) FROM snow_war WHERE kind='throw' AND team=$1 AND target=$2 AND points > 0 AND created_at > now() - interval '3 hours')::int got,
      (SELECT count(*) FROM snow_war WHERE kind='throw' AND team=$2 AND target=$1 AND points = 2 AND created_at > now() - interval '3 hours')::int back`, [target, team])).rows[0];
    const revenge = rv.got > rv.back;
    await q("INSERT INTO snow_war (user_id, team, kind, points, target) VALUES ($1,$2,'throw',$4,$3) RETURNING 1 x", [body.uid, team, target, revenge ? 2 : 1]);
    const fin = await warFinishCheck().catch((e) => { console.error('finish', e); return null; });
    return json({ ok: true, team, target, revenge, finished: fin ? fin.team : null, points: revenge ? 2 : 1, left: WAR_DAILY - used - 1 });
  }
  // ---- dars jadvali: one timetable per (university, group), typed in by students, shared by the whole group
  if (p === '/api/schedule' && m === 'GET') {
    if (!validUid(uid)) return json({ schedule: null });
    const me = (await q('SELECT university, grp FROM users WHERE id=$1', [uid])).rows[0] || {};
    const sub = (await q('SELECT schedule_id, morning FROM schedule_subs WHERE user_id=$1', [uid])).rows[0];
    if (!sub) {
      const sugg = me.grp && me.university ? (await q('SELECT id, grp, (SELECT count(*) FROM schedule_subs s WHERE s.schedule_id=sc.id)::int members FROM schedules sc WHERE university=$1 AND grp=$2', [me.university, me.grp])).rows[0] : null;
      return json({ schedule: null, grp: me.grp || '', university: me.university || '', suggestion: sugg || null });
    }
    const sc = (await q(`SELECT sc.id, sc.grp, sc.university, sc.updated_at, (SELECT name FROM users WHERE id=sc.updated_by) updated_by,
      (SELECT count(*) FROM schedule_subs s WHERE s.schedule_id=sc.id)::int members FROM schedules sc WHERE sc.id=$1`, [sub.schedule_id])).rows[0];
    const items = (await q('SELECT id, dow, starts, ends, subject, room, teacher FROM schedule_items WHERE schedule_id=$1 ORDER BY dow, starts, id', [sub.schedule_id])).rows;
    return json({ schedule: { ...sc, items, morning: sub.morning } });
  }
  if (p === '/api/schedule/join' && m === 'POST') {
    if (!validUid(body.uid) || !(await userExists(body.uid))) return bad('Avval profilni to‘ldiring', 401);
    const grp = str(body.grp, 30).toUpperCase().replace(/\s+/g, '').replace(/[^\p{L}\p{N}\-_/.]/gu, '');
    if (grp.length < 2) return bad('Guruh nomini yozing, masalan BA-103');
    const uni = ((await q('SELECT university FROM users WHERE id=$1', [body.uid])).rows[0] || {}).university;
    if (!uni) return bad('Avval profilda universitetingizni tanlang');
    const sc = (await q(`INSERT INTO schedules (university, grp, updated_by) VALUES ($1,$2,$3) ON CONFLICT (university, grp) DO UPDATE SET grp=EXCLUDED.grp RETURNING id`, [uni, grp, body.uid])).rows[0];
    await q('INSERT INTO schedule_subs (user_id, schedule_id) VALUES ($1,$2) ON CONFLICT (user_id) DO UPDATE SET schedule_id=$2, joined_at=now() RETURNING 1 x', [body.uid, sc.id]);
    await q('UPDATE users SET grp=$2 WHERE id=$1 RETURNING 1 x', [body.uid, grp]);
    return json({ ok: true, id: sc.id });
  }
  if (p === '/api/schedule/leave' && m === 'POST') {
    if (!validUid(body.uid)) return bad('bad request');
    await q('DELETE FROM schedule_subs WHERE user_id=$1 RETURNING 1 x', [body.uid]);
    return json({ ok: true });
  }
  if (p === '/api/schedule/morning' && m === 'POST') {
    if (!validUid(body.uid)) return bad('bad request');
    await q('UPDATE schedule_subs SET morning=$2 WHERE user_id=$1 RETURNING 1 x', [body.uid, !!body.on]);
    return json({ ok: true, morning: !!body.on });
  }
  if (p === '/api/schedule/item' && m === 'POST') {
    if (!validUid(body.uid) || !(await userExists(body.uid))) return bad('Avval profilni to‘ldiring', 401);
    if (await isBlocked(body.uid)) return bad('Qoidabuzarlik sababli tahrirlash cheklangan', 403);
    const sub = (await q('SELECT schedule_id FROM schedule_subs WHERE user_id=$1', [body.uid])).rows[0];
    if (!sub) return bad('Avval guruhingiz jadvaliga ulaning', 403);
    const sid = sub.schedule_id;
    const recent = (await q("SELECT count(*)::int n FROM reminders WHERE user_id=$1 AND kind LIKE 'schedit:%' AND sent_at > now() - interval '1 hour'", [body.uid])).rows[0].n;
    if (recent > 60 && !admin) return bad('Juda ko‘p o‘zgartirish — biroz kuting', 429);
    if (body.delete && Number.isInteger(body.id)) {
      await q('DELETE FROM schedule_items WHERE id=$1 AND schedule_id=$2 RETURNING 1 x', [body.id, sid]);
    } else {
      const dow = +body.dow, starts = str(body.starts, 5), ends = str(body.ends, 5), subject = str(body.subject, 60);
      if (!(dow >= 1 && dow <= 6)) return bad('Kunni tanlang');
      if (!/^\d{2}:\d{2}$/.test(starts)) return bad('Boshlanish vaqtini kiriting');
      if (ends && !/^\d{2}:\d{2}$/.test(ends)) return bad('Tugash vaqti noto‘g‘ri');
      if (subject.length < 2) return bad('Fan nomini yozing');
      const vals = [dow, starts, ends || null, subject, str(body.room, 20) || null, str(body.teacher, 60) || null];
      if (Number.isInteger(body.id)) await q('UPDATE schedule_items SET dow=$3, starts=$4, ends=$5, subject=$6, room=$7, teacher=$8 WHERE id=$1 AND schedule_id=$2 RETURNING 1 x', [body.id, sid, ...vals]);
      else {
        if ((await q('SELECT count(*)::int n FROM schedule_items WHERE schedule_id=$1', [sid])).rows[0].n >= 60) return bad('Jadvalda 60 tadan ko‘p dars bo‘lmaydi');
        await q('INSERT INTO schedule_items (schedule_id, dow, starts, ends, subject, room, teacher) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING 1 x', [sid, ...vals]);
      }
    }
    await q('UPDATE schedules SET updated_at=now(), updated_by=$2 WHERE id=$1 RETURNING 1 x', [sid, body.uid]);
    await q("INSERT INTO reminders (user_id, kind, ok) VALUES ($1, 'schedit:' || extract(epoch from clock_timestamp())::text, true) RETURNING 1 x", [body.uid]).catch(() => {});
    return json({ ok: true });
  }
  // ---- kalendar: national holidays (for everyone) + university dates (sessiya, ta'til) for that university only
  if (p === '/api/calendar' && m === 'GET') {
    const uni = validUid(uid) ? ((await q('SELECT university FROM users WHERE id=$1', [uid])).rows[0] || {}).university : null;
    const r = await q(`SELECT id, to_char(day,'YYYY-MM-DD') AS day, title, kind, university, approx FROM calendar_days
      WHERE day >= (now() AT TIME ZONE '${TZ}')::date - 1 AND day < (now() AT TIME ZONE '${TZ}')::date + 400
        AND (university IS NULL OR university=$1 OR $2) ORDER BY day, id`, [uni || '', !!admin]);
    return json({ days: r.rows, university: uni || null });
  }
  if (p === '/api/admin/calendar' && m === 'POST') {
    if (!admin) return bad('forbidden', 403);
    if (body.delete && Number.isInteger(body.id)) { await q('DELETE FROM calendar_days WHERE id=$1 RETURNING 1 x', [body.id]); return json({ ok: true }); }
    const day = str(body.day, 10), title = str(body.title, 80), kind = ['dam', 'muhim', 'univer'].includes(body.kind) ? body.kind : 'dam';
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || isNaN(Date.parse(day))) return bad('Sanani tanlang');
    if (title.length < 3) return bad('Nomini yozing');
    const uni = kind === 'univer' ? str(body.university, 80) || null : null;
    if (Number.isInteger(body.id)) await q('UPDATE calendar_days SET day=$2, title=$3, kind=$4, university=$5, approx=$6 WHERE id=$1 RETURNING 1 x', [body.id, day, title, kind, uni, !!body.approx]);
    else await q('INSERT INTO calendar_days (day, title, kind, university, approx, created_by) VALUES ($1,$2,$3,$4,$5,$6) RETURNING 1 x', [day, title, kind, uni, !!body.approx, uid || 'admin']);
    return json({ ok: true });
  }
  // ---- karyera
  if (p === '/api/jobs' && m === 'GET') {
    if (!(await q('SELECT 1 x FROM jobs LIMIT 1')).rowCount) await careerSync(true).catch(() => {});
    const jobs = (await q(`SELECT j.id, j.text, j.posted_at, j.tags, (SELECT count(*) FROM job_events e WHERE e.job_id=j.id AND e.kind='open')::int opens
      FROM jobs j WHERE ${JOB_SQL_OK} ORDER BY j.id DESC LIMIT 60`)).rows;
    const sub = validUid(uid) ? (await q('SELECT tags FROM job_subs WHERE user_id=$1', [uid])).rows[0] : null;
    return json({ jobs, topics: JOB_TOPICS.map(([k, l]) => ({ k, l })), subs: sub ? sub.tags : [], channel: JOB_CHANNEL });
  }
  if (p === '/api/admin/career' && m === 'GET') {
    if (!admin) return bad('forbidden', 403);
    const tot = (await q(`SELECT (SELECT count(*) FROM jobs j WHERE ${JOB_SQL_OK})::int jobs,
      (SELECT count(*) FROM job_events WHERE kind='open')::int opens, (SELECT count(*) FROM job_events WHERE kind='apply')::int applies,
      (SELECT count(*) FROM job_events WHERE kind='channel')::int channel, (SELECT count(*) FROM job_subs)::int subs,
      (SELECT count(DISTINCT user_id) FROM job_events)::int students,
      (SELECT count(*) FROM reminders WHERE kind LIKE 'job\\_%' AND ok)::int alerts`)).rows[0];
    const topics = (await q('SELECT t, count(*)::int n FROM job_subs, unnest(tags) t GROUP BY t ORDER BY n DESC')).rows;
    const jobs = (await q(`SELECT j.id, j.text, j.posted_at, j.tags,
      (SELECT count(*) FROM job_events e WHERE e.job_id=j.id AND e.kind='open')::int opens,
      (SELECT count(*) FROM job_events e WHERE e.job_id=j.id AND e.kind='apply')::int applies
      FROM jobs j WHERE ${JOB_SQL_OK} ORDER BY j.id DESC LIMIT 40`)).rows.map((j) => ({ ...j, title: jobTitle(j.text), text: undefined }));
    return json({ ...tot, topics, list: jobs, labels: Object.fromEntries(JOB_TOPICS.map(([k, l]) => [k, l])), channel: JOB_CHANNEL });
  }
  if (p === '/api/jobs/subs' && m === 'PUT') {
    if (!validUid(body.uid) || !(await userExists(body.uid))) return bad('Avval profilni to‘ldiring', 401);
    const tags = [...new Set((Array.isArray(body.tags) ? body.tags : []).filter((t) => t === 'hammasi' || JOB_KEYS.includes(t)))];
    if (!tags.length) await q('DELETE FROM job_subs WHERE user_id=$1 RETURNING 1 x', [body.uid]);
    else await q('INSERT INTO job_subs (user_id, tags, updated_at) VALUES ($1,$2,now()) ON CONFLICT (user_id) DO UPDATE SET tags=EXCLUDED.tags, updated_at=now() RETURNING 1 x', [body.uid, tags]);
    return json({ subs: tags });
  }
  if ((mm = p.match(/^\/api\/jobs\/(\d+)\/event$/)) && m === 'POST') {
    if (!validUid(body.uid) || !['open', 'apply', 'channel'].includes(body.kind)) return bad('bad request');
    await q('INSERT INTO job_events (job_id, user_id, kind) SELECT $1,$2,$3 WHERE EXISTS (SELECT 1 FROM jobs WHERE id=$1) ON CONFLICT DO NOTHING RETURNING 1 x', [+mm[1], body.uid, body.kind]);
    return json({ ok: true });
  }

  // ---- problems
  if (p === '/api/problems' && m === 'GET') {
    const tab = url.searchParams.get('tab') || 'top';
    const kind = KINDS.includes(url.searchParams.get('kind')) ? url.searchParams.get('kind') : '';
    // all=1 is the UniVoice "Davra": one Reddit-style feed with every kind and status, filtered by #tags.
    const all = url.searchParams.get('all') === '1';
    const cat = CATS.includes(url.searchParams.get('cat')) ? url.searchParams.get('cat') : '';
    const tag = str(url.searchParams.get('tag') || '', 30).toLowerCase().replace(/[^\p{L}\p{N}_]/gu, '').replace(/_/g, '\\_');
    const params = [uid];
    let where = all ? (tab === 'done' ? "p.status='hal'" : 'TRUE') : tab === 'done' ? "p.status='hal'" : "p.status<>'hal'";
    // "Kuzatayotganlarim": posts by people I follow (never their anonymous ones) and posts they reposted.
    const following = tab === 'following';
    if (following) where += ` AND ((p.author_id IN (SELECT followee_id FROM follows WHERE follower_id=$1) AND NOT p.anon)
      OR EXISTS (SELECT 1 FROM reposts rp JOIN follows f ON f.followee_id=rp.user_id WHERE rp.problem_id=p.id AND f.follower_id=$1))`;
    // Plain questions live in their own FAQ list, not mixed into the main feed.
    if (kind) where += ` AND p.kind='${kind}'`; else if (!all) where += " AND p.kind<>'savol'";
    if (cat) { params.push(cat); where += ` AND p.category=$${params.length}`; }
    if (tag) { params.push('%#' + tag + '%'); where += ` AND (p.title || ' ' || coalesce(p.body,'')) ILIKE $${params.length}`; }
    const order = following ? 'greatest(p.created_at, coalesce(rb.at, p.created_at)) DESC' : tab === 'new' ? 'p.created_at DESC' : tab === 'done' ? 'p.resolved_at DESC NULLS LAST'
      : tab === 'hot' ? '(count_votes + 1) / power(extract(epoch from (now() - p.created_at)) / 3600 + 2, 1.5) DESC, p.created_at DESC'
      : 'votes DESC, p.created_at DESC';
    const r = await q(`SELECT p.id, p.kind, p.title, p.body, p.category, p.status, p.created_at, p.anon,
      CASE WHEN p.anon THEN NULL ELSE u.name END author, CASE WHEN p.anon THEN NULL ELSE u.knight_no END author_knight, CASE WHEN p.anon THEN NULL ELSE u.title END author_title, CASE WHEN p.anon THEN NULL ELSE u.badges END author_badges,
      CASE WHEN p.anon THEN NULL ELSE u.role END author_role, CASE WHEN p.anon THEN NULL ELSE u.position END author_position, (NOT p.anon AND EXISTS(SELECT 1 FROM admins a WHERE a.user_id=p.author_id)) author_team,
      (SELECT count(*) FROM votes v WHERE v.problem_id=p.id)::int votes,
      EXISTS(SELECT 1 FROM votes v WHERE v.problem_id=p.id AND v.user_id=$1) voted,
      (p.author_id=$1) mine,
      (SELECT count(*) FROM problem_comments c WHERE c.problem_id=p.id)::int comments,
      EXISTS(SELECT 1 FROM problem_comments c WHERE c.problem_id=p.id AND c.team) answered,
      (SELECT coalesce(json_agg(ph.id ORDER BY ph.pos), '[]') FROM problem_photos ph WHERE ph.problem_id=p.id) photos,
      (p.dekanat_at IS NOT NULL) dekanat,
      CASE WHEN p.anon THEN NULL ELSE p.author_id END author_id, CASE WHEN p.anon THEN NULL ELSE u.photo_url END author_photo,
      CASE WHEN p.anon THEN NULL ELSE u.major END author_major, CASE WHEN p.anon THEN NULL ELSE u.year END author_year,
      (NOT p.anon AND EXISTS(SELECT 1 FROM follows f WHERE f.follower_id=$1 AND f.followee_id=p.author_id)) following,
      (SELECT count(*) FROM reposts r2 WHERE r2.problem_id=p.id)::int reposts,
      EXISTS(SELECT 1 FROM reposts r2 WHERE r2.problem_id=p.id AND r2.user_id=$1) reposted,
      rb.name repost_by,
      (SELECT json_build_object('id', v.id, 'd', v.duration, 'w', v.width, 'h', v.height, 't', v.thumb_file_id IS NOT NULL) FROM problem_videos v WHERE v.problem_id=p.id ORDER BY v.id LIMIT 1) video
      FROM problems p LEFT JOIN users u ON u.id=p.author_id
      CROSS JOIN LATERAL (SELECT count(*)::float count_votes FROM votes v WHERE v.problem_id=p.id) cv
      LEFT JOIN LATERAL (SELECT ru.name, rp.created_at at FROM reposts rp JOIN follows f ON f.followee_id=rp.user_id AND f.follower_id=$1
        JOIN users ru ON ru.id=rp.user_id WHERE rp.problem_id=p.id ORDER BY rp.created_at DESC LIMIT 1) rb ON TRUE
      WHERE ${where} ORDER BY ${order} LIMIT 100`, params);
    return json({ problems: r.rows, review_at: REVIEW_AT, dekanat_at: DEKANAT_AT });
  }
  if ((mm = p.match(/^\/api\/problems\/img\/(\d+)$/)) && m === 'GET') {
    const r = await q('SELECT mime, data FROM problem_photos WHERE id=$1', [+mm[1]]);
    if (!r.rowCount) return new Response('not found', { status: 404, headers: CORS });
    return new Response(Buffer.from(r.rows[0].data, 'base64'), { headers: { 'content-type': r.rows[0].mime, 'cache-control': 'public, max-age=31536000, immutable', ...CORS } });
  }
  // ---- video: stored in Telegram (sent to the uploader's chat with the bot, then deleted there), streamed back through here
  if (p === '/api/media/video' && m === 'POST') {
    if (!validUid(uid) || !uid.startsWith('tg') || !(await userExists(uid))) return bad('Video yuklash uchun ilovani Telegram orqali oching', 401);
    if (await isBlocked(uid)) return bad('Qoidabuzarlik sababli yuklash cheklangan', 403);
    if ((await q("SELECT count(*)::int n FROM problem_videos WHERE user_id=$1 AND created_at > now() - interval '24 hours'", [uid])).rows[0].n >= VIDEO_DAILY && !admin) return bad(`Kuniga ${VIDEO_DAILY} tadan ko‘p video yuklab bo‘lmaydi`, 429);
    const mime = (req.headers.get('content-type') || '').split(';')[0].trim();
    if (!/^video\/(mp4|quicktime|webm|x-m4v|3gpp)$/.test(mime)) return bad('Faqat video fayl (mp4, mov, webm)');
    const buf = await req.arrayBuffer().catch(() => null);
    if (!buf || !buf.byteLength) return bad('Video kelmadi');
    if (buf.byteLength > VIDEO_MAX_BYTES) return bad('Video 20 MB dan katta bo‘lmasin');
    const fd = new FormData();
    fd.append('chat_id', uid.slice(2));
    fd.append('supports_streaming', 'true');
    fd.append('disable_notification', 'true');
    fd.append('video', new Blob([buf], { type: mime }), 'video.' + (mime.split('/')[1] === 'quicktime' ? 'mov' : mime.split('/')[1]));
    const t = await fetch(`https://api.telegram.org/bot${BOT_TOKEN}/sendVideo`, { method: 'POST', body: fd }).then((x) => x.json()).catch(() => null);
    if (!t || !t.ok) return bad(t && t.error_code === 403 ? 'Avval @' + BOT_USERNAME + ' botida «Start»ni bosing, keyin qayta yuklang' : 'Videoni yuklab bo‘lmadi, qayta urinib ko‘ring', 502);
    const v = t.result.video || t.result.animation || t.result.document;
    tg('deleteMessage', { chat_id: uid.slice(2), message_id: t.result.message_id }).catch(() => {});
    if (!v) return bad('Videoni o‘qib bo‘lmadi');
    if (v.duration && v.duration > VIDEO_MAX_SEC + 1) return bad(`Video ${VIDEO_MAX_SEC} soniyadan uzun bo‘lmasin`);
    const r = await q('INSERT INTO problem_videos (user_id, file_id, thumb_file_id, duration, width, height, size, mime) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id',
      [uid, v.file_id, (v.thumbnail || v.thumb || {}).file_id || null, v.duration || null, v.width || null, v.height || null, buf.byteLength, mime]);
    return json({ id: r.rows[0].id, duration: v.duration || null }, 201);
  }
  if (p === '/api/media/mine' && m === 'GET') {
    if (!validUid(uid)) return json({ videos: [] });
    const r = await q("SELECT id, duration, (thumb_file_id IS NOT NULL) t FROM problem_videos WHERE user_id=$1 AND problem_id IS NULL AND created_at > now() - interval '2 days' ORDER BY id DESC LIMIT 5", [uid]);
    return json({ videos: r.rows });
  }
  if ((mm = p.match(/^\/api\/media\/(video|vthumb)\/(\d+)$/)) && m === 'GET') {
    const v = (await q('SELECT file_id, thumb_file_id, mime FROM problem_videos WHERE id=$1', [+mm[2]])).rows[0];
    const fid = v && (mm[1] === 'video' ? v.file_id : v.thumb_file_id);
    if (!fid) return new Response('not found', { status: 404, headers: CORS });
    const path = await tgFilePath(fid);
    if (!path) return new Response('not found', { status: 404, headers: CORS });
    const h = { ...CORS, 'content-type': mm[1] === 'video' ? (v.mime === 'video/quicktime' ? 'video/mp4' : v.mime || 'video/mp4') : 'image/jpeg', 'accept-ranges': 'bytes', 'cache-control': 'public, max-age=86400' };
    // Telegram's file server doesn't honour Range, so players stalled midway. Fetch the whole file once
    // (≤20 MB, kept in memory per isolate) and serve byte ranges ourselves.
    const buf = await tgFileBytes(fid, path);
    if (!buf) { tgPathCache.delete(fid); return new Response('not found', { status: 404, headers: CORS }); }
    const total = buf.byteLength, range = req.headers.get('range');
    const rm = range && range.match(/bytes=(\d*)-(\d*)/);
    if (rm && (rm[1] || rm[2])) {
      let a = rm[1] ? +rm[1] : Math.max(0, total - +rm[2]), b = rm[1] && rm[2] ? Math.min(+rm[2], total - 1) : total - 1;
      if (a >= total || a > b) return new Response(null, { status: 416, headers: { ...h, 'content-range': `bytes */${total}` } });
      return new Response(buf.subarray(a, b + 1), { status: 206, headers: { ...h, 'content-range': `bytes ${a}-${b}/${total}`, 'content-length': String(b - a + 1) } });
    }
    return new Response(buf, { status: 200, headers: { ...h, 'content-length': String(total) } });
  }
  if ((mm = p.match(/^\/api\/admin\/problems\/(\d+)\/block$/)) && m === 'POST') {
    if (!admin) return bad('forbidden', 403);
    // Blocks the author without telling the admin who it is (anonymous posts stay anonymous).
    const r = await q('UPDATE users SET blocked=true WHERE id=(SELECT author_id FROM problems WHERE id=$1) RETURNING 1 x', [+mm[1]]);
    if (body.delete) await q('DELETE FROM problems WHERE id=$1 RETURNING 1 x', [+mm[1]]);
    return json({ ok: !!r.rowCount });
  }
  // ---- social: follow a student, repost a post (both toggles)
  if (p === '/api/follow' && m === 'POST') {
    const target = str(body.target, 40);
    if (!validUid(body.uid) || !(await userExists(body.uid))) return bad('Avval profilni to‘ldiring', 401);
    if (!target || target === body.uid || !(await userExists(target))) return bad('Talaba topilmadi', 404);
    const del = await q('DELETE FROM follows WHERE follower_id=$1 AND followee_id=$2 RETURNING 1 x', [body.uid, target]);
    if (!del.rowCount) await q('INSERT INTO follows (follower_id, followee_id) VALUES ($1,$2) ON CONFLICT DO NOTHING RETURNING 1 x', [body.uid, target]);
    const n = (await q('SELECT count(*)::int n FROM follows WHERE followee_id=$1', [target])).rows[0].n;
    return json({ following: !del.rowCount, followers: n });
  }
  if ((mm = p.match(/^\/api\/problems\/(\d+)\/repost$/)) && m === 'POST') {
    if (!validUid(body.uid) || !(await userExists(body.uid))) return bad('Avval profilni to‘ldiring', 401);
    if (!(await q('SELECT 1 x FROM problems WHERE id=$1', [+mm[1]])).rowCount) return bad('Post topilmadi', 404);
    const del = await q('DELETE FROM reposts WHERE user_id=$1 AND problem_id=$2 RETURNING 1 x', [body.uid, +mm[1]]);
    if (!del.rowCount) await q('INSERT INTO reposts (user_id, problem_id) VALUES ($1,$2) ON CONFLICT DO NOTHING RETURNING 1 x', [body.uid, +mm[1]]);
    const n = (await q('SELECT count(*)::int n FROM reposts WHERE problem_id=$1', [+mm[1]])).rows[0].n;
    return json({ reposted: !del.rowCount, reposts: n });
  }
  // ---- comments: anyone with a profile can comment; team answers are marked and tell the author
  if ((mm = p.match(/^\/api\/problems\/(\d+)\/comments$/)) && m === 'GET') {
    const r = await q(`SELECT c.id, c.body, c.team, c.created_at, (c.user_id=$2) mine,
      u.name author, u.position author_position, u.knight_no author_knight
      FROM problem_comments c LEFT JOIN users u ON u.id=c.user_id WHERE c.problem_id=$1 ORDER BY c.created_at LIMIT 300`, [+mm[1], uid]);
    return json({ comments: r.rows });
  }
  if ((mm = p.match(/^\/api\/problems\/(\d+)\/comments$/)) && m === 'POST') {
    if (!validUid(body.uid) || !(await userExists(body.uid))) return bad('Avval profilni to‘ldiring', 401);
    const id = +mm[1];
    const text = str(body.body, 1000);
    if (text.length < 2) return bad('Izoh yozing');
    const pr = (await q('SELECT author_id, title, kind, status, assigned_pos FROM problems WHERE id=$1', [id])).rows[0];
    if (!pr) return bad('Post topilmadi', 404);
    if (await isBlocked(body.uid)) return bad('Qoidabuzarlik sababli izoh yozish cheklangan', 403);
    const recent = await q("SELECT count(*)::int n FROM problem_comments WHERE user_id=$1 AND created_at > now() - interval '1 hour'", [body.uid]);
    if (recent.rows[0].n >= 20 && !admin) return bad('Bir soatda 20 tadan ko‘p izoh yozib bo‘lmaydi', 429);
    // A team answer: full admins, or the Head the problem is routed to.
    const team = !!admin || !!(myPos && pr.assigned_pos === myPos);
    const r = await q('INSERT INTO problem_comments (problem_id,user_id,body,team) VALUES ($1,$2,$3,$4) RETURNING id', [id, body.uid, text, team]);
    if (pr.author_id && pr.author_id !== body.uid) {
      await notify(pr.author_id, team
        ? `🛡 <b>UniVoice jamoasi</b> murojaatingizga javob yozdi:\n«${esc(pr.title)}»\n\n${esc(text.slice(0, 300))}`
        : `💬 «${esc(pr.title)}» postingizga yangi izoh:\n\n${esc(text.slice(0, 200))}`);
    }
    return json({ id: r.rows[0].id, team }, 201);
  }
  if ((mm = p.match(/^\/api\/comments\/(\d+)$/)) && m === 'DELETE') {
    const d = await q('DELETE FROM problem_comments WHERE id=$1 AND ($2 OR user_id=$3) RETURNING 1 x', [+mm[1], !!admin, uid]);
    if (!d.rowCount) return bad('Ruxsat yo‘q', 403);
    return json({ ok: true });
  }
  if (p === '/api/problems' && m === 'POST') {
    if (!validUid(body.uid) || !(await userExists(body.uid))) return bad('Avval profilni to‘ldiring', 401);
    const title = str(body.title, 140);
    const kind = KINDS.includes(body.kind) ? body.kind : 'muammo';
    if (title.length < (kind === 'post' || kind === 'kerak' ? 3 : TITLE_MIN)) return bad(kind === 'post' ? 'Biror narsa yozing' : `Birinchi qator kamida ${TITLE_MIN} belgidan iborat bo‘lsin — aniqroq yozing`);
    const photos = (Array.isArray(body.photos) ? body.photos : []).slice(0, PROBLEM_PHOTOS)
      .map((s) => typeof s === 'string' && s.match(/^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/)).filter(Boolean);
    if (photos.some((x) => x[2].length > 700000)) return bad('Rasm juda katta');
    if (kind === 'elon' && !admin && !leader) return bad('E’lonni faqat adminlar va ◇ yetakchilar joylay oladi', 403);
    const category = kind === 'muammo' ? (CATS.includes(body.category) ? body.category : 'Boshqa') : '';
    // "Kerak" posts need a real name so people can respond; announcements are signed by the club.
    const anon = (kind === 'muammo' || kind === 'savol') && !!body.anon;
    if (await isBlocked(body.uid)) return bad('Qoidabuzarlik sababli post yozish cheklangan', 403);
    if (anon && !admin && (await q("SELECT count(*)::int n FROM problems WHERE author_id=$1 AND anon AND created_at > now() - interval '24 hours'", [body.uid])).rows[0].n >= ANON_DAILY)
      return bad(`Kuniga ${ANON_DAILY} tadan ko‘p anonim post yozib bo‘lmaydi. Ism bilan yozing yoki ertaga qayta urining`, 429);
    const recent = await q("SELECT count(*)::int n FROM problems WHERE author_id=$1 AND created_at > now() - interval '1 hour'", [body.uid]);
    if (recent.rows[0].n >= 5 && !admin) return bad('Bir soatda 5 tadan ko‘p post yozib bo‘lmaydi', 429);
    const r = await q('INSERT INTO problems (title,body,category,anon,author_id,kind) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id',
      [title, str(body.body, 2000), category, anon, body.uid, kind]);
    await q('INSERT INTO votes VALUES ($1,$2) ON CONFLICT DO NOTHING RETURNING 1 x', [r.rows[0].id, body.uid]);
    // One photo per statement keeps each SQL request small.
    for (let i = 0; i < photos.length; i++) await q('INSERT INTO problem_photos (problem_id,pos,mime,data) VALUES ($1,$2,$3,$4) RETURNING 1 x', [r.rows[0].id, i, photos[i][1], photos[i][2]]);
    if (Number.isInteger(body.video_id)) await q('UPDATE problem_videos SET problem_id=$1 WHERE id=$2 AND user_id=$3 AND problem_id IS NULL RETURNING 1 x', [r.rows[0].id, body.video_id, body.uid]);
    if (kind === 'muammo') { await ensurePositions(); await routeProblem(r.rows[0].id, category, body.uid, title).catch((e) => console.error('route', e)); }
    return json({ id: r.rows[0].id }, 201);
  }
  if ((mm = p.match(/^\/api\/problems\/(\d+)\/vote$/)) && m === 'POST') {
    if (!validUid(body.uid) || !(await userExists(body.uid))) return bad('Avval profilni to‘ldiring', 401);
    const id = +mm[1];
    const del = await q('DELETE FROM votes WHERE problem_id=$1 AND user_id=$2 RETURNING 1 x', [id, body.uid]);
    if (!del.rowCount) await q('INSERT INTO votes VALUES ($1,$2) ON CONFLICT DO NOTHING RETURNING 1 x', [id, body.uid]);
    const c = await q('SELECT count(*)::int n FROM votes WHERE problem_id=$1', [id]);
    const n = c.rows[0].n;
    if (!del.rowCount) {
      const pr = (await q('SELECT author_id, title, kind, notified_votes FROM problems WHERE id=$1', [id])).rows[0];
      if (pr && pr.author_id && pr.author_id !== body.uid) {
        const hit = MILESTONES.filter((x) => x <= n).pop();
        if (hit && hit > pr.notified_votes) {
          await q('UPDATE problems SET notified_votes=$1 WHERE id=$2 AND notified_votes<$1 RETURNING 1 x', [hit, id]);
          await notify(pr.author_id, `📣 «${esc(pr.title)}» posti <b>${hit} ta ovoz</b> to‘pladi!${pr.kind === 'muammo' ? ' Muammo ko‘pchilikni qiynayotgani ko‘rinib turibdi.' : ''}`);
        }
        await tryAwardKnight(pr.author_id);
      }
      if (pr && pr.kind === 'muammo') await ladderCheck(id, n).catch((e) => console.error('ladder', e));
    }
    return json({ voted: !del.rowCount, votes: n });
  }
  if ((mm = p.match(/^\/api\/problems\/(\d+)$/)) && m === 'PATCH') {
    if (!admin && !(myPos && (await q('SELECT 1 x FROM problems WHERE id=$1 AND assigned_pos=$2', [+mm[1], myPos])).rowCount)) return bad('Ruxsat yo‘q', 403);
    if (!STATUSES.includes(body.status)) return bad('Noto‘g‘ri holat');
    const up = await q("UPDATE problems SET status=$1, resolved_at = CASE WHEN $1='hal' THEN now() ELSE NULL END WHERE id=$2 RETURNING author_id, title", [body.status, +mm[1]]);
    if (up.rowCount) {
      const labels = { yangi: 'Yangi', qabul: 'Ko‘rib chiqilmoqda 📥', jarayonda: 'Jarayonda ⚙️', hal: 'Hal qilindi ✅' };
      const extra = body.status === 'hal' ? '\n\nRahmat! Ovozingiz natija berdi.' : '';
      await notify(up.rows[0].author_id, `Murojaatingiz holati yangilandi:\n«${esc(up.rows[0].title)}»\n\n<b>${labels[body.status]}</b>${extra}`);
    }
    return json({ ok: true });
  }
  if ((mm = p.match(/^\/api\/problems\/(\d+)$/)) && m === 'DELETE') {
    if (!admin && !leader) return bad('Ruxsat yo‘q', 403);
    const d = await q("DELETE FROM problems WHERE id=$1 AND ($2 OR (author_id=$3 AND kind='elon')) RETURNING 1 x", [+mm[1], !!admin, uid]);
    if (!d.rowCount) return bad('Faqat o‘zingizning e’loningizni o‘chira olasiz', 403);
    return json({ ok: true });
  }

  // ---- market: students list what they have; "Olish" connects the buyer with the seller
  if ((mm = p.match(/^\/api\/market\/img\/(\d+)$/)) && m === 'GET') {
    const r = await q('SELECT mime, data FROM listing_photos WHERE id=$1', [+mm[1]]);
    if (!r.rowCount) return new Response('not found', { status: 404, headers: CORS });
    return new Response(Buffer.from(r.rows[0].data, 'base64'), { headers: { 'content-type': r.rows[0].mime, 'cache-control': 'public, max-age=31536000, immutable', ...CORS } });
  }
  if (p === '/api/market' && m === 'GET') {
    const cat = MARKET_CATS.includes(url.searchParams.get('cat')) ? url.searchParams.get('cat') : '';
    const term = str(url.searchParams.get('q') || '', 60);
    const mine = url.searchParams.get('mine') === '1';
    const r = await q(`SELECT l.id, l.title, l.price, l.category, l.condition, l.status, l.created_at, (l.seller_id=$1) mine,
      (SELECT id FROM listing_photos ph WHERE ph.listing_id=l.id ORDER BY pos LIMIT 1) photo,
      (SELECT count(*) FROM market_wants w WHERE w.listing_id=l.id)::int wants,
      (SELECT count(*) FROM market_reports mr WHERE mr.listing_id=l.id)::int reports,
      u.name seller, u.knight_no, u.title seller_title, u.role, u.position, EXISTS(SELECT 1 FROM admins a WHERE a.user_id=u.id) team
      FROM listings l JOIN users u ON u.id=l.seller_id
      WHERE ${mine ? 'l.seller_id=$1' : url.searchParams.get('hidden') === '1' && admin ? "l.status='yashirin'" : "l.status='faol'"} AND ($2='' OR l.category=$2)
        AND ($3='' OR l.title ILIKE '%'||$3||'%' OR l.description ILIKE '%'||$3||'%')
      ORDER BY (l.status='faol') DESC, l.created_at DESC LIMIT 100`, [uid, cat, term]);
    return json({ listings: r.rows, categories: MARKET_CATS });
  }
  if (p === '/api/market' && m === 'POST') {
    if (!tu && !admin) return bad('E’lon faqat Telegram ichida joylanadi', 401);
    const me = validUid(body.uid) ? (await q('SELECT * FROM users WHERE id=$1', [body.uid])).rows[0] : null;
    if (!profileFilled(me)) return bad('E’lon berish uchun avval profilingizni to‘ldiring (yo‘nalish va kurs)', 401);
    const title = str(body.title, 100);
    if (title.length < 3) return bad('Nomini yozing');
    const photos = (Array.isArray(body.photos) ? body.photos : []).slice(0, MARKET_PHOTOS)
      .map((s) => typeof s === 'string' && s.match(/^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=]+)$/)).filter(Boolean);
    if (!photos.length) return bad('Kamida bitta rasm qo‘shing');
    if (photos.some((x) => x[2].length > 700000)) return bad('Rasm juda katta');
    const day = await q(`SELECT count(*)::int n FROM listings WHERE seller_id=$1 AND created_at > now() - interval '1 day'`, [me.id]);
    if (day.rows[0].n >= 10 && !admin) return bad('Bir kunda 10 tadan ko‘p e’lon berib bo‘lmaydi', 429);
    const price = body.price === null || body.price === '' || body.price === undefined ? null : Math.max(0, Math.min(1e9, parseInt(body.price) || 0));
    const r = await q(`INSERT INTO listings (seller_id,title,description,price,category,condition) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
      [me.id, title, str(body.description, 1500), price, MARKET_CATS.includes(body.category) ? body.category : 'Boshqa', MARKET_COND[body.condition] ? body.condition : 'yaxshi']);
    const id = r.rows[0].id;
    // One photo per statement keeps each SQL request small.
    for (let i = 0; i < photos.length; i++) await q('INSERT INTO listing_photos (listing_id,pos,mime,data) VALUES ($1,$2,$3,$4) RETURNING 1 x', [id, i, photos[i][1], photos[i][2]]);
    return json({ id }, 201);
  }
  if ((mm = p.match(/^\/api\/market\/(\d+)$/)) && m === 'GET') {
    const r = await q(`SELECT l.*, (l.seller_id=$2) mine,
      (SELECT coalesce(json_agg(id ORDER BY pos), '[]') FROM listing_photos ph WHERE ph.listing_id=l.id) photos,
      (SELECT count(*) FROM market_wants w WHERE w.listing_id=l.id)::int wants,
      EXISTS(SELECT 1 FROM market_wants w WHERE w.listing_id=l.id AND w.buyer_id=$2) wanted,
      json_build_object('id', u.id, 'name', u.name, 'major', u.major, 'year', u.year, 'photo_url', u.photo_url, 'knight_no', u.knight_no, 'title', u.title, 'role', u.role, 'position', u.position,
        'team', EXISTS(SELECT 1 FROM admins a WHERE a.user_id=u.id), 'sold', (SELECT count(*) FROM listings s WHERE s.seller_id=u.id AND s.status='sotildi')::int) seller
      FROM listings l JOIN users u ON u.id=l.seller_id WHERE l.id=$1`, [+mm[1], uid]);
    if (!r.rowCount) return bad('E’lon topilmadi', 404);
    const l = r.rows[0];
    if (l.status === 'yashirin' && !l.mine && !admin) return bad('E’lon tekshiruvda', 404);
    l.reported = (await q('SELECT 1 x FROM market_reports WHERE listing_id=$1 AND reporter_id=$2', [l.id, uid])).rowCount > 0;
    if (l.mine || admin) l.reports = (await q('SELECT reason, created_at FROM market_reports WHERE listing_id=$1 ORDER BY created_at DESC', [l.id])).rows;
    if (l.mine) l.buyers = (await q(`SELECT u.id, u.name, u.username, u.major, u.year, w.created_at FROM market_wants w JOIN users u ON u.id=w.buyer_id
      WHERE w.listing_id=$1 ORDER BY w.created_at DESC`, [l.id])).rows.map((b) => ({ ...b, link: b.id.startsWith('tg') ? dmLink(b) : null }));
    if (l.wanted) l.seller.link = dmLink((await q('SELECT id, username FROM users WHERE id=$1', [l.seller_id])).rows[0]);
    delete l.seller_id;
    return json({ listing: l });
  }
  if ((mm = p.match(/^\/api\/market\/(\d+)$/)) && m === 'PATCH') {
    const id = +mm[1];
    const sets = [], vals = [id, uid, !!admin];
    if (body.status === 'faol' && !admin && (await q("SELECT 1 x FROM listings WHERE id=$1 AND status='yashirin'", [id])).rowCount) return bad('E’lon shikoyatlar sababli tekshiruvda. Jamoa ko‘rib chiqadi.', 403);
    if (body.status === 'faol' || body.status === 'sotildi') { vals.push(body.status); sets.push(`status=$${vals.length}`, `sold_at = CASE WHEN $${vals.length}='sotildi' THEN now() ELSE NULL END`); }
    if (body.price !== undefined) { vals.push(body.price === null || body.price === '' ? null : Math.max(0, Math.min(1e9, parseInt(body.price) || 0))); sets.push(`price=$${vals.length}`); }
    if (body.title !== undefined) { const t = str(body.title, 100); if (t.length < 3) return bad('Nomini yozing'); vals.push(t); sets.push(`title=$${vals.length}`); }
    if (body.description !== undefined) { vals.push(str(body.description, 1500)); sets.push(`description=$${vals.length}`); }
    if (!sets.length) return bad('O‘zgarish yo‘q');
    const r = await q(`UPDATE listings SET ${sets.join(', ')}, updated_at=now() WHERE id=$1 AND (seller_id=$2 OR $3) RETURNING id`, vals);
    if (!r.rowCount) return bad('Faqat o‘zingizning e’loningizni o‘zgartira olasiz', 403);
    return json({ ok: true });
  }
  if ((mm = p.match(/^\/api\/market\/(\d+)$/)) && m === 'DELETE') {
    const r = await q('DELETE FROM listings WHERE id=$1 AND (seller_id=$2 OR $3) RETURNING 1 x', [+mm[1], uid, !!admin]);
    if (!r.rowCount) return bad('Faqat o‘zingizning e’loningizni o‘chira olasiz', 403);
    return json({ ok: true });
  }
  if ((mm = p.match(/^\/api\/market\/(\d+)\/report$/)) && m === 'POST') {
    // Students flag bad listings; MARKET_HIDE_AT reports hide it until the team reviews.
    if (!tu) return bad('Shikoyat faqat Telegram ichida yuboriladi', 401);
    const reason = MARKET_REASONS.includes(body.reason) ? body.reason : 'Boshqa';
    const l = (await q('SELECT id, title, seller_id, status FROM listings WHERE id=$1', [+mm[1]])).rows[0];
    if (!l) return bad('E’lon topilmadi', 404);
    if (l.seller_id === uid) return bad('O‘z e’loningizga shikoyat qilib bo‘lmaydi');
    const ins = await q('INSERT INTO market_reports (listing_id,reporter_id,reason) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING RETURNING 1 x', [l.id, uid, reason]);
    if (!ins.rowCount) return json({ ok: true, already: true });
    const n = (await q('SELECT count(*)::int n FROM market_reports WHERE listing_id=$1', [l.id])).rows[0].n;
    let hidden = false;
    if (n >= MARKET_HIDE_AT && l.status === 'faol') {
      hidden = (await q("UPDATE listings SET status='yashirin', updated_at=now() WHERE id=$1 AND status='faol' RETURNING 1 x", [l.id])).rowCount > 0;
      if (hidden) await notify(l.seller_id, `⚠️ «${esc(l.title)}» e’loningiz bir nechta shikoyat sababli vaqtincha yashirildi. UniVoice jamoasi ko‘rib chiqadi.`);
    }
    const admins = (await q("SELECT user_id FROM admins WHERE scope IS NULL AND user_id LIKE 'tg%'")).rows;
    for (const a of admins) await tg('sendMessage', { chat_id: a.user_id.slice(2), parse_mode: 'HTML',
      text: `🚩 Market shikoyati (${n}-chi): «${esc(l.title)}»\nSabab: <b>${esc(reason)}</b>${hidden ? '\n\nE’lon avtomatik yashirildi.' : ''}\n\nAdmin panel → Market bo‘limida ko‘rib chiqing.`,
      reply_markup: openKb() }).catch(() => {});
    return json({ ok: true, hidden });
  }
  if ((mm = p.match(/^\/api\/market\/(\d+)\/want$/)) && m === 'POST') {
    if (!tu) return bad('«Olish» faqat Telegram ichida ishlaydi', 401);
    const me = (await q('SELECT * FROM users WHERE id=$1', [uid])).rows[0];
    if (!profileFilled(me)) return bad('Olish uchun avval profilingizni to‘ldiring (yo‘nalish va kurs)', 401);
    const l = (await q(`SELECT l.id, l.title, l.price, l.status, u.id seller_id, u.name seller_name, u.username seller_username
      FROM listings l JOIN users u ON u.id=l.seller_id WHERE l.id=$1`, [+mm[1]])).rows[0];
    if (!l) return bad('E’lon topilmadi', 404);
    if (l.seller_id === uid) return bad('Bu sizning e’loningiz');
    if (l.status !== 'faol') return bad('Bu buyum allaqachon sotilgan', 409);
    const day = await q(`SELECT count(*)::int n FROM market_wants WHERE buyer_id=$1 AND created_at > now() - interval '1 day'`, [uid]);
    if (day.rows[0].n >= 20) return bad('Bir kunda 20 tadan ko‘p so‘rov yuborib bo‘lmaydi', 429);
    const ins = await q('INSERT INTO market_wants (listing_id,buyer_id,seller_id) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING RETURNING 1 x', [l.id, uid, l.seller_id]);
    if (ins.rowCount && l.seller_id.startsWith('tg')) {
      const who = [me.major, me.year && me.year + '-kurs'].filter(Boolean).join(', ');
      const kb = [[{ text: `✉️ ${firstName(me.name)}ga yozish`, url: dmLink(me) }], [{ text: '✅ Sotildi deb belgilash', callback_data: `mk:${l.id}:s` }]];
      if (WEBAPP_URL) kb.push([{ text: 'Market’ni ochish', web_app: { url: WEBAPP_URL } }]);
      await tg('sendMessage', { chat_id: l.seller_id.slice(2), parse_mode: 'HTML',
        text: `🛒 <b>${esc(me.name)}</b>${who ? ' (' + esc(who) + ')' : ''} sizning e’loningizni olmoqchi:\n«${esc(l.title)}» — ${priceText(l.price)}\n\nUnga yozib, uchrashuv joyini kelishib oling. Buyumni ko‘rsatib, keyin pulni oling.`,
        reply_markup: { inline_keyboard: kb } }).catch(() => {});
    }
    return json({ ok: true, link: dmLink({ id: l.seller_id, username: l.seller_username }), seller: firstName(l.seller_name), already: !ins.rowCount });
  }

  // ---- events
  if (p.startsWith('/api/clubs') || p.startsWith('/api/vol') || /^\/api\/events\/\d+\/attendance$/.test(p)) {
    const r = await clubsRoute(p, m, url, body, uid, tu && tu.id ? uid : null, admin, myPos);
    if (r) return r;
  }
  if (p === '/api/events' && m === 'GET') {
    const r = await q(`SELECT e.*, ((SELECT count(*) FROM rsvps r WHERE r.event_id=e.id) + (SELECT count(*) FROM event_guests g WHERE g.event_id=e.id))::int going,
      (SELECT json_build_object('name', u.name, 'role', u.role, 'position', u.position) FROM users u WHERE u.id=e.created_by AND u.role='leader') organizer,
      (e.created_by=$1) mine,
      EXISTS(SELECT 1 FROM rsvps r WHERE r.event_id=e.id AND r.user_id=$1) joined,
      (SELECT json_build_object('id', c.id, 'name', c.name, 'emoji', c.emoji, 'logo_v', CASE WHEN c.logo IS NOT NULL THEN c.logo_v END, 'cover_v', CASE WHEN c.cover IS NOT NULL THEN c.cover_v END) FROM clubs c WHERE c.id=e.club_id) club,
      (SELECT v FROM event_covers ec WHERE ec.event_id=e.id) cover_v
      FROM events e WHERE e.starts_at > now() - interval '3 hours' ORDER BY e.starts_at LIMIT 50`, [uid]);
    return json({ events: r.rows });
  }
  if ((mm = p.match(/^\/api\/events\/cover\/(\d+)$/)) && m === 'GET') {
    const r = await q('SELECT mime, data FROM event_covers WHERE event_id=$1', [+mm[1]]);
    if (!r.rowCount) return new Response('not found', { status: 404, headers: CORS });
    return new Response(Buffer.from(r.rows[0].data, 'base64'), { headers: { 'content-type': r.rows[0].mime, 'cache-control': 'public, max-age=31536000, immutable', ...CORS } });
  }
  // Event picture: whoever may delete the event may also set or remove its picture.
  if ((mm = p.match(/^\/api\/events\/(\d+)\/cover$/)) && m === 'POST') {
    const ev = (await q('SELECT id, created_by, club_id FROM events WHERE id=$1', [+mm[1]])).rows[0];
    if (!ev) return bad('Tadbir topilmadi', 404);
    const lead = ev.club_id && tu && tu.id ? (await q('SELECT 1 x FROM clubs WHERE id=$1 AND leader_id=$2', [ev.club_id, uid])).rowCount > 0 : false;
    if (!admin && !leader && !lead && !(tu && tu.id && ev.created_by === uid)) return bad('Ruxsat yo‘q', 403);
    const err = await saveEventCover(ev.id, body.cover);
    if (err) return bad(err);
    return json({ ok: true });
  }
  if (p === '/api/events' && m === 'POST') {
    const clubId = parseInt(body.club_id) || null;
    const club = clubId ? (await q('SELECT id, name, leader_id FROM clubs WHERE id=$1 AND active', [clubId])).rows[0] : null;
    if (clubId && !club) return bad('Klub topilmadi', 404);
    const clubLeader = !!(club && tu && tu.id && club.leader_id === uid);
    if (!admin && !leader && !clubLeader) return bad('Tadbirni adminlar, ◇ yetakchilar va klub rahbarlari qo‘sha oladi', 403);
    const title = str(body.title, 120);
    const starts = new Date(body.starts_at);
    if (!title || isNaN(starts)) return bad('Nom va sana kerak');
    const r = await q('INSERT INTO events (title,description,starts_at,place,capacity,created_by,club_id,price) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id',
      [title, str(body.description, 1000), starts.toISOString(), str(body.place, 80), Math.max(0, parseInt(body.capacity) || 0), uid || 'key', club ? club.id : null, str(body.price, 40) || null]);
    if (body.cover) { const ce = await saveEventCover(r.rows[0].id, body.cover); if (ce) console.error('event cover', ce); }
    let sent = 0;
    if (club) {
      // Club members hear about their club's events straight away.
      const ids = (await q('SELECT user_id FROM club_members WHERE club_id=$1 AND user_id<>$2', [club.id, uid || ''])).rows.map((x) => x.user_id);
      const when = starts.toLocaleString('uz-UZ', { timeZone: 'Asia/Tashkent', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' });
      sent = await notifyMany(ids, `🏛 <b>${esc(club.name)}</b> — yangi tadbir
«${esc(title)}»
🗓 ${when}${str(body.place, 80) ? '\n📍 ' + esc(str(body.place, 80)) : ''}

Ilovada «Qatnashaman»ni bosing — davomat uchun ball beriladi.`);
    }
    return json({ id: r.rows[0].id, sent }, 201);
  }
  if ((mm = p.match(/^\/api\/events\/(\d+)$/)) && m === 'DELETE') {
    const own = tu && tu.id ? (await q('SELECT 1 x FROM events WHERE id=$1 AND created_by=$2', [+mm[1], uid])).rowCount > 0 : false;
    if (!admin && !leader && !own) return bad('Ruxsat yo‘q', 403);
    const d = await q('DELETE FROM events WHERE id=$1 AND ($2 OR created_by=$3) RETURNING 1 x', [+mm[1], !!admin, uid]);
    if (!d.rowCount) return bad('Faqat o‘zingiz qo‘shgan tadbirni o‘chira olasiz', 403);
    return json({ ok: true });
  }
  if ((mm = p.match(/^\/api\/events\/(\d+)\/rsvp$/)) && m === 'POST') {
    if (!validUid(body.uid) || !(await userExists(body.uid))) return bad('Avval profilni to‘ldiring', 401);
    const id = +mm[1];
    const del = await q('DELETE FROM rsvps WHERE event_id=$1 AND user_id=$2 RETURNING 1 x', [id, body.uid]);
    if (!del.rowCount) {
      const e = await q('SELECT capacity, (SELECT count(*) FROM rsvps WHERE event_id=$1)::int going FROM events WHERE id=$1', [id]);
      if (!e.rowCount) return bad('Tadbir topilmadi', 404);
      if (e.rows[0].capacity && e.rows[0].going >= e.rows[0].capacity) return bad('Joylar tugagan', 409);
      await q('INSERT INTO rsvps VALUES ($1,$2) ON CONFLICT DO NOTHING RETURNING 1 x', [id, body.uid]);
      await sendEventLink(id, body.uid);
    }
    return json({ joined: !del.rowCount });
  }
  if ((mm = p.match(/^\/api\/events\/(\d+)\/announce$/)) && m === 'POST') {
    if (!admin) return bad('Ruxsat yo‘q', 403);
    if (body.to === 'all') return await announceEvent(+mm[1], 'all');
    if (!tu || !tu.id) return bad('Sinov uchun ilovani Telegram ichida oching');
    return await announceEvent(+mm[1], String(tu.id));
  }
  if ((mm = p.match(/^\/api\/events\/(\d+)\/attendees$/)) && m === 'GET') {
    const id = +mm[1];
    const ev = (await q('SELECT created_by FROM events WHERE id=$1', [id])).rows[0];
    if (!ev) return bad('Tadbir topilmadi', 404);
    if (!admin && ev.created_by !== uid) return bad('Ruxsat yo‘q', 403);
    const r = await q(`SELECT u.id, u.name, u.username, u.contact, u.major, u.year, 'app' src FROM rsvps r JOIN users u ON u.id=r.user_id WHERE r.event_id=$1
      UNION ALL SELECT g.user_id, g.name, g.username, NULL, NULL, NULL, 'bot' FROM event_guests g WHERE g.event_id=$1 ORDER BY 2`, [id]);
    return json({ attendees: r.rows });
  }

  return bad('Topilmadi', 404);
}

// One-off nudges; each person gets each kind at most once (reminders table).
async function remindJob() {
  const left = KNIGHT_LIMIT - (await q('SELECT count(*)::int n FROM users WHERE knight_no IS NOT NULL')).rows[0].n;
  const noApp = (await q(`SELECT b.user_id FROM bot_starts b WHERE NOT EXISTS (SELECT 1 FROM users u WHERE u.id=b.user_id)
    AND NOT EXISTS (SELECT 1 FROM reminders r WHERE r.user_id=b.user_id AND r.kind='open_app') AND b.user_id NOT LIKE 'tg99000000%'`)).rows;
  const noSub = (await q(`SELECT u.id user_id, u.name FROM users u WHERE u.id LIKE 'tg%' AND u.knight_no IS NULL AND u.major<>''
    AND (coalesce(u.year,'')<>'' OR cardinality(u.interests)>0 OR u.teach<>'' OR u.learn<>'')
    AND NOT EXISTS (SELECT 1 FROM reminders r WHERE r.user_id=u.id AND r.kind='subscribe')`)).rows;
  const knights = (await q(`SELECT u.id user_id, u.name, u.knight_no FROM users u WHERE u.knight_no IS NOT NULL AND u.id LIKE 'tg%'
    AND NOT EXISTS (SELECT 1 FROM reminders r WHERE r.user_id=u.id AND r.kind='knight_thanks') ORDER BY u.knight_no`)).rows;
  const res = { open_app: [0, 0], subscribe: [0, 0], awarded_now: 0, knight_thanks: [0, 0] };
  for (const r of noApp) {
    const t = await tg('sendMessage', { chat_id: r.user_id.slice(2), parse_mode: 'HTML',
      text: `Assalomu alaykum! 👋\n\nSiz UniVoice botiga kirgansiz, lekin ilovani hali ochmadingiz.\n\nIlovada kampusdagi muammolarni yozib ovoz to‘plashingiz, kerakli odamni topishingiz va <b>«Asoschi a’zo» ✦</b> belgisini olishingiz mumkin — <b>${left} ta joy</b> qoldi.\n\nPastdagi tugmani bosing va profilingizni to‘ldiring 👇`,
      reply_markup: openKb() }).catch(() => null);
    const ok = !!(t && t.ok); res.open_app[ok ? 0 : 1]++;
    await q('INSERT INTO reminders (user_id, kind, ok) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING RETURNING 1 x', [r.user_id, 'open_app', ok]);
  }
  for (const r of CHANNEL ? noSub : []) {
    // Re-check first: some may already be subscribed now.
    if ((await tryAwardKnight(r.user_id)) === 'awarded') { res.awarded_now++; continue; }
    const ch = CHANNEL.replace(/^@/, '');
    const kb = [[{ text: '📢 Kanalga obuna bo‘lish', url: `https://t.me/${ch}` }]];
    if (WEBAPP_URL) kb.push([{ text: 'Obuna bo‘ldim — ilovani ochish', web_app: { url: WEBAPP_URL } }]);
    const t = await tg('sendMessage', { chat_id: r.user_id.slice(2), parse_mode: 'HTML',
      text: `${esc(firstName(r.name))}, profilingiz tayyor! ✅\n\n<b>«Asoschi a’zo» ✦</b> belgisiga bitta qadam qoldi: Davraga post yozing — boshqa talaba ovoz bersa, belgi avtomatik beriladi.\n\nJoylar: ${left} ta qoldi.`,
      reply_markup: { inline_keyboard: kb } }).catch(() => null);
    const ok = !!(t && t.ok); res.subscribe[ok ? 0 : 1]++;
    await q('INSERT INTO reminders (user_id, kind, ok) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING RETURNING 1 x', [r.user_id, 'subscribe', ok]);
  }
  for (const r of knights) {
    const ref = `https://t.me/${BOT_USERNAME}?start=ref_${r.user_id.slice(2)}`;
    const t = await tg('sendMessage', { chat_id: r.user_id.slice(2), parse_mode: 'HTML', disable_web_page_preview: true,
      text: `✦ <b>${esc(firstName(r.name))}, siz — UniVoice'ning #${r.knight_no}-asoschi a’zosisiz.</b>\n\nRahmat! Siz platformaga birinchilardan bo‘lib ishondingiz. Kampusni yaxshilash aynan shunday — gapdan emas, birinchi qadamdan boshlanadi.\n\nSizning raqamingiz tarixda qoladi: ${KNIGHT_LIMIT} ta joy tugagach, bu belgi boshqa hech kimga berilmaydi.\n\nAgar yoningizda ham shunday birinchi qadam qo‘yadigan do‘stingiz bo‘lsa — mana sizning shaxsiy havolangiz:\n${ref}\n\n<b>UniVoice jamoasi</b>`,
      reply_markup: openKb() }).catch(() => null);
    const ok = !!(t && t.ok); res.knight_thanks[ok ? 0 : 1]++;
    await q('INSERT INTO reminders (user_id, kind, ok) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING RETURNING 1 x', [r.user_id, 'knight_thanks', ok]);
  }
  await q('INSERT INTO selftest (result) VALUES ($1) RETURNING 1 x', [JSON.stringify({ remind: res })]).catch(() => {});
  return json(res);
}

// ---- Imkoniyatlar: open opportunity channels, sorted into sections (Dec 2026).
// Each post keeps its source and a link back to the original; nothing is passed off as ours.
const OPP_SOURCES = ['joinyouthuz', 'ACCELS', 'top_scholar', 'ielts_cloud'];
const OPP_CATS = {
  volontyor: /volont|volunteer|волонт|ko[‘'`ʻ]?ngilli/i,
  grant: /grant|scholarship|stipend|fellowship|fully[ -]funded|стипенд|грант|imtiyoz|chegirma|bepul o[‘'`ʻ]?qish|tuition/i,
  tanlov: /tanlov|olimpiad|competition|contest|hackathon|xakaton|challenge|award|konkurs|конкурс|олимпиад|chempionat/i,
  amaliyot: /internship|amaliyot|stajirov|стажир|vacanc|vakans|job opportunit|ish o[‘'`ʻ]?rni|trainee/i,
  almashinuv: /exchange|summer school|winter school|yozgi maktab|qishki maktab|forum|conference|konferens|almashinuv|study abroad|xorijda o[‘'`ʻ]?qish|форум|обмен/i,
  tadbir: /tadbir|event|webinar|vebinar|seminar|master[ -]?class|meetup|uchrashuv|мероприят|вебинар/i,
};
const OPP_LABEL = { volontyor: '🤝 Volontyorlik', grant: '🎓 Grant va stipendiya', tanlov: '🏆 Tanlov', amaliyot: '💼 Amaliyot', almashinuv: '🌍 Forum va almashinuv', tadbir: '📅 Tadbir' };
const oppCats = (t) => Object.keys(OPP_CATS).filter((k) => OPP_CATS[k].test(t));
const MONTHS = { jan: 1, yan: 1, янв: 1, feb: 2, fev: 2, фев: 2, mar: 3, мар: 3, apr: 4, апр: 4, may: 5, мая: 5, май: 5, jun: 6, iyun: 6, июн: 6, jul: 7, iyul: 7, июл: 7, aug: 8, avg: 8, авг: 8, sep: 9, сен: 9, oct: 10, okt: 10, окт: 10, nov: 11, ноя: 11, dec: 12, dek: 12, дек: 12 };
function monthOf(w) { w = (w || '').toLowerCase(); for (const k of Object.keys(MONTHS)) if (w.startsWith(k)) return MONTHS[k]; return 0; }
function oppDeadline(text, postedAt) {
  const m = text.match(/(deadline|muddat|oxirgi kun|qabul|ariza|до|срок|until|apply by|due)[^\n]{0,70}/i);
  if (!m) return null;
  const s = m[0]; const base = postedAt ? new Date(postedAt) : new Date();
  let y, mo, d, r;
  if ((r = s.match(/(\d{1,2})[./](\d{1,2})[./](\d{2,4})/))) { d = +r[1]; mo = +r[2]; y = +r[3] < 100 ? 2000 + +r[3] : +r[3]; }
  else if ((r = s.match(/([A-Za-zА-Яа-яʻ‘']{3,})\.?\s+(\d{1,2})(?!\d)(?:st|nd|rd|th)?,?\s*(\d{4})?/)) && monthOf(r[1])) { mo = monthOf(r[1]); d = +r[2]; y = r[3] ? +r[3] : 0; }
  else if ((r = s.match(/(\d{1,2})(?:-|\s)([A-Za-zА-Яа-яʻ‘']{3,})\s*(\d{4})?/)) && monthOf(r[2])) { d = +r[1]; mo = monthOf(r[2]); y = r[3] ? +r[3] : 0; }
  else return null;
  if (!(mo >= 1 && mo <= 12 && d >= 1 && d <= 31)) return null;
  if (!y) { y = base.getUTCFullYear(); if (new Date(Date.UTC(y, mo - 1, d)) < base) y++; }
  if (y < 2020 || y > 2035) return null;
  return `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}
function parseOppChannel(html, ch) {
  const out = []; const parts = html.split(new RegExp(`data-post="${ch}/`, 'i'));
  for (let i = 1; i < parts.length; i++) {
    const c = parts[i], id = parseInt(c, 10); if (!id) continue;
    const tm = c.match(/<div class="tgme_widget_message_text[^"]*"[^>]*>([\s\S]*?)<\/div>/); if (!tm) continue;
    const text = tgDecode(tm[1]).trim(); if (text.length < 60) continue;
    const cats = oppCats(text); if (!cats.length) continue;
    const dt = (c.match(/<time datetime="([^"]+)"/) || [])[1] || null; const posted = dt && !isNaN(Date.parse(dt)) ? dt : null;
    out.push({ id, text: text.slice(0, 4000), posted_at: posted, cats, deadline: oppDeadline(text, posted) });
  }
  return out;
}
async function oppSync() {
  const res = { fetched: 0, sent: 0 };
  for (const ch of OPP_SOURCES) {
    const r = await fetch(`https://t.me/s/${ch}`, { headers: { 'user-agent': 'Mozilla/5.0 (compatible; UniVoiceBot/1.0)' } }).catch(() => null);
    if (!r || !r.ok) { res[ch] = r ? 'http ' + r.status : 'network'; continue; }
    const posts = parseOppChannel(await r.text(), ch); res[ch] = posts.length; res.fetched += posts.length;
    if (!posts.length) continue;
    const first = !(await q('SELECT 1 x FROM opps WHERE source=$1 LIMIT 1', [ch])).rowCount;
    await q(`INSERT INTO opps (source, msg_id, text, posted_at, cats, deadline, notified)
      SELECT $2, x.id, x.text, x.posted_at, coalesce(ARRAY(SELECT json_array_elements_text(x.cats)), '{}'), x.deadline::date, ($3::bool OR coalesce(x.posted_at < now() - interval '24 hours', false))
      FROM json_to_recordset($1::json) AS x(id int, text text, posted_at timestamptz, cats json, deadline text)
      ON CONFLICT (source, msg_id) DO UPDATE SET text=EXCLUDED.text, cats=EXCLUDED.cats, deadline=EXCLUDED.deadline, fetched_at=now() RETURNING 1 x`,
    [JSON.stringify(posts), ch, first]);
  }
  const h = +new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', hour12: false }).format(new Date());
  if (h < 9 || h >= 21) return res;
  const fresh = (await q('SELECT source, msg_id, text, cats, deadline FROM opps WHERE NOT notified ORDER BY posted_at NULLS LAST LIMIT 6')).rows;
  const t0 = Date.now();
  for (const o of fresh) {
    await q('UPDATE opps SET notified=true WHERE source=$1 AND msg_id=$2 RETURNING 1 x', [o.source, o.msg_id]);
    if (o.deadline && new Date(o.deadline) < new Date()) continue;
    const subs = (await q('SELECT user_id FROM opp_subs WHERE cats && $1::text[]', [o.cats])).rows;
    const body = o.text.length > 700 ? o.text.slice(0, 700).replace(/\s+\S*$/, '') + '…' : o.text;
    const text = `${OPP_LABEL[o.cats[0]] || '🌟 Imkoniyat'} · <b>yangi imkoniyat</b>${o.deadline ? `\n⏳ Muddat: <b>${o.deadline.toISOString ? o.deadline.toISOString().slice(0, 10) : o.deadline}</b>` : ''}\n\n${esc(body)}\n\n<i>Manba: @${esc(o.source)}</i>`;
    const kb = { inline_keyboard: [[{ text: '🔗 Batafsil (asl post)', url: `https://t.me/${o.source}/${o.msg_id}` }]] };
    if (WEBAPP_URL) kb.inline_keyboard.push([{ text: '🌟 Barcha imkoniyatlar', web_app: { url: WEBAPP_URL.replace(/[?#].*$/, '') + '?open=imkon' } }]);
    for (const s of subs) {
      if (Date.now() - t0 > 35000) break;
      const t = await tg('sendMessage', { chat_id: s.user_id.slice(2), parse_mode: 'HTML', text, reply_markup: kb, disable_web_page_preview: true }).catch(() => null);
      if (t && t.ok) res.sent++;
      await new Promise((z) => setTimeout(z, 50));
    }
  }
  return res;
}

// ---- Faculty snow war (Dec 5–6 2026). Team = the student's major; the six big majors play,
// everyone else is «Boshqa yo‘nalishlar». 10 throws a day; a friend brought in by link: +3, a brand-new member: +5.
const WAR_TEAMS = ['ELT', 'IT', 'Business Administration', 'Accounting & Finance', 'Business Management', 'Tourism Management'];
const WAR_OTHER = 'Boshqa yo‘nalishlar';
const WAR_DAILY = 10;
const warTeam = (major) => (major ? (WAR_TEAMS.includes(major) ? major : WAR_OTHER) : null);
// Rounds (Dec 2026): each snowfall is a round; rows carry their round (column default = current round).
const WR = "round = coalesce((SELECT value::int FROM settings WHERE key='snowwar_round'), 1)";
async function warRound() { return Number(((await q("SELECT value FROM settings WHERE key='snowwar_round'")).rows[0] || {}).value || 1); }
async function warCup() {
  let c = {}; try { c = JSON.parse(((await q("SELECT value FROM settings WHERE key='war_cup'")).rows[0] || {}).value || '{}'); } catch (e) {}
  const tot = {}; for (const r of c.rounds || []) for (const [t, n] of Object.entries(r.pts || {})) tot[t] = (tot[t] || 0) + n;
  return { rounds: c.rounds || [], table: WAR_TEAMS.map((t) => ({ team: t, cup: tot[t] || 0 })).sort((a, b) => b.cup - a.cup) };
}
let warEndCache = null;
async function warEnd() {
  if (warEndCache && Date.now() - warEndCache.at < 60000) return warEndCache.v;
  const r = (await q("SELECT value FROM settings WHERE key='snowwar_end'")).rows[0];
  warEndCache = { v: r ? new Date(r.value) : null, at: Date.now() }; return warEndCache.v;
}
async function warBanned() { try { return JSON.parse(((await q("SELECT value FROM settings WHERE key='war_banned'")).rows[0] || {}).value || '[]'); } catch (e) { return []; } }
async function warActive() { const e = await warEnd(); return !!e && Date.now() < e.getTime(); }
async function warAward(userId, kind, points, ref) {
  if (!(await warActive())) return null;
  const u = (await q('SELECT major FROM users WHERE id=$1', [userId])).rows[0]; const team = warTeam(u && u.major);
  if (!team) return null;
  const rn = await warRound(); if (ref && rn > 1) ref = `r${rn}:${ref}`;
  const r = await q('INSERT INTO snow_war (user_id, team, kind, points, ref) VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING RETURNING id', [userId, team, kind, points, ref || null]);
  return r.rowCount ? team : null;
}
async function warInviteAward(inviter, me, existed, myName) {
  const iv = (await q('SELECT major FROM users WHERE id=$1', [inviter])).rows[0];
  if (!iv || !warTeam(iv.major) || inviter === me) return null;
  const today = (await q("SELECT count(*)::int n FROM snow_war WHERE user_id=$1 AND kind='invite' AND points > 0 AND created_at > now() - interval '24 hours'", [inviter])).rows[0].n;
  const pts = existed ? 3 : (today >= 2 ? 0 : 5);
  const team = pts ? await warAward(inviter, existed ? 'friend' : 'invite', pts, `${inviter}>${me}`) : null;
  if (team) {
    const note = { chat_id: inviter.slice(2), parse_mode: 'HTML', text: `🎯 ${esc(myName)} havolangiz bilan ${existed ? 'qor jangiga qo‘shildi' : 'UniVoice’ga keldi'}! <b>${esc(WAR_ABBR[team] || team)} +${pts}</b> ❄️` };
    const r1 = await tg('sendMessage', note).catch(() => null);
    if (!(r1 && r1.ok) && moved()) await tg('sendMessage', note, OLD_TOKEN).catch(() => {});
  }
  return team;
}
// Team snowman: grows with the team's average (points per member) this round.
const SNOW_STEPS = [1, 3, 5, 8, 12, 16, 20];
const SNOW_NAMES = ['Qor uyumi', 'Pastki shar', 'Tana', 'Bosh', 'Ko‘mir ko‘zlar va sabzi burun', 'Shapka va sharf', 'Qo‘llar', 'Oltin toj'];
const snowStage = (avg) => SNOW_STEPS.filter((t) => avg >= t).length;
async function duelScores(rows) {
  const out = [];
  for (const d of rows) {
    const s = (await q("SELECT user_id, coalesce(sum(points),0)::int p FROM snow_war WHERE kind='throw' AND user_id IN ($1,$2) AND created_at >= $3 AND created_at < $4 GROUP BY user_id", [d.a, d.b, d.started, d.ends])).rows;
    const m = Object.fromEntries(s.map((r) => [r.user_id, r.p])); out.push({ ...d, ap: m[d.a] || 0, bp: m[d.b] || 0 });
  }
  return out;
}
async function duelSettleJob() {
  const due = await duelScores((await q('SELECT * FROM war_duels WHERE NOT settled AND ends < now() ORDER BY id LIMIT 20')).rows);
  for (const d of due) {
    const tie = d.ap === d.bp, aWin = d.ap > d.bp;
    const ins = async (uid, team, pts) => q("INSERT INTO snow_war (user_id, team, kind, points, ref, round) VALUES ($1,$2,'duel',$3,$4,$5) ON CONFLICT DO NOTHING RETURNING 1 x", [uid, team, pts, `duel:${d.id}:${uid}`, d.round]);
    if (tie) { if (d.ap > 0) { await ins(d.a, d.a_team, 5); await ins(d.b, d.b_team, 5); } }
    else await ins(aWin ? d.a : d.b, aWin ? d.a_team : d.b_team, 10);
    await q('UPDATE war_duels SET settled=true, winner=$2 WHERE id=$1 RETURNING 1 x', [d.id, tie ? 'tie' : aWin ? d.a : d.b]);
    const names = Object.fromEntries((await q('SELECT id, name FROM users WHERE id IN ($1,$2)', [d.a, d.b])).rows.map((r) => [r.id, callName(r.name)]));
    for (const [me, op, mp, opP, mt] of [[d.a, d.b, d.ap, d.bp, d.a_team], [d.b, d.a, d.bp, d.ap, d.b_team]]) {
      const text = tie ? (d.ap ? `⚔️ Duel durang: ${mp} : ${opP} (${esc(names[op] || '')}). Ikkala jamoaga +5 ❄️` : `⚔️ ${esc(names[op] || '')} bilan duel tugadi — ikkalangiz ham qor otmadingiz. Yangi duel boshlang!`)
        : mp > opP ? `🏆 <b>Duelni yutdingiz!</b> ${mp} : ${opP} — ${esc(names[op] || '')} ustidan. <b>${esc(WAR_ABBR[mt] || mt)} +10</b> ❄️\n\nYana kimni chaqirasiz? 😏` : `⚔️ Duel tugadi: ${mp} : ${opP}. Bu safar ${esc(names[op] || '')} kuchliroq chiqdi. Qasos uchun yangi duelga chaqiring! 🔥`;
      const pl = { chat_id: me.slice(2), parse_mode: 'HTML', text };
      const r1 = await tg('sendMessage', pl).catch(() => null);
      if (!(r1 && r1.ok) && moved()) await tg('sendMessage', pl, OLD_TOKEN).catch(() => {});
    }
  }
  return { settled: due.length };
}
// Round-2 rule (Dec 24 2026): the first team whose snowman is complete (7/7) wins and the round ends at once.
// The insert is the lock (one winner per round); cup points and the end time are safe to repeat if a run is cut off.
async function warFinish() { try { return JSON.parse(((await q("SELECT value FROM settings WHERE key='war_finish'")).rows[0] || {}).value || 'null'); } catch (e) { return null; } }
async function warFinishCheck() {
  if (!(await warActive())) return null;
  const rn = await warRound(); let fin = await warFinish();
  if (!fin || fin.round !== rn) {
    const board = (await warBoard()).filter((b) => b.team !== WAR_OTHER && b.members > 0), win = board[0];
    if (!win || snowStage(win.avg) < SNOW_STEPS.length) return null;
    const pts = {}; board.slice(0, 3).forEach((b, i) => { if (b.points > 0) pts[b.team] = 3 - i; });
    await q(`INSERT INTO settings (key, value) VALUES ('war_finish',$1) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value
      WHERE (settings.value::json->>'round')::int <> $2::int RETURNING 1 x`, [JSON.stringify({ round: rn, team: win.team, avg: win.avg, pts, at: new Date().toISOString() }), rn]);
    fin = await warFinish(); if (!fin || fin.round !== rn) return null;
  }
  const rounds = [...(await warCup()).rounds.filter((r) => r.n !== rn), { n: rn, winner: fin.team, pts: fin.pts }];
  await q("INSERT INTO settings (key, value) VALUES ('war_cup',$1) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value RETURNING 1 x", [JSON.stringify({ rounds })]);
  await q("UPDATE settings SET value=$1 WHERE key='snowwar_end' RETURNING 1 x", [fin.at]);
  warEndCache = null;
  return fin;
}
// Snowman milestones (Bosh, Shapka va sharf, Oltin toj) are told to the team once per round.
async function snowStageJob(budgetMs = 20000) {
  await warFinishCheck();
  const on = await warActive(), fin = await warFinish();
  const rn = await warRound(); if (!on && !(fin && fin.round === rn)) return { skip: 'inactive' };
  const started = Date.now(); let st = {};
  try { st = JSON.parse(((await q("SELECT value FROM settings WHERE key='war_stage'")).rows[0] || {}).value || '{}'); } catch (e) {}
  if (st.round !== rn) st = { round: rn, teams: {} };
  const banned = await warBanned(); let sent = 0;
  for (const b of (await warBoard()).filter((x) => (on ? x.team !== WAR_OTHER : x.team === fin.team))) {
    const now = on ? snowStage(b.avg) : 7, was = st.teams[b.team] || 0;
    const ms = [3, 5, 7].filter((m) => m > was && m <= now).pop();
    if (!ms) { if (now > was) st.teams[b.team] = now; continue; }
    const kind = `snowman_${rn}_${b.team}_${ms}`;
    const rows = (await q("SELECT id FROM users WHERE major=$1 AND id LIKE 'tg%' AND NOT (id = ANY($2)) AND NOT EXISTS (SELECT 1 FROM reminders r WHERE r.user_id=users.id AND r.kind=$3) AND EXISTS (SELECT 1 FROM reminders r WHERE r.user_id=users.id AND r.ok)", [b.team, banned, kind])).rows;
    const text = ms === 7 ? `👑 <b>${esc(WAR_ABBR[b.team] || b.team)} qorbobosi oltin tojni kiydi — siz yutdingiz!</b>\n\nJamoangiz qorbobosini hammadan birinchi bo‘lib to‘liq yig‘di va ${rn}-raund g‘olibi bo‘ldi. Tabriklaymiz! 🎉`
      : `☃️ <b>${esc(WAR_ABBR[b.team] || b.team)} qorbobosiga ${ms === 3 ? 'bosh' : 'shapka va sharf'} qo‘shildi!</b>\n\nJamoangizning o‘rtachasi ${b.avg.toFixed(1)}. Keyingi bosqich: o‘rtacha <b>${SNOW_STEPS[ms]}</b> ball. Har bir qoringiz qorboboni o‘stiradi ❄️`;
    let done = true;
    for (const r of rows) {
      if (Date.now() - started > budgetMs) { done = false; break; }
      const pl = { chat_id: r.id.slice(2), parse_mode: 'HTML', text, reply_markup: WEBAPP_URL ? { inline_keyboard: [[{ text: '☃️ Qorboboni ko‘rish', web_app: { url: warAppUrl() } }]] } : undefined };
      let t = await tg('sendMessage', pl).catch(() => null);
      if (!(t && t.ok) && moved()) t = await tg('sendMessage', { ...pl, reply_markup: undefined }, OLD_TOKEN).catch(() => null);
      await q('INSERT INTO reminders (user_id, kind, ok) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING RETURNING 1 x', [r.id, kind, !!(t && t.ok)]); sent++;
      await new Promise((z) => setTimeout(z, 50));
    }
    if (done) st.teams[b.team] = now; else break;
  }
  await q("INSERT INTO settings (key, value) VALUES ('war_stage',$1) ON CONFLICT (key) DO UPDATE SET value=$1 RETURNING 1 x", [JSON.stringify(st)]);
  return { sent };
}
// UniVoice archasi: «kim meni eng yaxshi biladi?» — 7 questions about the owner; friends guess, their name hangs on the tree.
const ARCHA_Q = [
  ['Ertalab uyg‘onib birinchi nima qiladi?', ['Telefonni oladi', 'Choy yoki kofe', 'Yana 5 daqiqa uxlaydi']],
  ['Eng sevimli taomi?', ['Osh', 'Lag‘mon', 'Fast-fud']],
  ['Darsga qanday keladi?', ['Erta keladi', 'Aniq vaqtida', 'Biroz kechikadi']],
  ['Bo‘sh vaqtida nima qiladi?', ['Kino yoki serial', 'Sport', 'Do‘stlar bilan yuradi']],
  ['Imtihonga qanday tayyorlanadi?', ['Bir hafta oldin', 'Oxirgi kechasi', 'Omadga ishonadi']],
  ['Yilning qaysi fasli unga yoqadi?', ['Qish', 'Bahor', 'Yoz']],
  ['2027-yildagi eng katta orzusi?', ['Sayohat', 'O‘z biznesi', 'Grant yoki a’lo baho']],
];
async function warBoard() {
  const pts = Object.fromEntries((await q(`SELECT team, sum(points)::int p FROM snow_war WHERE ${WR} GROUP BY team`)).rows.map((r) => [r.team, r.p]));
  const hits = Object.fromEntries((await q(`SELECT target, count(*)::int n FROM snow_war WHERE target IS NOT NULL AND ${WR} GROUP BY target`)).rows.map((r) => [r.target, r.n]));
  const mem = {}; for (const r of (await q("SELECT major, count(*)::int n FROM users WHERE major IS NOT NULL AND major <> '' AND NOT (id = ANY($1)) GROUP BY major", [await warBanned()])).rows) { const t = warTeam(r.major); mem[t] = (mem[t] || 0) + r.n; }
  return [...WAR_TEAMS, WAR_OTHER].map((t) => ({ team: t, members: mem[t] || 0, points: pts[t] || 0, hits: hits[t] || 0, avg: mem[t] ? Math.round((pts[t] || 0) / mem[t] * 10) / 10 : 0 }))
    .sort((a, b) => b.avg - a.avg || b.points - a.points);
}
function warInviteUrl(tgId, team, place) {
  const link = `https://t.me/${BOT_USERNAME}?start=jang_${tgId}`;
  const text = `❄️ Fakultetlar qor jangi boshlandi! ${team} jamoasiga yordamga kel — qor ot 👉`;
  return `https://t.me/share/url?url=${encodeURIComponent(link)}&text=${encodeURIComponent(text)}`;
}
// ---- Millat Umidi Chess Crown (Dec 2026). Six faculties = six teams; every player gets a random piece
// (per 20 players: 1 farzin, 2 rux, 2 fil, 2 ot, the rest piyoda) and each team has ONE hidden shoh that only
// its holder knows. Players duel by @username or code: the stronger piece wins, the loser leaves today's game,
// equal strength — both leave; a shoh always loses, and losing it is MAT: that team is out for the day and the
// winner's team gets +1. A team that mated nobody but kept its shoh until 22:00 gets +0.5. New players take a
// freed piece of their team. Each day (08:00) is a new game: everyone is back, pieces are dealt again.
// The day the world title is decided is the final: an admin sends /chess_final and the top team wins.
const CC_TEAMS = ['BA', 'BM', 'TM', 'AAF', 'ELT', 'IT'];
const CC_POWER = { farzin: 9, rux: 5, fil: 3, ot: 3, piyoda: 1, shoh: 0 };
const CC_NAME = { farzin: 'Farzin', rux: 'Rux', fil: 'Fil', ot: 'Ot', piyoda: 'Piyoda', shoh: 'Shoh' };
const CC_ICON = { farzin: '♛', rux: '♜', fil: '♝', ot: '♞', piyoda: '♟', shoh: '♚' };
const CC_CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const ccMiss = new Map(); // failed code/username lookups per player: stops guessing codes by script
const ccPiece = (p) => `${CC_ICON[p] || ''} ${CC_NAME[p] || p}`;
function ccNow() {
  const t = new Date(Date.now() + 5 * 3600e3); // Asia/Tashkent, no DST
  return { day: t.toISOString().slice(0, 10), hour: t.getUTCHours() };
}
async function ccSetting(key) { return ((await q('SELECT value FROM settings WHERE key=$1', [key])).rows[0] || {}).value || null; }
async function ccState() {
  const { day, hour } = ccNow();
  const start = (await ccSetting('cc_start_day')) || '2026-12-09';
  const champ = await ccSetting('cc_champion');
  const started = day > start || (day === start && hour >= 8);
  const closed = !!(await ccSetting('cc_closed_' + day));
  const live = !champ && started && hour >= 8 && hour < 22 && !closed;
  const finalDay = await ccSetting('cc_final_day');
  return { day, hour, start, started, live, closed, ended: !!champ, champion: champ ? JSON.parse(champ) : null, finalDay, final: finalDay === day };
}
function ccBase(n) {
  const k = Math.ceil(n / 20), set = ['shoh'];
  for (let i = 0; i < k; i++) set.push('farzin', 'rux', 'rux', 'fil', 'fil', 'ot', 'ot');
  while (set.length < n) set.push('piyoda');
  return set.slice(0, n);
}
function ccDeal(n) {
  const out = ccBase(n);
  for (let i = out.length - 1; i > 0; i--) { const j = randomInt(i + 1); [out[i], out[j]] = [out[j], out[i]]; } // crypto-strength shuffle: nobody can predict the shoh
  return out;
}
// Deals today's game once (the first request or cron tick after 08:00 claims it).
async function ccEnsureDay(st) {
  if (!st.live) return;
  if ((await q('SELECT 1 x FROM cc_teams WHERE day=$1 LIMIT 1', [st.day])).rowCount) return;
  const claim = await q("INSERT INTO settings (key,value) VALUES ($1,'1') ON CONFLICT (key) DO NOTHING RETURNING 1 x", ['cc_dealt_' + st.day]);
  if (!claim.rowCount) return;
  try {
    for (const team of CC_TEAMS) {
      const ids = (await q('SELECT user_id FROM cc_players WHERE team=$1', [team])).rows.map((r) => r.user_id);
      const pieces = ccDeal(ids.length);
      if (ids.length) await q(`UPDATE cc_players p SET piece=v.piece, alive=true, taken=false, day=$1
        FROM (SELECT unnest($2::text[]) uid, unnest($3::text[]) piece) v WHERE p.user_id=v.uid RETURNING 1 x`, [st.day, ids, pieces]);
      await q('INSERT INTO cc_teams (day, team, out) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING RETURNING 1 x', [st.day, team, ids.length === 0]);
    }
  } catch (e) { await q('DELETE FROM settings WHERE key=$1 RETURNING 1 x', ['cc_dealt_' + st.day]).catch(() => {}); throw e; }
}
// 22:00 (or the final): teams that mated nobody and kept their shoh get +0.5.
async function ccCloseDay(day) {
  const claim = await q("INSERT INTO settings (key,value) VALUES ($1,'1') ON CONFLICT (key) DO NOTHING RETURNING 1 x", ['cc_closed_' + day]);
  if (!claim.rowCount) return false;
  await q('UPDATE cc_teams SET points=points+0.5 WHERE day=$1 AND NOT out AND mates=0 RETURNING 1 x', [day]);
  return true;
}
async function ccBoard() {
  const { day } = ccNow();
  const rows = (await q(`SELECT t.team,
      (SELECT count(*) FROM cc_players p WHERE p.team=t.team)::int joined,
      (SELECT count(*) FROM cc_players p WHERE p.team=t.team AND p.day=$1 AND p.alive)::int alive,
      (SELECT count(*) FROM cc_players p WHERE p.team=t.team AND p.day=$1)::int playing,
      coalesce((SELECT sum(points) FROM cc_teams c WHERE c.team=t.team), 0)::float points,
      coalesce((SELECT sum(mates) FROM cc_teams c WHERE c.team=t.team), 0)::int mates,
      coalesce((SELECT out FROM cc_teams c WHERE c.team=t.team AND c.day=$1), false) out,
      coalesce((SELECT sum(wins) FROM cc_players p WHERE p.team=t.team), 0)::int wins
    FROM unnest($2::text[]) t(team)`, [day, CC_TEAMS])).rows;
  return rows.sort((a, b) => b.points - a.points || b.mates - a.mates || b.wins - a.wins);
}
async function ccTeamOf(uid) {
  const u = (await q('SELECT major FROM users WHERE id=$1', [uid])).rows[0];
  return u ? facultyOf(u.major) : null;
}
async function ccPlayers(team) { return (await q('SELECT user_id FROM cc_players WHERE team=$1', [team])).rows.map((r) => r.user_id); }
async function ccTell(ids, text, kb) {
  for (const id of ids) {
    if (!id.startsWith('tg')) continue;
    await tg('sendMessage', { chat_id: id.slice(2), text, parse_mode: 'HTML', reply_markup: kb || openKb() }).catch(() => {});
  }
}
const ccAppUrl = () => (WEBAPP_URL ? WEBAPP_URL.replace(/[?#].*$/, '') + '?open=chess' : '');
const ccAppKb = (label) => (WEBAPP_URL ? { inline_keyboard: [[{ text: label || '♛ Chess Crown', web_app: { url: ccAppUrl() } }]] } : undefined);
async function ccLowCheck(day, team) {
  const r = (await q(`SELECT (SELECT count(*) FROM cc_players WHERE team=$2 AND day=$1)::int n,
      (SELECT count(*) FROM cc_players WHERE team=$2 AND day=$1 AND alive)::int a`, [day, team])).rows[0];
  if (!r.n || r.a >= r.n * 0.75) return;
  const t = await q('UPDATE cc_teams SET low_sent=true WHERE day=$1 AND team=$2 AND NOT low_sent AND NOT out RETURNING 1 x', [day, team]);
  if (!t.rowCount) return;
  const share = `https://t.me/share/url?url=${encodeURIComponent(`https://t.me/${BOT_USERNAME}?start=chess`)}&text=${encodeURIComponent(`${team} jamoasiga yordam kerak! Millat Umidi Chess Crown'ga qo'shil ♛`)}`;
  await ccTell(await ccPlayers(team), `⚠️ <b>${team} jamoasida donalar kamaydi!</b>\n\nBugun ${r.n - r.a} ta dona o‘yindan chiqdi. Do‘stlaringizni chaqiring: yangi kelganlar chiqib ketgan donalarning o‘rnini oladi.`,
    { inline_keyboard: [[{ text: '📣 Do‘stlarni chaqirish', url: share }], ...(WEBAPP_URL ? [[{ text: '♛ Chess Crown', web_app: { url: ccAppUrl() } }]] : [])] });
}
async function ccMate(day, team, by) {
  const o = await q('UPDATE cc_teams SET out=true WHERE day=$1 AND team=$2 AND NOT out RETURNING 1 x', [day, team]);
  if (!o.rowCount) return false;
  await q('UPDATE cc_teams SET mates=mates+1, points=points+1 WHERE day=$1 AND team=$2 RETURNING 1 x', [day, by]);
  const left = (await q('SELECT count(*)::int n FROM cc_teams WHERE day=$1 AND NOT out', [day])).rows[0].n;
  if (left <= 1) await ccCloseDay(day);
  return true;
}
// Final reveal: who the hidden kings were on the last day, the tournament's top hunter, totals.
async function ccFinaleData(day) {
  const shohs = (await q(`SELECT p.team, u.name, p.alive,
      (SELECT to_char(d.created_at + interval '5 hour', 'HH24:MI') FROM cc_duels d WHERE d.day=$1 AND d.mate=p.team ORDER BY d.id LIMIT 1) fell,
      (SELECT CASE WHEN d.result='win' THEN d.a_team ELSE d.b_team END FROM cc_duels d WHERE d.day=$1 AND d.mate=p.team ORDER BY d.id LIMIT 1) by_team
    FROM cc_players p JOIN users u ON u.id=p.user_id WHERE p.piece='shoh' AND p.day=$1 ORDER BY p.alive DESC, p.team`, [day])).rows;
  const hunter = (await q(`WITH w AS (SELECT CASE WHEN result='win' THEN a ELSE b END uid, CASE WHEN result='win' THEN a_team ELSE b_team END team, mate
      FROM cc_duels WHERE result IN ('win','lose'))
    SELECT u.name, w.team, count(*)::int wins, count(w.mate)::int mates FROM w JOIN users u ON u.id=w.uid
    GROUP BY w.uid, u.name, w.team ORDER BY mates DESC, wins DESC LIMIT 1`)).rows[0] || null;
  const t = (await q(`SELECT (SELECT count(*) FROM cc_players)::int players, (SELECT count(*) FROM cc_duels)::int duels,
      (SELECT count(*) FROM cc_duels WHERE mate IS NOT NULL)::int mates, (SELECT count(DISTINCT day) FROM cc_teams)::int days`)).rows[0];
  return { shohs: shohs.map((r) => ({ team: r.team, name: callName(r.name || '') || 'Ismsiz', alive: r.alive, fell: r.fell, by: r.by_team })), hunter: hunter && { name: callName(hunter.name || '') || 'Ismsiz', team: hunter.team, wins: hunter.wins, mates: hunter.mates }, ...t };
}
function ccFinaleText(f) {
  const kings = f.shohs.map((s) => s.alive ? `👑 <b>${s.team}</b> — ${esc(s.name)} · omon qoldi` : `💀 <b>${s.team}</b> — ${esc(s.name)} · ${s.fell || ''} da ${s.by ? s.by + ' yiqitdi' : 'yiqildi'}`).join('\n');
  const h = f.hunter ? `\n\n🗡 <b>Turnir ovchisi:</b> ${esc(f.hunter.name)} (${f.hunter.team}) — ${f.hunter.wins} g‘alaba, ${f.hunter.mates} mat` : '';
  return `🤫 <b>Shohlar ochiladi</b> — finalda kim shoh edi:\n${kings}${h}\n\n📊 ${f.days} kun · ${f.players} o‘yinchi · ${f.duels} duel · ${f.mates} mat`;
}
const ccMine = (p) => p && p.piece ? `\n\n<b>Sizning finalingiz:</b> ${ccPiece(p.piece)}${p.piece === 'shoh' ? (p.alive ? ' — sirni oxirigacha saqladingiz 🤫' : '') : ''}${p.wins ? ` · turnirda ${p.wins} g‘alaba` : ''}` : '';
async function ccFinish() {
  const st = await ccState();
  if (st.ended) return st.champion;
  if ((await q('SELECT 1 x FROM cc_teams WHERE day=$1 LIMIT 1', [st.day])).rowCount) await ccCloseDay(st.day);
  const board = await ccBoard(); const w = board[0];
  const champ = { team: w.team, points: w.points, at: new Date().toISOString() };
  await q("INSERT INTO settings (key,value) VALUES ('cc_champion',$1) ON CONFLICT (key) DO NOTHING RETURNING 1 x", [JSON.stringify(champ)]);
  await q(`UPDATE users SET badges = array_append(coalesce(badges, '{}'), 'chess1')
    WHERE id IN (SELECT user_id FROM cc_players WHERE team=$1) AND NOT (coalesce(badges, '{}') @> ARRAY['chess1']) RETURNING 1 x`, [w.team]);
  const fin = await ccFinaleData(st.day).catch(() => null);
  if (fin) await q("INSERT INTO settings (key,value) VALUES ('cc_finale',$1) ON CONFLICT (key) DO NOTHING RETURNING 1 x", [JSON.stringify(fin)]);
  await ccWinSend(champ, 30000, Date.now());
  return champ;
}
// One message per person per tag (reminders), new bot first, old bot as fallback; stops at the time budget.
async function ccSend(rows, tag, make, budgetMs, started) {
  let sent = 0;
  for (const r of rows) {
    if (budgetMs && Date.now() - started > budgetMs) return { sent, stopped: true };
    const m = make(r); if (!m) continue;
    const payload = { chat_id: r.user_id.slice(2), parse_mode: 'HTML', text: m.text, reply_markup: m.kb, disable_web_page_preview: true };
    let t = await tg('sendMessage', payload).catch(() => null);
    if (!(t && t.ok) && moved()) t = await tg('sendMessage', payload, OLD_TOKEN).catch(() => null);
    if (tag) await q('INSERT INTO reminders (user_id, kind, ok) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING RETURNING 1 x', [r.user_id, tag, !!(t && t.ok)]);
    sent++; await new Promise((z) => setTimeout(z, 40));
  }
  return { sent, stopped: false };
}
function ccMorningText(r) {
  const nm = r.name ? callName(r.name) : '';
  if (r.final) return ccFinalMorning(r, nm);
  if (r.piece) return { text: `♛ <b>${nm ? esc(nm) + ', ' : ''}Millat Umidi Chess Crown boshlandi!</b>\n\nSiz <b>${esc(r.team)}</b> jamoasidasiz. Bugungi donangiz: <b>${ccPiece(r.piece)}</b>${r.piece === 'shoh' ? '\n\n🤫 <b>Siz shohsiz.</b> Buni hech kim bilmaydi — sir saqlang. Duelda yutqazsangiz, jamoangizga mat bo‘ladi.' : ''}\n\nDuel kodingiz: <b>#${esc(r.code)}</b>\nTanishingizni uchratsangiz, uning @username’i yoki kodini kiritib duelga chaqiring: kuchli dona yutadi. Raqib shohini topsangiz — mat, jamoangizga +1 ochko 🔥\n\nDo‘stlaringizni taklif qiling: jamoa qancha katta bo‘lsa, shohingizni topish shuncha qiyin.\n\n⏰ Bugun 22:00 gacha.`, kb: ccAppKb('♛ O‘yinga kirish') };
  return { text: `♛ <b>${nm ? esc(nm) + ', ' : ''}Millat Umidi Chess Crown boshlandi!</b>\n\nFakultetlar shaxmat chempionati: 6 jamoa — BA, BM, TM, AAF, ELT, IT. Har bir talaba — bitta dona, har jamoada bitta yashirin shoh 🤫\n\nQo‘shiling — darhol tasodifiy dona olasiz. Tanishingizni uchratsangiz, uning @username’i yoki kodini kiritib duelga chaqiring: kuchli dona yutadi. Raqib shohini topsangiz — mat, jamoangizga +1 ochko 🔥\n\nDo‘stlaringizni taklif qiling: jamoa qancha katta bo‘lsa, shohingizni topish shuncha qiyin.\n\n⏰ Har kuni 08:00–22:00. G‘olib fakultetga ♛ Chess Crown belgisi.\n♟ Shaxmatga qiziqsangiz: t.me/MU_chess`, kb: ccAppKb('♛ Qo‘shilish') };
}
function ccFinalMorning(r, nm) {
  const hi = `🏆 <b>${nm ? esc(nm) + ', ' : ''}bugun — FINAL!</b>\n\nMillat Umidi Chess Crown’ning oxirgi partiyasi. Bugun 22:00 da chempion fakultet aniqlanadi va uning a’zolariga ♛ <b>Chess Crown</b> belgisi beriladi.`;
  const tail = `\n\nHar bir mat — +1 ochko. Mat qo‘ymay, shohini saqlab qolgan jamoa — +0,5.\n⏰ 08:00–22:00`;
  if (r.piece) return { text: `${hi}\n\n<b>Hozirgi hisob</b>\n${r.top}\n\nSiz <b>${esc(r.team)}</b> jamoasidasiz. Final donangiz: <b>${ccPiece(r.piece)}</b>${r.piece === 'shoh' ? '\n\n🤫 <b>Siz shohsiz.</b> Sir saqlang — bugun jamoangiz taqdiri sizda.' : ''}\n\nDuel kodingiz: <b>#${esc(r.code)}</b>${tail}`, kb: ccAppKb('♛ Finalga kirish') };
  return { text: `${hi}\n\n<b>Hozirgi hisob</b>\n${r.top}\n\nHali kech emas: qo‘shiling — darhol tasodifiy dona olasiz va fakultetingiz uchun o‘ynaysiz. Tanishingizni uchratsangiz, @username’i yoki kodini kiritib duelga chaqiring: kuchli dona yutadi.${tail}\n♟ Shaxmatga qiziqsangiz: t.me/MU_chess`, kb: ccAppKb('♛ Qo‘shilish') };
}
const ccTop = (board) => board.map((b, i) => `${['🥇', '🥈', '🥉'][i] || (i + 1) + '.'} ${b.team} — ${String(b.points).replace('.', ',')}`).join('\n');
async function ccMorningRows(day, tag, to) {
  return (await q(`SELECT a.user_id, u.name, p.team, p.code, CASE WHEN p.day=$2 THEN p.piece END piece
    FROM (SELECT user_id FROM bot_starts UNION SELECT id FROM users WHERE id LIKE 'tg%') a
    LEFT JOIN users u ON u.id=a.user_id LEFT JOIN cc_players p ON p.user_id=a.user_id
    WHERE a.user_id LIKE 'tg%' AND a.user_id NOT LIKE 'tg99000000%' AND ($3::text IS NULL OR a.user_id=$3)
      AND ($3::text IS NOT NULL OR NOT EXISTS (SELECT 1 FROM reminders r WHERE r.user_id=a.user_id AND r.kind=$1))
    ORDER BY (p.user_id IS NOT NULL) DESC, u.last_seen DESC NULLS LAST`, [tag, day, to || null])).rows;
}
// Mats → news to every player (not only the two teams); 22:00 → the day's summary to every player.
async function ccNews(day, budgetMs, started, final) {
  const ds = (await q('SELECT id, a_team, b_team, mate FROM cc_duels WHERE day=$1 AND mate IS NOT NULL AND NOT notified ORDER BY id', [day])).rows;
  for (const d of ds) {
    const left = (await q('SELECT count(*)::int n FROM cc_teams WHERE day=$1 AND NOT out', [day])).rows[0].n;
    const fallen = d.mate.split(','), by = fallen.includes(d.b_team) ? d.a_team : d.b_team;
    const rows = (await q(`SELECT user_id, team FROM cc_players WHERE NOT EXISTS (SELECT 1 FROM reminders r WHERE r.user_id=cc_players.user_id AND r.kind=$1)`, ['ccm' + d.id])).rows;
    const r = await ccSend(rows, 'ccm' + d.id, (p) => ({ text: fallen.includes(p.team)
      ? `♚ <b>MAT! ${p.team} shohi yiqildi.</b>\n\nMatni ${by} qo‘ydi. ${final ? 'Jamoangiz final partiyasidan chiqdi. Ochkolaringiz saqlanadi — 22:00 da chempion e’lon qilinadi.' : 'Jamoangiz bugungi partiyadan chiqdi — ertaga 08:00 da yangi partiya, hamma qaytadi 💪'}`
      : p.team === by ? `♛ <b>MAT! Jamoangiz ${fallen.join(' va ')} shohini yiqitdi: +1 ochko!</b>\n\nBugun ${left} ta shoh qoldi. Sizning shohingizni ham qidirishyapti — ehtiyot bo‘ling 👀`
      : `♚ <b>${fallen.join(' va ')} shohi yiqildi!</b>\n\nMatni <b>${by}</b> qo‘ydi: +1 ochko. Bugun ${left} ta shoh qoldi.\n\nSizning shohingiz hali tirikmi? 👀`, kb: ccAppKb('♛ Tabloni ko‘rish') }), budgetMs, started);
    if (r.stopped) return;
    await q('UPDATE cc_duels SET notified=true WHERE id=$1 RETURNING 1 x', [d.id]);
  }
}
async function ccWinSend(champ, budgetMs, started) {
  const fs = await ccSetting('cc_finale'); const fin = fs ? JSON.parse(fs) : null;
  const top = ccTop(await ccBoard()); const { day } = ccNow();
  const rows = (await q(`SELECT user_id, piece, alive, wins, day FROM cc_players WHERE team=$1 AND NOT EXISTS (SELECT 1 FROM reminders r WHERE r.user_id=cc_players.user_id AND r.kind='ccwin')`, [champ.team])).rows;
  return ccSend(rows, 'ccwin', (p) => ({ text: `🏆 <b>Tabriklaymiz! ${champ.team} — Millat Umidi Chess Crown chempioni!</b>\n\nJahon tojini Sindarov oldi, Millat Umidi tojini — siz. Profilingizga ♛ <b>Chess Crown</b> belgisi qo‘shildi.${ccMine(p.day === day ? p : null)}\n\n<b>Yakuniy hisob</b>\n${top}${fin ? '\n\n' + ccFinaleText(fin) : ''}`, kb: ccAppKb('🏆 Natijalar') }), budgetMs, started);
}
async function ccFinalSummary(champ, budgetMs, started) {
  await ccWinSend(champ, budgetMs, started);
  const top = ccTop(await ccBoard());
  const fs = await ccSetting('cc_finale'); const fin = fs ? JSON.parse(fs) : null;
  const { day } = ccNow();
  const rows = (await q(`SELECT user_id, team, piece, alive, wins, day FROM cc_players WHERE NOT EXISTS (SELECT 1 FROM reminders r WHERE r.user_id=cc_players.user_id AND r.kind='ccfin')`)).rows;
  await ccSend(rows, 'ccfin', (p) => p.team === champ.team ? null : ({ text: `🏆 <b>Final yakunlandi! ${champ.team} — Millat Umidi Chess Crown chempioni!</b>${ccMine(p.day === day ? p : null)}\n\n<b>Yakuniy hisob</b>\n${top}${fin ? '\n\n' + ccFinaleText(fin) : ''}\n\nO‘ynaganingiz uchun rahmat ♟ Jahon tojini Sindarov oldi, Millat Umidi tojini — ${champ.team}.\nShaxmatga qiziqsangiz: t.me/MU_chess`, kb: ccAppKb('🏆 Natijalar') }), budgetMs, started);
}
async function ccSummary(day, budgetMs, started) {
  const tag = 'ccs' + day.replace(/-/g, '');
  const teams = (await q('SELECT team, out, mates, points::float pts FROM cc_teams WHERE day=$1', [day])).rows;
  if (!teams.length) return;
  const board = await ccBoard();
  const today = teams.filter((t) => t.pts > 0).sort((a, b) => b.pts - a.pts).map((t) => `${t.team} +${String(t.pts).replace('.', ',')}`).join(', ') || 'hech kim ochko olmadi';
  const top = board.map((b, i) => `${['🥇', '🥈', '🥉'][i] || (i + 1) + '.'} ${b.team} — ${String(b.points).replace('.', ',')}`).join('\n');
  const rows = (await q(`SELECT user_id FROM cc_players WHERE NOT EXISTS (SELECT 1 FROM reminders r WHERE r.user_id=cc_players.user_id AND r.kind=$1)`, [tag])).rows;
  await ccSend(rows, tag, () => ({ text: `🌙 <b>Bugungi partiya yakunlandi.</b>\n\nBugun ochko olganlar: ${today}.\n\n<b>Umumiy hisob</b>\n${top}\n\nErtaga 08:00 da yangi partiya: hamma qaytadi, donalar qaytadan tasodifiy beriladi. Kecha yiqilgan bo‘lsangiz ham — yana o‘yindasiz ♟`, kb: ccAppKb('♛ Tablo') }), budgetMs, started);
}
// Cron (campaign-queue, every 5 min): deal the morning game, close the evening one.
async function chessTick() {
  const st = await ccState();
  const started = Date.now(), budget = 40000;
  if (st.ended) {
    if (st.final && st.champion) await ccFinalSummary(st.champion, budget, started); // finishes the final message if the last tick ran out of time
    return { cc: 'ended' };
  }
  if (st.live) {
    await ccEnsureDay(st);
    await ccNews(st.day, budget, started, st.final);
    // 08:00: everyone hears it once (the first day: the whole bot; then: each player gets today's piece)
    const first = st.day === st.start;
    const tag = st.final ? 'ccf' + st.day.replace(/-/g, '') : first ? 'cc1' : 'ccp' + st.day.replace(/-/g, '');
    let rows = await ccMorningRows(st.day, tag, null);
    if (!first && !st.final) rows = rows.filter((r) => r.piece);
    if (st.final && rows.length) { const top = ccTop(await ccBoard()); rows.forEach((r) => { r.final = true; r.top = top; }); }
    if (rows.length && Date.now() - started < budget) await ccSend(rows, tag, ccMorningText, budget, started);
    return { cc: 'live' };
  }
  if (st.started && st.hour >= 22 && (await q('SELECT 1 x FROM cc_teams WHERE day=$1 LIMIT 1', [st.day])).rowCount) {
    await ccCloseDay(st.day);
    await ccNews(st.day, budget, started, st.final);
    if (st.final) {
      const champ = await ccFinish();
      await ccFinalSummary(champ, budget, started);
      return { cc: 'final', champion: champ.team };
    }
    await ccSummary(st.day, budget, started);
    return { cc: 'closed' };
  }
  return { cc: 'idle' };
}
async function chessRoute(p, m, body, uid, tu) {
  if (p === '/api/chess' && m === 'GET') {
    const st = await ccState(); await ccEnsureDay(st);
    let me = null;
    if (tu && tu.id) {
      const r = (await q('SELECT team, code, piece, alive, day, wins FROM cc_players WHERE user_id=$1', [uid])).rows[0];
      if (r) me = { team: r.team, code: '#' + r.code, wins: r.wins, piece: r.day === st.day ? r.piece : null, alive: r.day === st.day ? r.alive : null };
      else me = { team: await ccTeamOf(uid), joined: false };
      if (r) me.joined = true;
    }
    const feed = (await q(`SELECT d.result, d.a_team, d.b_team, d.mate, d.created_at FROM cc_duels d WHERE d.day=$1 ORDER BY d.id DESC LIMIT 12`, [st.day])).rows;
    return json({ status: st.ended ? 'ended' : st.live ? 'live' : !st.started ? 'soon' : 'closed', day: st.day, start: st.start, final: st.final, finalDay: st.finalDay, champion: st.champion, finale: st.ended ? JSON.parse((await ccSetting('cc_finale')) || 'null') : null, board: await ccBoard(), me, feed });
  }
  if (p === '/api/chess/join' && m === 'POST') {
    if (!(tu && tu.id)) return bad('O‘ynash uchun ilovani Telegram orqali oching', 401);
    if (!(await userExists(uid))) return bad('Avval profilni to‘ldiring', 401);
    const team = await ccTeamOf(uid);
    if (!team) return bad('Profilda yo‘nalishingizni tanlang: BA, BM, TM, AAF, ELT yoki IT. Jamoangiz shunga qarab belgilanadi.');
    const st = await ccState();
    if (st.ended) return bad('Chempionat yakunlangan');
    let ins = null;
    for (let i = 0; i < 6 && !ins; i++) {
      let c = ''; for (let k = 0; k < 4; k++) c += CC_CODE_CHARS[randomInt(CC_CODE_CHARS.length)];
      ins = (await q('INSERT INTO cc_players (user_id, team, code) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING RETURNING code', [uid, team, c]).catch(() => ({ rows: [] }))).rows[0] || null;
      if (!ins && (await q('SELECT 1 x FROM cc_players WHERE user_id=$1', [uid])).rowCount) return json({ ok: true, already: true });
    }
    if (!ins) return bad('Qayta urinib ko‘ring');
    await ccEnsureDay(st);
    let piece = null;
    if (st.live && (await q('SELECT 1 x FROM cc_teams WHERE day=$1 LIMIT 1', [st.day])).rowCount) {
      // A late joiner gets what a fair deal for the bigger team would have given: a freed piece first,
      // else a piece the team's full set is missing. The first player of an empty team is its shoh.
      const cur = (await q('SELECT piece FROM cc_players WHERE team=$1 AND day=$2 AND NOT taken AND user_id<>$3', [team, st.day, uid])).rows.map((r) => r.piece);
      if (!cur.length) {
        piece = 'shoh';
        await q('UPDATE cc_teams SET out=false WHERE day=$1 AND team=$2 AND mates=0 RETURNING 1 x', [st.day, team]);
      } else {
        const freed = (await q(`UPDATE cc_players SET taken=true WHERE user_id=(SELECT user_id FROM cc_players WHERE team=$1 AND day=$2 AND NOT alive AND NOT taken AND piece<>'shoh' ORDER BY random() LIMIT 1) AND NOT taken RETURNING piece`, [team, st.day])).rows[0];
        if (freed) piece = freed.piece;
        else {
          const want = ccBase(cur.length + 1), have = {};
          for (const p of cur) have[p] = (have[p] || 0) + 1;
          const missing = [];
          for (const p of want) { if (p !== 'shoh' && (have[p] || 0) > 0) have[p]--; else if (p !== 'shoh') missing.push(p); }
          piece = missing.length ? missing[randomInt(missing.length)] : 'piyoda';
        }
      }
      await q('UPDATE cc_players SET piece=$2, alive=true, day=$3 WHERE user_id=$1 RETURNING 1 x', [uid, piece, st.day]);
    }
    return json({ ok: true, team, code: '#' + ins.code, piece }, 201);
  }
  if (p === '/api/chess/duel' && m === 'POST') {
    if (!(tu && tu.id)) return bad('O‘ynash uchun ilovani Telegram orqali oching', 401);
    const st = await ccState();
    if (!st.live) return bad(st.ended ? 'Chempionat yakunlangan' : !st.started ? `O‘yin ${st.start === ccNow().day ? 'bugun' : st.start} soat 08:00 da boshlanadi` : 'Bugungi partiya yakunlangan. Ertaga 08:00 da yangisi boshlanadi.');
    await ccEnsureDay(st);
    const me = (await q('SELECT * FROM cc_players WHERE user_id=$1', [uid])).rows[0];
    if (!me) return bad('Avval chempionatga qo‘shiling');
    if (me.day !== st.day || !me.piece) return bad('Donangiz hali berilmagan');
    if (!me.alive) return bad('Siz bugun o‘yindan chiqqansiz. Ertaga 08:00 da yana o‘ynaysiz.');
    const mt = (await q('SELECT out FROM cc_teams WHERE day=$1 AND team=$2', [st.day, me.team])).rows[0];
    if (!mt || mt.out) return bad(`${me.team} shohi bugun yiqilgan. Ertangi partiyani kuting.`);
    if ((await q("SELECT 1 x FROM cc_duels WHERE a=$1 AND created_at > now() - interval '1 minute' LIMIT 1", [uid])).rowCount) return bad('Duellar orasida 1 daqiqa tanaffus bor. Biroz kuting.', 429);
    const miss = ccMiss.get(uid) || [];
    const recent = miss.filter((t) => Date.now() - t < 10 * 60000);
    if (recent.length >= 8) return bad('Juda ko‘p noto‘g‘ri urinish. 10 daqiqadan keyin qayta urinib ko‘ring.', 429);
    const raw = str(body.target, 60).replace(/\s+/g, '');
    if (!raw) return bad('Raqibning @username yoki kodini yozing');
    const code = raw.replace(/^#/, '').toUpperCase();
    let op = /^[A-Z0-9]{4}$/.test(code) ? (await q('SELECT * FROM cc_players WHERE code=$1', [code])).rows[0] : null;
    if (!op) op = (await q('SELECT p.* FROM cc_players p JOIN users u ON u.id=p.user_id WHERE u.username=$1', [raw.replace(/^@/, '').toLowerCase()])).rows[0];
    if (!op) { recent.push(Date.now()); ccMiss.set(uid, recent); return bad('Bunday o‘yinchi topilmadi. U hali chempionatga qo‘shilmagan bo‘lishi mumkin.'); }
    if (op.user_id === uid) return bad('O‘zingiz bilan duel qilib bo‘lmaydi');
    if (op.team === me.team) return bad('O‘z jamoangiz bilan duel qilib bo‘lmaydi');
    const ot = (await q('SELECT out FROM cc_teams WHERE day=$1 AND team=$2', [st.day, op.team])).rows[0];
    if (!ot || ot.out) return bad(`${op.team} shohi bugun yiqilgan, ular bugun o‘ynamaydi.`);
    if (op.day !== st.day || !op.piece) return bad('Bu o‘yinchining donasi hali berilmagan');
    if (!op.alive) return bad('Bu o‘yinchi bugun o‘yindan chiqqan');
    const a = CC_POWER[me.piece], b = CC_POWER[op.piece];
    const losers = a > b ? [op] : a < b ? [me] : [me, op];
    const dead = [];
    for (const l of losers) { if ((await q('UPDATE cc_players SET alive=false WHERE user_id=$1 AND alive AND day=$2 RETURNING 1 x', [l.user_id, st.day])).rowCount) dead.push(l); }
    if (!dead.length) return bad('Qayta urinib ko‘ring');
    const result = a > b ? 'win' : a < b ? 'lose' : 'draw';
    if (result === 'win') await q('UPDATE cc_players SET wins=wins+1 WHERE user_id=$1 RETURNING 1 x', [uid]);
    if (result === 'lose') await q('UPDATE cc_players SET wins=wins+1 WHERE user_id=$1 RETURNING 1 x', [op.user_id]);
    let mate = null;
    for (const l of dead) if (l.piece === 'shoh') { const by = l === me ? op.team : me.team; if (await ccMate(st.day, l.team, by)) mate = mate ? mate + ',' + l.team : l.team; }
    await q('INSERT INTO cc_duels (day, a, b, a_team, b_team, a_piece, b_piece, result, mate) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING 1 x',
      [st.day, uid, op.user_id, me.team, op.team, me.piece, op.piece, result, mate]);
    const theirs = result === 'win' ? 'yutqazdingiz va bugungi partiyadan chiqdingiz' : result === 'lose' ? 'yutdingiz! Raqib o‘yindan chiqdi' : 'kuchlar teng chiqdi: ikkalangiz ham chiqdingiz';
    await ccTell([op.user_id], `⚔️ <b>Sizni duelga chaqirishdi</b> (${me.team} jamoasidan).\n\nRaqib: ${ccPiece(me.piece)}, siz: ${ccPiece(op.piece)} — ${theirs}.`, ccAppKb());
    for (const t of new Set(dead.map((d) => d.team))) if (!(mate || '').split(',').includes(t)) await ccLowCheck(st.day, t);
    return json({ ok: true, result, mine: me.piece, theirs: op.piece, their_team: op.team, mate });
  }
  return null;
}

const warAppUrl = () => (WEBAPP_URL ? WEBAPP_URL.replace(/[?#].*$/, '') + '?open=qorjang' : '');

// ---- First snow (Dec 2026): greeting with a «throw a snowball at a friend» share button.
// Sent from the OLD bot (everyone who ever used it is reachable there); the snowball link opens the new bot,
// so each throw also brings the friend over. Each person once (reminders kind 'snow1'); ?to=tg<id> = one preview.
const SURNAME = /(ov|ev|ova|eva|yev|yeva|ovich|ovna|evna)$/i;
function callName(n) {
  const w = String(n || '').trim().split(/\s+/).filter(Boolean);
  if (!w.length) return 'Do‘st';
  const clean = (x) => x.replace(/[^\p{L}’'ʻ‘-]/gu, '');
  if (w.length > 1 && SURNAME.test(clean(w[0])) && !SURNAME.test(clean(w[1]))) return clean(w[1]) || w[1];
  return clean(w[0]) || w[0];
}
function snowShare(tgId, name) {
  const link = `https://t.me/${BOT_USERNAME}?start=qor_${tgId}`;
  const text = `❄️ ${name} senga qor otdi! Qaytarib ot 👇`;
  return `https://t.me/share/url?url=${encodeURIComponent(link)}&text=${encodeURIComponent(text)}`;
}
function careShare(tgId, name) {
  const link = `https://t.me/${BOT_USERNAME}?start=gm_${tgId}`;
  const text = `❄️ Birinchi qor! Qalinroq kiyin, bosh kiyimingni unutma 🧣${name ? '\n— ' + name : ''}`;
  return `https://t.me/share/url?url=${encodeURIComponent(link)}&text=${encodeURIComponent(text)}`;
}
async function snowJob(to, budgetMs = 0) {
  const tag = 'snow1';
  const rows = to ? (await q("SELECT $1::text user_id, (SELECT name FROM users WHERE id=$1) name", [to])).rows
    : (await q(`SELECT a.user_id, u.name FROM (SELECT user_id FROM bot_starts UNION SELECT id FROM users WHERE id LIKE 'tg%') a
        LEFT JOIN users u ON u.id=a.user_id
        WHERE a.user_id LIKE 'tg%' AND a.user_id NOT LIKE 'tg99000000%'
          AND NOT EXISTS (SELECT 1 FROM reminders r WHERE r.user_id=a.user_id AND r.kind=$1)
        ORDER BY u.last_seen DESC NULLS LAST`, [tag])).rows;
  const res = { kind: 'snow', preview: !!to, targets: rows.length, sent: 0, failed: 0, stopped: null }, started = Date.now();
  for (const r of rows) {
    if (budgetMs && Date.now() - started > budgetMs) { res.stopped = 'time'; break; }
    const id = r.user_id.slice(2), nm = r.name ? callName(r.name) : '';
    const text = `❄️ <b>Birinchi qor muborak${nm ? ', ' + esc(nm) : ''}!</b>\n\nUydagilar hozir yozib ulgurgan bo‘lsa kerak: <i>«Qalinroq kiyin, bosh kiyimingni unutma!»</i> 🧣\n\nBu gapni hamma kutadi. Kimdir uydagilaridan, kimdir esa yuragidagi bitta insondan… u esa uyalib aytolmay yuribdi 🙈\n\nShuning uchun bugun biz aytamiz: <b>qalinroq kiyining, bosh kiyimni esdan chiqarmang.</b> Sizni o‘ylaydiganlar bor — hech bo‘lmasa UniVoice jamoasi 😊\n\nSiz ham kimgadir shu gapni aytib qo‘ying — bitta tugma 👇`;
    const kb = { inline_keyboard: [[{ text: '🧣 Yaqinimga «qalin kiyin» deyish', url: careShare(id, nm || '') }], [{ text: '❄️ Do‘stimga qor otish', url: snowShare(id, nm || 'Do‘sting') }], [{ text: '☃️ UniVoice’ni ochish', url: `https://t.me/${BOT_USERNAME}?start=qor` }]] };
    const payload = { chat_id: id, parse_mode: 'HTML', text, reply_markup: kb, disable_web_page_preview: true };
    // New bot first (people who moved or joined after the move); the old bot reaches everyone else.
    let t = await tg('sendMessage', payload).catch(() => null);
    if (!(t && t.ok) && moved()) t = await tg('sendMessage', payload, OLD_TOKEN).catch(() => null);
    const ok = !!(t && t.ok); res[ok ? 'sent' : 'failed']++;
    if (!to) await q('INSERT INTO reminders (user_id, kind, ok) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING RETURNING 1 x', [r.user_id, tag, ok]);
    await new Promise((z) => setTimeout(z, 50));
  }
  await q('INSERT INTO selftest (result) VALUES ($1) RETURNING 1 x', [JSON.stringify({ campaign: res })]).catch(() => {});
  return json(res);
}


async function warJob(to, budgetMs = 0) {
  const tag = 'war1';
  const board = await warBoard();
  const rows = to ? (await q("SELECT $1::text user_id, (SELECT name FROM users WHERE id=$1) name, (SELECT major FROM users WHERE id=$1) major", [to])).rows
    : (await q(`SELECT a.user_id, u.name, u.major FROM (SELECT user_id FROM bot_starts UNION SELECT id FROM users WHERE id LIKE 'tg%') a
        LEFT JOIN users u ON u.id=a.user_id
        WHERE a.user_id LIKE 'tg%' AND a.user_id NOT LIKE 'tg99000000%'
          AND NOT EXISTS (SELECT 1 FROM reminders r WHERE r.user_id=a.user_id AND r.kind=$1)
          AND NOT EXISTS (SELECT 1 FROM reminders r WHERE r.user_id=a.user_id AND r.kind='snow1' AND NOT r.ok)
        ORDER BY u.last_seen DESC NULLS LAST`, [tag])).rows;
  const res = { kind: 'war', preview: !!to, targets: rows.length, sent: 0, failed: 0, stopped: null }, started = Date.now();
  for (const r of rows) {
    if (budgetMs && Date.now() - started > budgetMs) { res.stopped = 'time'; break; }
    const id = r.user_id.slice(2), nm = r.name ? callName(r.name) : '', team = warTeam(r.major);
    const place = team ? board.findIndex((b) => b.team === team) + 1 : 0;
    const text = `❄️ <b>Bugun yana qor! Fakultetlar qor jangi boshlandi${nm ? ', ' + esc(nm) : ''}!</b>\n\n${team ? `Sizning jamoangiz: <b>${esc(team)}</b>. Hamma 0 balldan boshlayapti!` : 'Jamoangiz yo‘nalishingizga qarab belgilanadi — ilovada profilingizni to‘ldiring.'}\n\nHar kuni 10 ta qor otasiz. Do‘stingizni chaqirsangiz <b>+3</b>, yangi a’zo olib kelsangiz <b>+5</b> ball. G‘olib — har a’zoga eng ko‘p ball to‘plagan fakultet, shuning uchun kichik fakultetlar ham yuta oladi 💪\n\n⛄ Jang <b>ko‘chada qor erigunicha</b> davom etadi. Qor erigan kuni g‘olib e’lon qilinadi: g‘olib jamoa a’zolari profilida ❄️ «Qor chempioni» belgisi paydo bo‘ladi, kanal va botda butun universitetga tabriklanadi 🏆`;
    const kb = { inline_keyboard: [[{ text: '❄️ Qor jangiga kirish', url: `https://t.me/${BOT_USERNAME}?start=jang_0` }]] };
    if (team) kb.inline_keyboard.push([{ text: '📣 Do‘stlarni musobaqaga chaqirish', url: warInviteUrl(id, team, place) }]);
    const payload = { chat_id: id, parse_mode: 'HTML', text, reply_markup: kb, disable_web_page_preview: true };
    let t = await tg('sendMessage', payload).catch(() => null);
    if (!(t && t.ok) && moved()) t = await tg('sendMessage', payload, OLD_TOKEN).catch(() => null);
    const ok = !!(t && t.ok); res[ok ? 'sent' : 'failed']++;
    if (!to) await q('INSERT INTO reminders (user_id, kind, ok) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING RETURNING 1 x', [r.user_id, tag, ok]);
    await new Promise((z) => setTimeout(z, 50));
  }
  await q('INSERT INTO selftest (result) VALUES ($1) RETURNING 1 x', [JSON.stringify({ campaign: res })]).catch(() => {});
  return json(res);
}

async function warNoticeJob() {
  if (!(await warActive())) return { skip: 'inactive' };
  if (((await q("SELECT value FROM settings WHERE key='war_notice_on'")).rows[0] || {}).value !== '1') return { skip: 'off' };
  const hm = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date());
  // two fixed slots a day: 12:00 and 20:00 (Tashkent)
  const slot = hm >= '12:00' && hm < '12:20' ? '12' : hm >= '20:00' && hm < '20:20' ? '20' : null;
  if (!slot) return { skip: 'not slot' };
  const day = new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(new Date()) + '@' + slot;
  const st = JSON.parse(((await q("SELECT value FROM settings WHERE key='war_notice'")).rows[0] || {}).value || '{}');
  const out = {}; const started = Date.now();
  for (const team of [...WAR_TEAMS, WAR_OTHER]) {
    const s0 = st[team] && st[team].day === day ? st[team] : { day, count: 0, last: (st[team] && st[team].last) || 0 };
    if (s0.count >= 1) continue;
    if (Date.now() - started > 25000) break;   // the rest go out on the next 5-minute run of this slot
    const rows = (await q("SELECT id, team FROM snow_war WHERE kind='throw' AND target=$1 AND id > $2 ORDER BY id", [team, s0.last])).rows;
    if (rows.length < 5) continue;
    const by = {}; for (const r of rows) by[r.team] = (by[r.team] || 0) + 1;
    const [enemy, n] = Object.entries(by).sort((a, b) => b[1] - a[1])[0];
    s0.last = rows[rows.length - 1].id; s0.count++; st[team] = s0;
    await q("INSERT INTO settings (key, value) VALUES ('war_notice', $1) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value RETURNING 1 x", [JSON.stringify(st)]);
    const majors = team === WAR_OTHER ? null : [team];
    const mem = (await q(`SELECT u.id FROM users u WHERE u.id LIKE 'tg%' AND u.major IS NOT NULL AND u.major <> '' AND ${majors ? 'u.major = ANY($1)' : 'NOT (u.major = ANY($1))'}
      AND NOT EXISTS (SELECT 1 FROM reminders r WHERE r.user_id=u.id AND r.kind='war1' AND NOT r.ok)`, [majors || WAR_TEAMS])).rows;
    const kb = { inline_keyboard: [[{ text: '❄️ Qaytarib otish (×2)', url: `https://t.me/${BOT_USERNAME}?start=jang_0` }]] };
    let sent = 0;
    for (const m of mem) {
      if (Date.now() - started > 40000) break;
      const payload = { chat_id: m.id.slice(2), parse_mode: 'HTML', reply_markup: kb,
        text: `💥 <b>${esc(enemy)}</b> jamoangizga (${esc(team)}) <b>${n} ta qor</b> otdi${rows.length > n ? `, boshqalar bilan jami ${rows.length} ta` : ''}!\n\nJim turmang — <b>qasos qori ikki baravar</b>: 3 soat ichida ${esc(enemy)}’ga otilgan har bir qor jamoangizga <b>+2</b> ball beradi ❄️` };
      let t = await tg('sendMessage', payload).catch(() => null);
      if (!(t && t.ok) && moved()) t = await tg('sendMessage', payload, OLD_TOKEN).catch(() => null);
      if (t && t.ok) sent++;
      await new Promise((z) => setTimeout(z, 50));
    }
    out[team] = { enemy, hits: rows.length, sent };
  }
  return out;
}

// Round-1 final call: «snow is melting — the war ends Monday 20:00; another snowfall starts round 2».
async function warFinalJob(to, budgetMs = 0) {
  const tag = 'warfinal1';
  const board = await warBoard();
  const rows = to ? (await q("SELECT $1::text user_id, (SELECT name FROM users WHERE id=$1) name, (SELECT major FROM users WHERE id=$1) major", [to])).rows
    : (await q(`SELECT a.user_id, u.name, u.major FROM (SELECT user_id FROM bot_starts UNION SELECT id FROM users WHERE id LIKE 'tg%') a
        LEFT JOIN users u ON u.id=a.user_id
        WHERE a.user_id LIKE 'tg%' AND a.user_id NOT LIKE 'tg99000000%'
          AND NOT EXISTS (SELECT 1 FROM reminders r WHERE r.user_id=a.user_id AND r.kind=$1)
          AND NOT EXISTS (SELECT 1 FROM reminders r WHERE r.user_id=a.user_id AND r.kind IN ('snow1','war1') AND NOT r.ok)
        ORDER BY u.last_seen DESC NULLS LAST`, [tag])).rows;
  const res = { kind: 'warfinal', preview: !!to, targets: rows.length, sent: 0, failed: 0, stopped: null }, started = Date.now();
  const top = board.slice(0, 3).map((b, i) => `${['🥇', '🥈', '🥉'][i]} ${esc(b.team)} — ${b.avg.toFixed(1)}`).join('\n');
  const played = Object.fromEntries((await q('SELECT team, count(DISTINCT user_id)::int n FROM snow_war WHERE points > 0 GROUP BY team')).rows.map((r) => [r.team, r.n]));
  for (const r of rows) {
    if (budgetMs && Date.now() - started > budgetMs) { res.stopped = 'time'; break; }
    const id = r.user_id.slice(2), nm = r.name ? callName(r.name) : '', team = warTeam(r.major);
    const place = team ? board.findIndex((b) => b.team === team) + 1 : 0;
    const tb = team ? board.find((b) => b.team === team) : null; const idle = tb ? Math.max(0, tb.members - (played[team] || 0)) : 0;
    const text = `⛄ <b>Qor erishni boshladi${nm ? ', ' + esc(nm) : ''}!</b>\n\nVa’da — va’da: jang qor erigunicha edi. Shuning uchun <b>1-raund ertaga, dushanba soat 20:00 da yakunlanadi</b> ⏳\n\n<b>Hozirgi jadval</b>\n<i>(jamoa ballari ÷ jamoadagi a’zolar soni)</i>\n${top}${team && place > 3 ? `\n…\n${place}. ${esc(team)} — sizning jamoangiz` : ''}${idle >= 3 ? `\n\n📣 Jamoangizda <b>${idle} kishi</b> hali bitta ham qor otmadi. Ular ham o‘ynasa, jamoangiz yuqoriga chiqadi — chaqiring!` : ''}\n\nSo‘nggi kun: 10 ta qoringizni oting, do‘stlaringizni chaqiring — natijani hali o‘zgartirsa bo‘ladi! 💪\n\n❄️ <b>Qor yana yog‘sa — 2-raund boshlanadi.</b> Har raund g‘olibi «Qish kubogi» jadvaliga ochko oladi, qish oxirida kubok egasi aniqlanadi 🏆`;
    const kb = { inline_keyboard: [[{ text: '❄️ So‘nggi qorlarni otish', url: `https://t.me/${BOT_USERNAME}?start=jang_0` }]] };
    if (team) kb.inline_keyboard.push([{ text: '📣 Do‘stlarni yordamga chaqirish', url: warInviteUrl(id, team, place) }]);
    const payload = { chat_id: id, parse_mode: 'HTML', text, reply_markup: kb, disable_web_page_preview: true };
    let t = await tg('sendMessage', payload).catch(() => null);
    if (!(t && t.ok) && moved()) t = await tg('sendMessage', payload, OLD_TOKEN).catch(() => null);
    const ok = !!(t && t.ok); res[ok ? 'sent' : 'failed']++;
    if (!to) await q('INSERT INTO reminders (user_id, kind, ok) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING RETURNING 1 x', [r.user_id, tag, ok]);
    await new Promise((z) => setTimeout(z, 50));
  }
  await q('INSERT INTO selftest (result) VALUES ($1) RETURNING 1 x', [JSON.stringify({ campaign: res })]).catch(() => {});
  return json(res);
}
// Last-day push (Dec 7 2026): live board + a line per team on what it takes to move up. Tag warlast1.
const WAR_ABBR = { 'ELT': 'ELT', 'IT': 'IT', 'Business Administration': 'BA', 'Accounting & Finance': 'AF', 'Business Management': 'BM', 'Tourism Management': 'TM' };
async function warLastJob(to, budgetMs = 0) {
  const tag = 'warlast1';
  const board = (await warBoard()).filter((b) => b.team !== WAR_OTHER && b.members > 0);
  const end = await warEnd(); const msLeft = end ? end.getTime() - Date.now() : 0;
  const hh = Math.max(0, Math.floor(msLeft / 3600000)), mm = Math.max(0, Math.floor(msLeft % 3600000 / 60000));
  const left = hh ? `${hh} soat ${mm} daqiqa` : `${mm} daqiqa`;
  const today = (await q("SELECT count(*)::int n, count(DISTINCT user_id)::int u FROM snow_war WHERE kind='throw' AND created_at >= date_trunc('day', now() AT TIME ZONE 'Asia/Tashkent') AT TIME ZONE 'Asia/Tashkent'")).rows[0];
  const hot = (await q("SELECT team, count(*)::int n FROM snow_war WHERE kind='throw' AND created_at >= date_trunc('day', now() AT TIME ZONE 'Asia/Tashkent') AT TIME ZONE 'Asia/Tashkent' GROUP BY team ORDER BY n DESC LIMIT 1")).rows[0];
  const ab = (t) => WAR_ABBR[t] || t;
  const rows = to ? (await q("SELECT $1::text user_id, (SELECT name FROM users WHERE id=$1) name, (SELECT major FROM users WHERE id=$1) major", [to])).rows
    : (await q(`SELECT a.user_id, u.name, u.major FROM (SELECT user_id FROM bot_starts UNION SELECT id FROM users WHERE id LIKE 'tg%') a
        LEFT JOIN users u ON u.id=a.user_id
        WHERE a.user_id LIKE 'tg%' AND a.user_id NOT LIKE 'tg99000000%'
          AND NOT EXISTS (SELECT 1 FROM reminders r WHERE r.user_id=a.user_id AND r.kind=$1)
          AND NOT EXISTS (SELECT 1 FROM reminders r WHERE r.user_id=a.user_id AND r.kind IN ('snow1','war1','warfinal1') AND NOT r.ok)
        ORDER BY u.last_seen DESC NULLS LAST`, [tag])).rows;
  const res = { kind: 'warlast', preview: !!to, targets: rows.length, sent: 0, failed: 0, stopped: null, board: board.map((b) => `${ab(b.team)} ${b.avg}`) }, started = Date.now();
  const top = board.map((b, i) => `${['🥇', '🥈', '🥉'][i] || (i + 1) + '.'} ${ab(b.team)} — ${b.avg.toFixed(1)}`).join('\n');
  const lead = board[0], second = board[1];
  const teamLine = (team) => {
    const i = board.findIndex((b) => b.team === team); if (i < 0) return '';
    const b = board[i];
    if (i === 0) { const gap = Math.max(1, Math.ceil(lead.points / lead.members * second.members - second.points)); return `💪 <b>${ab(team)}, siz peshqadamsiz!</b> Lekin ${ab(second.team)} ortingizdan quvyapti: birinchilik uchun ularga ~${gap} ball kerak. Bugungi 10 ta qoringizni otib, o‘rningizni mustahkamlang!`; }
    const need = Math.max(1, Math.ceil(lead.avg * b.members - b.points)); const per = Math.max(1, Math.ceil(need / b.members));
    if (i === 1) return `🔥 <b>${ab(team)}, birinchi o‘ringacha ~${need} ball qoldi.</b> Jamoangizda ${b.members} kishi bor: har biringiz ~${per} ball qo‘shsangiz, «Qor chempioni» belgisi sizniki!`;
    const up = board[i - 1]; const needUp = Math.max(1, Math.ceil(up.avg * b.members - b.points));
    return `📈 <b>${ab(team)} hozir ${i + 1}-o‘rinda.</b> ${ab(up.team)}ni quvib o‘tish uchun ~${needUp} ball kerak. Har bir qor o‘rtachangizni ko‘taradi!`;
  };
  for (const r of rows) {
    if (budgetMs && Date.now() - started > budgetMs) { res.stopped = 'time'; break; }
    const id = r.user_id.slice(2), nm = r.name ? callName(r.name) : '', team = warTeam(r.major);
    const tl = team && team !== WAR_OTHER ? teamLine(team) : '';
    const text = `⏳ <b>${nm ? esc(nm) + ', 1' : '1'}-raundning so‘nggi soatlari!</b>\n\nBugun soat <b>20:00</b> da 1-raund yopiladi. Qoldi: <b>${left}</b>.\n\n<b>Hozirgi jadval</b>\n<i>(jamoa ballari ÷ jamoadagi a’zolar soni)</i>\n${top}${today.n ? `\n\n📊 Bugun ${today.u} kishi ${today.n} ta qor otdi${hot ? `, eng faoli — ${ab(hot.team)}` : ''}.` : ''}${tl ? '\n\n' + tl : ''}\n\nBugungi 10 ta qoringizni hali otmadingizmi? Hozir vaqti. Sizga qor otganlarga qasos qori ikki baravar (+2) 🔥\n\n🏆 G‘olib jamoa a’zolari profilida ❄️ <b>«Qor chempioni»</b> belgisini oladi.`;
    const kb = { inline_keyboard: [[{ text: '❄️ Qor otish', url: `https://t.me/${BOT_USERNAME}?start=jang_0` }]] };
    if (team && team !== WAR_OTHER) kb.inline_keyboard.push([{ text: '📣 Do‘stlarni yordamga chaqirish', url: warInviteUrl(id, team, 0) }]);
    const payload = { chat_id: id, parse_mode: 'HTML', text, reply_markup: kb, disable_web_page_preview: true };
    let t = await tg('sendMessage', payload).catch(() => null);
    if (!(t && t.ok) && moved()) t = await tg('sendMessage', payload, OLD_TOKEN).catch(() => null);
    const ok = !!(t && t.ok); res[ok ? 'sent' : 'failed']++;
    if (!to) await q('INSERT INTO reminders (user_id, kind, ok) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING RETURNING 1 x', [r.user_id, tag, ok]);
    await new Promise((z) => setTimeout(z, 50));
  }
  await q('INSERT INTO selftest (result) VALUES ($1) RETURNING 1 x', [JSON.stringify({ campaign: res })]).catch(() => {});
  return json(res);
}
// Round 1 results (Dec 7 2026). Tag warwin1. Champions = winning team's players with points (badge 'qor1', set in DB).
const WAR1_IMG = 'https://univoice.uz/qorjang-1raund.jpg';
async function warWinJob(to, budgetMs = 0) {
  const tag = 'warwin1';
  const board = (await warBoard()).filter((b) => b.team !== WAR_OTHER && b.members > 0);
  const win = board[0]; const ab = (t) => WAR_ABBR[t] || t;
  const tot = (await q("SELECT count(*)::int n, count(DISTINCT user_id) FILTER (WHERE points>0)::int u FROM snow_war WHERE kind='throw'")).rows[0];
  const played = Object.fromEntries((await q('SELECT team, count(DISTINCT user_id)::int n FROM snow_war WHERE points > 0 GROUP BY team')).rows.map((r) => [r.team, r.n]));
  const mostPts = [...board].sort((a, b) => b.points - a.points)[0], mostPl = [...board].sort((a, b) => (played[b.team] || 0) - (played[a.team] || 0))[0];
  const rows = to ? (await q("SELECT id user_id, name, major, badges FROM users WHERE id=$1", [to])).rows
    : (await q(`SELECT a.user_id, u.name, u.major, u.badges FROM (SELECT user_id FROM bot_starts UNION SELECT id FROM users WHERE id LIKE 'tg%') a
        LEFT JOIN users u ON u.id=a.user_id
        WHERE a.user_id LIKE 'tg%' AND a.user_id NOT LIKE 'tg99000000%'
          AND NOT EXISTS (SELECT 1 FROM reminders r WHERE r.user_id=a.user_id AND r.kind=$1)
          AND NOT EXISTS (SELECT 1 FROM reminders r WHERE r.user_id=a.user_id AND r.kind IN ('war1','warfinal1','warlast1') AND NOT r.ok)
        ORDER BY (u.badges @> ARRAY['qor1']) DESC NULLS LAST, u.last_seen DESC NULLS LAST`, [tag])).rows;
  const res = { kind: 'warwin', preview: !!to, targets: rows.length, sent: 0, failed: 0, stopped: null, winner: win.team }, started = Date.now();
  const table = board.map((b, i) => `${['🥇', '🥈', '🥉'][i] || (i + 1) + '.'} ${ab(b.team)} — ${b.avg.toFixed(1)}`).join('\n');
  for (const r of rows) {
    if (budgetMs && Date.now() - started > budgetMs) { res.stopped = 'time'; break; }
    const id = r.user_id.slice(2), nm = r.name ? callName(r.name) : '', team = warTeam(r.major);
    const champ = (r.badges || []).includes('qor1'); const place = team ? board.findIndex((b) => b.team === team) + 1 : 0;
    const own = champ ? `❄️ <b>${nm ? esc(nm) + ', siz' : 'Siz'} «Qor chempioni» belgisini oldingiz!</b> U endi profilingizda va postlaringizda ko‘rinadi. Tabriklaymiz! 🎉`
      : team === win.team ? `🎉 Jamoangiz yutdi! «Qor chempioni» belgisi qor otganlarga berildi. 2-raundda siz ham o‘ynab, belgini oling!`
      : place > 0 ? `${ab(team)} — ${place}-o‘rin. Rahmat, yaxshi o‘ynadingiz! 2-raundda hammasi qaytadan boshlanadi 💪` : '';
    const text = `🏆 <b>Qor jangi: 1-raund yakunlandi!</b>\n\nG‘olib — <b>${ab(win.team)}</b>! Atigi ${played[win.team] || 0} o‘yinchi bilan o‘rtacha ${win.avg.toFixed(1)} ball yig‘ishdi 👏\n\n<b>Yakuniy jadval</b>\n<i>(jamoa ballari ÷ jamoadagi a’zolar soni)</i>\n${table}\n\n📊 ${tot.u} kishi jami ${tot.n} ta qor otdi. Eng ko‘p ball — ${ab(mostPts.team)} (${mostPts.points}), eng ko‘p o‘yinchi — ${ab(mostPl.team)} (${played[mostPl.team] || 0} kishi).${own ? '\n\n' + own : ''}\n\n❄️ <b>Qor yana yog‘sa — 2-raund boshlanadi.</b> Har raund g‘olibi «Qish kubogi» jadvaliga ochko oladi, qish oxirida kubok egasi aniqlanadi.`;
    const app = warAppUrl();
    const payload = { chat_id: id, parse_mode: 'HTML', text, disable_web_page_preview: true, reply_markup: { inline_keyboard: [[app ? { text: '📊 Natijalarni ko‘rish', web_app: { url: app } } : { text: '📊 Natijalarni ko‘rish', url: `https://t.me/${BOT_USERNAME}?start=jang_0` }]] } };
    const ph = { chat_id: id, photo: WAR1_IMG, caption: text, parse_mode: 'HTML', reply_markup: payload.reply_markup };
    let t = text.length <= 1000 ? await tg('sendPhoto', ph).catch(() => null) : await tg('sendMessage', payload).catch(() => null);
    if (!(t && t.ok) && moved()) { const kb2 = { inline_keyboard: [[{ text: '📊 Natijalarni ko‘rish', url: `https://t.me/${BOT_USERNAME}?start=jang_0` }]] }; t = text.length <= 1000 ? await tg('sendPhoto', { ...ph, reply_markup: kb2 }, OLD_TOKEN).catch(() => null) : await tg('sendMessage', { ...payload, reply_markup: kb2 }, OLD_TOKEN).catch(() => null); }
    const ok = !!(t && t.ok); res[ok ? 'sent' : 'failed']++;
    if (!to) await q('INSERT INTO reminders (user_id, kind, ok) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING RETURNING 1 x', [r.user_id, tag, ok]);
    await new Promise((z) => setTimeout(z, 50));
  }
  await q('INSERT INTO selftest (result) VALUES ($1) RETURNING 1 x', [JSON.stringify({ campaign: res })]).catch(() => {});
  return json(res);
}
// Round 2 start (Dec 2026). Tag war2.
async function war2Job(to, budgetMs = 0) {
  const tag = 'war2'; const cup = await warCup(); const ab = (t) => WAR_ABBR[t] || t;
  const rows = to ? (await q("SELECT id user_id, name, major FROM users WHERE id=$1", [to])).rows
    : (await q(`SELECT a.user_id, u.name, u.major FROM (SELECT user_id FROM bot_starts UNION SELECT id FROM users WHERE id LIKE 'tg%') a
        LEFT JOIN users u ON u.id=a.user_id
        WHERE a.user_id LIKE 'tg%' AND a.user_id NOT LIKE 'tg99000000%'
          AND NOT EXISTS (SELECT 1 FROM reminders r WHERE r.user_id=a.user_id AND r.kind=$1)
          AND EXISTS (SELECT 1 FROM reminders r WHERE r.user_id=a.user_id AND r.ok)
        ORDER BY u.last_seen DESC NULLS LAST`, [tag])).rows;
  const res = { kind: 'war2', preview: !!to, targets: rows.length, sent: 0, failed: 0, stopped: null }, started = Date.now();
  const medal = ['🥇', '🥈', '🥉'];
  const cupLine = cup.table.filter((r) => r.cup > 0).map((r) => `${ab(r.team)} ${r.cup}`).join(' · ');
  const leader = cup.table[0] && cup.table[0].cup ? cup.table[0].team : null;
  const base = WEBAPP_URL ? WEBAPP_URL.replace(/[?#].*$/, '') : '';
  for (const r of rows) {
    if (budgetMs && Date.now() - started > budgetMs) { res.stopped = 'time'; break; }
    const id = r.user_id.slice(2), nm = r.name ? callName(r.name) : '', team = warTeam(r.major);
    const own = !team ? 'Jamoangiz yo‘nalishingizga qarab belgilanadi — ilovada profilingizni to‘ldiring.'
      : team === WAR_OTHER ? `Siz <b>${esc(WAR_OTHER)}</b> jamoasidasiz.`
      : team === leader ? `Siz <b>${ab(team)}</b> uchun o‘ynaysiz — 1-raund chempioni. Endi hamma sizni quvadi, kubokni himoya qiling! 🛡`
      : `Siz <b>${ab(team)}</b> uchun o‘ynaysiz. Bu raund — qaytish imkoniyati! 💪`;
    const text = `🙏 <b>${nm ? esc(nm) + ', avvalo' : 'Avvalo'} uzr!</b>\n\n10 kundan beri bot jim bo‘lib qoldi — go‘yo u ham sovuqda muzlab qolgandek 🥶 Bu kunlarda biz sizlar uchun yangi narsalar tayyorladik va bugun hammasini bir vaqtda ochyapmiz.\n\n🎒 <b>Ta’til boshlandi!</b> Kimdir allaqachon uyida, onasining issiq oshini yeb o‘tiribdi, kimdir hozir yo‘lda — poyezdda, avtobusda… Yo‘lingiz bexatar bo‘lsin, yaqinlaringiz bilan to‘yib dam oling. Qayerda bo‘lsangiz ham, UniVoice siz bilan 🤍\n\n❄️ <b>Qor esa yana yog‘yapti — Qor jangi 2-raund boshlandi!</b>\nHamma jamoalar yana 0 balldan. ${own}\n\nBu safar yangiliklar:\n☃️ <b>Jamoa qorbobosi</b> — har bir qoringiz jamoangiz qorbobosini o‘stiradi: sabzi burun, shapka, oxirida oltin toj 👑\n⚔️ <b>Duel</b> — boshqa fakultetdagi do‘stingizni 1ga-1 chaqiring: 24 soatda kim ko‘proq qor otsa, jamoasiga +10\n❄️ <b>Qor to‘pi xati</b> — do‘stlaringizdan kim sizni eng yaxshi biladi? Ular 7 ta savolga javob beradi va sizga ichida bitta jumla yozilgan qor to‘pi otadi\n🏆 <b>Qish kubogi</b>${cupLine ? ` — hozircha: ${cupLine}` : ''}. Har raund g‘olibi ochko oladi, kubok qish oxirida egasini topadi.\n\n✍️ <b>Endi navbat sizda.</b> UniVoice’da yana nima bo‘lishini xohlaysiz? Nima yetishmayapti, qanday o‘yin, bo‘lim yoki yordam kerak? Pastdagi tugmani bosib <b>#kerak</b> bilan yozing — eng ko‘p ovoz olgan g‘oyani birinchi bo‘lib qilamiz. Keyingi qadamni sizlar tanlaysiz.`;
    const kb = { inline_keyboard: base ? [[{ text: '❄️ Qor jangiga kirish', web_app: { url: `${base}?open=qorjang` } }], [{ text: '☃️ Qor to‘pi xatini boshlash', web_app: { url: `${base}?open=archa` } }], [{ text: '✍️ Menga nima kerak — yozaman', web_app: { url: `${base}?open=kerak` } }]] : [] };
    const payload = { chat_id: id, parse_mode: 'HTML', text, reply_markup: kb, disable_web_page_preview: true };
    let t = await tg('sendMessage', payload).catch(() => null), via = 'new';
    if (!(t && t.ok) && moved()) { const kb2 = { inline_keyboard: kb.inline_keyboard.map((row) => row.map((b) => (b.web_app ? { text: b.text, url: `https://t.me/${BOT_USERNAME}?start=jang_0` } : b))) }; t = await tg('sendMessage', { ...payload, reply_markup: kb2 }, OLD_TOKEN).catch(() => null); via = 'old'; }
    const ok = !!(t && t.ok); res[ok ? 'sent' : 'failed']++; if (ok) res[via] = (res[via] || 0) + 1;
    if (!to) await q('INSERT INTO reminders (user_id, kind, ok) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING RETURNING 1 x', [r.user_id, ok ? tag : tag, ok]);
    await new Promise((z) => setTimeout(z, 50));
  }
  await q('INSERT INTO selftest (result) VALUES ($1) RETURNING 1 x', [JSON.stringify({ campaign: res })]).catch(() => {});
  return json(res);
}
// Round 2 rule change (Dec 24 2026): the snow has melted, so the first complete snowman wins. Tag war2rule.
async function war2RuleJob(to, budgetMs = 0) {
  const tag = 'war2rule', ab = (t) => WAR_ABBR[t] || t;
  const res = { kind: tag, preview: !!to, targets: 0, sent: 0, failed: 0, stopped: null }, started = Date.now();
  if (!(await warActive())) { res.skip = 'round over'; return json(res); }
  const rows = to ? (await q('SELECT id user_id, name, major FROM users WHERE id=$1', [to])).rows
    : (await q(`SELECT a.user_id, u.name, u.major FROM (SELECT user_id FROM bot_starts UNION SELECT id FROM users WHERE id LIKE 'tg%') a
        LEFT JOIN users u ON u.id=a.user_id
        WHERE a.user_id LIKE 'tg%' AND a.user_id NOT LIKE 'tg99000000%'
          AND NOT EXISTS (SELECT 1 FROM reminders r WHERE r.user_id=a.user_id AND r.kind=$1)
          AND NOT EXISTS (SELECT 1 FROM reminders r WHERE r.user_id=a.user_id AND r.kind='war2' AND NOT r.ok)
        ORDER BY u.last_seen DESC NULLS LAST`, [tag])).rows;
  res.targets = rows.length;
  const board = (await warBoard()).filter((b) => b.team !== WAR_OTHER);
  const table = board.map((b, i) => `${['🥇', '🥈', '🥉'][i] || '▫️'} ${ab(b.team)} — ${snowStage(b.avg)}/7`).join('\n');
  const app = warAppUrl();
  for (const r of rows) {
    if (budgetMs && Date.now() - started > budgetMs) { res.stopped = 'time'; break; }
    const nm = r.name ? callName(r.name) : '', team = warTeam(r.major);
    const own = team && team !== WAR_OTHER ? `\n\nSizning jamoangiz — <b>${ab(team)}</b>. Bugungi 10 ta qoringizni otib qo‘ying 😉` : '';
    const text = `👋 <b>Assalomu alaykum${nm ? ', ' + esc(nm) : ''}!</b>\n\nCharchamayapsizmi? Damlar qanday o‘tyapti? 😊 Kimdir oilasi bilan choy ichib o‘tirgandir, kimdir tushgacha uxlayotgandir. Ta’til axir, maza qilib dam oling 🤍\n\nEndi bitta yangilik. Qor jangini boshlaganda «qor eriguncha o‘ynaymiz» degandik. Qor esa bizni kutib o‘tirmadi, erib ketdi 😅 Lekin qorbobolarimiz hali turibdi!\n\nShuning uchun <b>2-raund sharti o‘zgardi:</b>\n☃️ <b>Qorbobosini kim birinchi to‘liq yig‘sa, o‘sha jamoa g‘olib!</b> Shu zahoti raund tugaydi.\n\nTo‘liq qorbobo — 7/7, boshida oltin toj 👑 Buning uchun jamoa har a’zosiga o‘rtacha 20 ball yig‘ishi kerak. Hozirgacha yig‘gan ballaringiz saqlanadi.\n\n🤝 <b>Bir o‘zingiz yig‘ib charchamang, do‘stlaringizni chaqiring!</b>\nHavolangiz orqali o‘yinga kirgan har bir do‘stingiz jamoangizga <b>+3 ball</b> olib keladi. UniVoice’da hali yo‘q do‘stingiz esa <b>+5 ball</b> (kuniga 2 tagacha). Bitta yangi do‘st — 5 ta qorga teng 💪\n\n<b>Hozirgi holat:</b>\n${table}${own}\n\nQani, kimning qorbobosi birinchi toj kiyadi? ❄️`;
    const inv = team ? [{ text: '🤝 Do‘stlarni yordamga chaqirish', url: `https://t.me/share/url?url=${encodeURIComponent(`https://t.me/${BOT_USERNAME}?start=jang_${r.user_id.slice(2)}`)}&text=${encodeURIComponent(`☃️ Qorbobomizni birinchi bo‘lib yig‘sak, yutamiz! ${team === WAR_OTHER ? 'Jamoamizga' : ab(team) + ' jamoasiga'} yordamga kel 👉`)}` }] : null;
    const mk = (b) => ({ chat_id: r.user_id.slice(2), parse_mode: 'HTML', text, disable_web_page_preview: true, reply_markup: { inline_keyboard: inv ? [[b], inv] : [[b]] } });
    const lnk = { text: '☃️ Qorboboni yig‘ish', url: `https://t.me/${BOT_USERNAME}?start=jang_0` };
    let t = await tg('sendMessage', mk(app ? { text: lnk.text, web_app: { url: app } } : lnk)).catch(() => null);
    if (!(t && t.ok) && moved()) t = await tg('sendMessage', mk(lnk), OLD_TOKEN).catch(() => null);
    const ok = !!(t && t.ok); res[ok ? 'sent' : 'failed']++;
    if (!to) await q('INSERT INTO reminders (user_id, kind, ok) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING RETURNING 1 x', [r.user_id, tag, ok]);
    await new Promise((z) => setTimeout(z, 50));
  }
  await q('INSERT INTO selftest (result) VALUES ($1) RETURNING 1 x', [JSON.stringify({ campaign: res })]).catch(() => {});
  return json(res);
}
// Two targeted nudges (Nov 2026). kind=knight: profile filled but no badge yet. kind=profile: profile not filled.
// ?to=tg<id> sends a preview to that one person only and logs nothing. Team members are never targeted.
async function campaignJob(kind, to, budgetMs = 0) {
  const left = Math.max(0, KNIGHT_LIMIT - (await q('SELECT count(*)::int n FROM users WHERE knight_no IS NOT NULL')).rows[0].n);
  if (kind === 'snow') return snowJob(to, budgetMs);
  if (kind === 'war') return warJob(to, budgetMs);
  if (kind === 'warfinal') return warFinalJob(to, budgetMs);
  if (kind === 'warlast') return warLastJob(to, budgetMs);
  if (kind === 'warwin') return warWinJob(to, budgetMs);
  if (kind === 'war2') return war2Job(to, budgetMs);
  if (kind === 'war2rule') return war2RuleJob(to, budgetMs);
  const tag = { knight: 'cmp_knight1', profile: 'cmp_profile1', vacsorry: 'cmp_vacsorry1' }[kind];
  if (!tag) return bad('kind: knight | profile | vacsorry');
  if (kind === 'vacsorry') return vacSorryJob(tag, to, budgetMs);
  const base = `u.id LIKE 'tg%' AND u.id NOT LIKE 'tg99000000%' AND NOT EXISTS (SELECT 1 FROM admins a WHERE a.user_id=u.id)
    AND NOT EXISTS (SELECT 1 FROM reminders r WHERE r.user_id=u.id AND r.kind='${tag}')`;
  const rows = to ? (await q('SELECT id user_id, name FROM users u WHERE id=$1', [to])).rows
    : kind === 'knight' ? (await q(`SELECT u.id user_id, u.name FROM users u WHERE ${base} AND u.knight_no IS NULL AND ${FILLED_SQL} ORDER BY u.last_seen DESC NULLS LAST`)).rows
    : (await q(`SELECT u.id user_id, u.name FROM users u WHERE ${base} AND NOT ${FILLED_SQL} ORDER BY u.last_seen DESC NULLS LAST`)).rows;
  const ch = CHANNEL.replace(/^@/, '');
  const res = { kind, preview: !!to, left, targets: rows.length, sent: 0, failed: 0, awarded_now: 0, stopped: null }, started = Date.now();
  for (const r of rows) {
    if (budgetMs && Date.now() - started > budgetMs) { res.stopped = 'time'; break; }
    if (!to && kind === 'knight' && (await tryAwardKnight(r.user_id)) === 'awarded') { res.awarded_now++; continue; }
    const msg = kind === 'knight' ? {
      text: `✦ <b>«Asoschi a’zo»ga 1 qadam qoldi!</b>\n\nProfilingiz tayyor. Endi Davraga birinchi postingizni yozing — boshqa talaba ovoz bersa, oltin ✓ belgi sizniki.\n\n229 o‘rindan atigi <b>${left} tasi</b> qoldi. Raqamingiz qanchalik kichik bo‘lsa, shunchalik qadrli 👀`,
      reply_markup: openKb(),
    } : {
      text: `👋 <b>Salom! Ovozingiz kerak.</b>\n\nTalabalar muammolari endi to‘g‘ridan-to‘g‘ri fakultetingiz Head’iga boradi. Buning uchun bizga faqat 2 narsa kerak: <b>fakultetingiz va kursingiz</b>.\n\n⏱ 10 soniya, 2 ta bosish.\n\nProfilni to‘ldirganlar «Asoschi a’zo» belgisiga bir qadam yaqinlashadi — 229 o‘rindan <b>${left} tasi</b> hali bo‘sh.`,
      reply_markup: WEBAPP_URL ? { inline_keyboard: [[{ text: '✍️ Profilni to‘ldirish', web_app: { url: WEBAPP_URL + (WEBAPP_URL.includes('?') ? '&' : '?') + 'open=profil' } }]] } : undefined,
    };
    const t = await tg('sendMessage', { chat_id: r.user_id.slice(2), parse_mode: 'HTML', ...msg }).catch(() => null);
    const ok = !!(t && t.ok); res[ok ? 'sent' : 'failed']++;
    if (!to) await q('INSERT INTO reminders (user_id, kind, ok) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING RETURNING 1 x', [r.user_id, tag, ok]);
    await new Promise((z) => setTimeout(z, 50));
  }
  await q('INSERT INTO selftest (result) VALUES ($1) RETURNING 1 x', [JSON.stringify({ campaign: res })]).catch(() => {});
  return json(res);
}

// One-off apology (Nov 2026) to applicants whose vacancy was filled by someone else (status 'rad').
// Each person gets it once, named with the position they applied for. Team members are skipped.
// ?to=tg<id> sends a preview to that one person only and logs nothing.
async function vacSorryJob(tag, to, budgetMs = 0) {
  const rows = to
    ? (await q(`SELECT u.id user_id, u.name, coalesce((SELECT p.title FROM applications a JOIN positions p ON p.id=a.position_id
        WHERE a.user_id=u.id ORDER BY a.created_at DESC LIMIT 1), 'ELT Head') pos FROM users u WHERE u.id=$1`, [to])).rows
    : (await q(`SELECT DISTINCT ON (u.id) u.id user_id, u.name, p.title pos FROM applications a
        JOIN users u ON u.id=a.user_id JOIN positions p ON p.id=a.position_id
        WHERE a.status='rad' AND u.id LIKE 'tg%' AND NOT EXISTS (SELECT 1 FROM admins ad WHERE ad.user_id=u.id)
          AND NOT EXISTS (SELECT 1 FROM reminders r WHERE r.user_id=u.id AND r.kind=$1)
        ORDER BY u.id, a.created_at DESC`, [tag])).rows;
  const volLink = ((await q("SELECT value FROM settings WHERE key='volunteer_link'")).rows[0] || {}).value || '';
  const kb = [];
  if (volLink) kb.push([{ text: '🙋 Volontyor bo‘lish', url: volLink }]);
  if (WEBAPP_URL) kb.push([{ text: '📋 Ochiq vakansiyalar', web_app: { url: WEBAPP_URL + '#jamoa' } }]);
  const res = { kind: 'vacsorry', preview: !!to, targets: rows.length, sent: 0, failed: 0, stopped: null }, started = Date.now();
  for (const r of rows) {
    if (budgetMs && Date.now() - started > budgetMs) { res.stopped = 'time'; break; }
    const text = `Assalomu alaykum, <b>${esc(firstName(r.name))}</b>! 👋\n\n<b>${esc(r.pos)}</b> lavozimiga ariza qoldirganingiz uchun rahmat — bu bizga katta qadr.\n\nOchig‘ini aytamiz: bu lavozim band bo‘lib qoldi, shuning uchun arizangiz «rad» holatiga tushdi. Bu sizning qobiliyatingizga baho emas — biz siz kabi faol odamlarni yo‘qotishni istamaymiz.\n\nShuning uchun sizga <b>shaxsan</b> ikki yo‘lni taklif qilamiz:\n\n🙋 <b>Volontyor bo‘lish</b> — tadbir va loyihalarda jamoa bilan birga ishlaysiz. Har bir hissangiz botda qayd etib boriladi.\n📋 <b>Boshqa vakansiyaga ariza berish</b> — hozir <b>BM Head, AAF Head</b> va <b>Dormitory &amp; Social Head</b> lavozimlari ochiq.\n\nQaysi biri sizga yaqin bo‘lsa, pastdagi tugmani bosing yoki botda <b>Profil → Jamoa va vakansiyalar</b> bo‘limiga kiring.\n\nSiz bilan birga ishlashni kutib qolamiz. 🤝\n— <i>UniVoice jamoasi</i>`;
    const t = await tg('sendMessage', { chat_id: r.user_id.slice(2), parse_mode: 'HTML', text, disable_web_page_preview: true,
      reply_markup: kb.length ? { inline_keyboard: kb } : undefined }).catch(() => null);
    const ok = !!(t && t.ok); res[ok ? 'sent' : 'failed']++;
    if (!to) await q('INSERT INTO reminders (user_id, kind, ok) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING RETURNING 1 x', [r.user_id, tag, ok]);
    await new Promise((z) => setTimeout(z, 50));
  }
  await q('INSERT INTO selftest (result) VALUES ($1) RETURNING 1 x', [JSON.stringify({ campaign: res })]).catch(() => {});
  return json(res);
}

// ===================== Karyera: vacancies from the public MUU Career channel =====================
// The channel's public web preview (t.me/s/<channel>) is read every ~15 min (trigger "career-sync" → /tg/career).
// Each post gets topic tags from its text; students subscribe to topics and the bot tells them about new matches
// (09:00–21:00 Tashkent, at most 3 a day, each post once — reminders kind 'job_<id>').
const JOB_CHANNEL = 'muu_career';
const JOB_TOPICS = [
  ['masofaviy', 'Masofaviy', /masofaviy|remote|onlayn|online|uydan|distan/],
  ['oqituvchi', 'O‘qituvchi', /o.?qituvchi|teacher|tutor|ustoz|mentor|o.?qitish/],
  ['it', 'IT', /dasturchi|developer|programm|python|java|frontend|backend|kiberxavf|cyber|hacker|\bit[ -](?:soha|mutaxassis|kompaniya|company|specialist)|tester|\bqa\b|data /],
  ['dizayn', 'Dizayn va SMM', /dizayn|design|smm|figma|kontent|content|montaj|mobilograf|marketing|targetolog/],
  ['tarjima', 'Tarjima', /tarjimon|translator|tarjima|interpret/],
  ['sotuv', 'Sotuv va menejment', /sotuv|sales|menejer|manager|operator|administrator|\bhr (?:menejer|manager|mutaxassis)|recruit/],
  ['amaliyot', 'Amaliyot', /amaliyot|internship|\bintern\b|stajyor|stajirovka|trainee/],
  ['kurs', 'Kurslar', /\bkurs|course|trening|training|bootcamp|masterklass|vebinar|webinar/],
];
const JOB_KEYS = JOB_TOPICS.map((t) => t[0]);
const JOB_DAILY = 3;
function jobTags(text) {
  const t = String(text || '').toLowerCase().replace(/[‘’`ʻʼ']/g, "'");
  return JOB_TOPICS.filter(([, , re]) => re.test(t)).map(([k]) => k);
}
const genLine = (l) => l.toLowerCase().replace(/job|opportunit(?:y|ies)|muu|career|karyera|vakansiya|vacancy|yangi|new|ish o.?rni|e.?lon|ish/g, '').replace(/[^\p{L}\p{N}]/gu, '').length < 4;
// Only career posts: no service messages, no channel news unrelated to work.
const JOB_SQL_OK = `length(j.text) >= 40 AND j.text !~* '(black ?kni?ght|saylov)' AND (cardinality(j.tags) > 0 OR j.text ~* '(job opportunity|vakansiya|vacancy|lavozim|xodim)')`;
function jobOk(text) {
  const t = String(text || '');
  return t.length >= 40 && !/black ?kni?ght|saylov/i.test(t) && (jobTags(t).length > 0 || /job opportunity|vakansiya|vacancy|lavozim|xodim/i.test(t));
}
function jobTitle(text) {
  const lines = String(text || '').split('\n').map((s) => s.trim()).filter(Boolean);
  return (lines.find((l) => !genLine(l)) || lines[0] || '').slice(0, 140);
}
function tgDecode(h) {
  return h.replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/&lt;/g, '<').replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16))).replace(/&amp;/g, '&')
    .replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}
function parseChannel(html) {
  const out = [];
  const parts = html.split(new RegExp(`data-post="${JOB_CHANNEL}/`, 'i'));
  for (let i = 1; i < parts.length; i++) {
    const c = parts[i], id = parseInt(c, 10);
    if (!id) continue;
    const tm = c.match(/<div class="tgme_widget_message_text[^"]*"[^>]*>([\s\S]*?)<\/div>/);
    if (!tm) continue;
    const text = tgDecode(tm[1]);
    if (!jobOk(text)) continue;
    const dt = (c.match(/<time datetime="([^"]+)"/) || [])[1] || null;
    out.push({ id, text: text.slice(0, 4000), posted_at: dt && !isNaN(Date.parse(dt)) ? dt : null });
  }
  return out;
}
const jobKb = (id) => {
  const row = [];
  if (WEBAPP_URL) row.push([{ text: '💼 Batafsil va ariza', web_app: { url: WEBAPP_URL.replace(/[?#].*$/, '') + '?open=karyera_' + id } }]);
  row.push([{ text: '📢 Kanalda ko‘rish', url: `https://t.me/${JOB_CHANNEL}/${id}` }]);
  return { inline_keyboard: row };
};
// Timetable jobs (run from the 15-minute career trigger):
// 1) a group's timetable changed and nobody touched it for 10 min → one note to the rest of the group
// 2) 07:15–08:00 Tashkent, Mon–Sat, not a day off → "today's classes" to members who keep it on
const UZ_DAYS = ['Yakshanba', 'Dushanba', 'Seshanba', 'Chorshanba', 'Payshanba', 'Juma', 'Shanba'];
async function scheduleJob() {
  const out = { changed: 0, morning: 0 };
  const t0 = Date.now();
  const kbOpen = WEBAPP_URL ? { inline_keyboard: [[{ text: '📚 Jadvalni ochish', web_app: { url: WEBAPP_URL.replace(/[?#].*$/, '') + '?open=kalendar' } }]] } : undefined;
  const changed = (await q(`SELECT sc.id, sc.grp, sc.updated_by, (SELECT name FROM users WHERE id=sc.updated_by) who FROM schedules sc
    WHERE (sc.notified_at IS NULL OR sc.updated_at > sc.notified_at) AND sc.updated_at < now() - interval '10 minutes'
      AND sc.updated_at > now() - interval '2 days' AND sc.created_at < sc.updated_at - interval '1 minute' LIMIT 5`)).rows;
  for (const sc of changed) {
    await q('UPDATE schedules SET notified_at=now() WHERE id=$1 RETURNING 1 x', [sc.id]);
    const mem = (await q('SELECT user_id FROM schedule_subs WHERE schedule_id=$1 AND user_id<>$2', [sc.id, sc.updated_by || ''])).rows;
    // The very first fill of a timetable is not news; only edits after other people joined are.
    if (!mem.length) continue;
    for (const r of mem) {
      if (Date.now() - t0 > 25000) break;
      await tg('sendMessage', { chat_id: r.user_id.slice(2), text: `📌 <b>${esc(sc.grp)}</b> dars jadvali yangilandi${sc.who ? ' — ' + esc(firstName(sc.who)) : ''}.\n\nO‘zgarishni ilovada ko‘ring.`, parse_mode: 'HTML', reply_markup: kbOpen }).catch(() => {});
      out.changed++; await new Promise((z) => setTimeout(z, 50));
    }
  }
  const now = new Date();
  const hm = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hour12: false }).format(now);
  const dowName = new Intl.DateTimeFormat('en-US', { timeZone: TZ, weekday: 'short' }).format(now);
  const dow = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 }[dowName];
  if (!dow || hm < '07:15' || hm > '08:00') return out;
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(now);
  if ((await q("SELECT 1 x FROM calendar_days WHERE day=$1::date AND kind='dam' AND university IS NULL", [today])).rowCount) return out;
  const kind = 'sch_' + today;
  const rows = (await q(`SELECT s.user_id, s.schedule_id FROM schedule_subs s WHERE s.morning
    AND EXISTS (SELECT 1 FROM schedule_items i WHERE i.schedule_id=s.schedule_id AND i.dow=$1)
    AND NOT EXISTS (SELECT 1 FROM reminders r WHERE r.user_id=s.user_id AND r.kind=$2) LIMIT 300`, [dow, kind])).rows;
  const cache = new Map();
  for (const r of rows) {
    if (Date.now() - t0 > 38000) break;
    if (!cache.has(r.schedule_id)) cache.set(r.schedule_id, (await q('SELECT starts, ends, subject, room FROM schedule_items WHERE schedule_id=$1 AND dow=$2 ORDER BY starts', [r.schedule_id, dow])).rows);
    const it = cache.get(r.schedule_id);
    const text = `☀️ <b>Bugun, ${UZ_DAYS[dow].toLowerCase()} — ${it.length} ta dars</b>\n\n` + it.map((x) => `🕘 ${x.starts}${x.ends ? '–' + x.ends : ''} · <b>${esc(x.subject)}</b>${x.room ? ' · ' + esc(x.room) : ''}`).join('\n') + '\n\n<i>Talabalar kiritgan jadval. Xato bo‘lsa — ilovada tuzating.</i>';
    const x = await tg('sendMessage', { chat_id: r.user_id.slice(2), text, parse_mode: 'HTML', reply_markup: kbOpen, disable_notification: false }).catch(() => null);
    await q('INSERT INTO reminders (user_id, kind, ok) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING RETURNING 1 x', [r.user_id, kind, !!(x && x.ok)]).catch(() => {});
    out.morning++; await new Promise((z) => setTimeout(z, 50));
  }
  return out;
}
// Evening before a day off (19:00–21:30 Tashkent): a short note from the bot to everyone using the new bot.
// Each person gets it once per date (reminders kind 'holi_<date>'); resumes on the next trigger run.
async function holidayJob() {
  const now = new Date();
  const hm = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hour12: false }).format(now);
  if (hm < '19:00' || hm > '21:30') return { skipped: 'time' };
  const t = (await q(`SELECT to_char(day,'YYYY-MM-DD') AS day, title, approx, university FROM calendar_days
    WHERE day = (now() AT TIME ZONE '${TZ}')::date + 1 AND kind='dam' AND NOT approx ORDER BY university NULLS FIRST LIMIT 1`)).rows[0];
  if (!t) return { skipped: 'none' };
  const kind = 'holi_' + t.day;
  const rows = (await q(`SELECT DISTINCT u.id user_id FROM users u LEFT JOIN bot_starts b ON b.user_id=u.id
    WHERE u.id LIKE 'tg%' AND NOT coalesce(u.blocked,false) AND (u.last_seen > '2026-12-01' OR b.last_at > '2026-12-01')
      AND ($2::text IS NULL OR u.university=$2)
      AND NOT EXISTS (SELECT 1 FROM reminders r WHERE r.user_id=u.id AND r.kind=$1) LIMIT 400`, [kind, t.university])).rows;
  const text = `🎉 <b>Ertaga dam olish kuni!</b>\n\n${esc(t.title)} muborak bo‘lsin. Yaxshi dam oling 🙂\n\n📅 Keyingi bayramlar — ilovadagi Kalendarda.`;
  const kb = WEBAPP_URL ? { inline_keyboard: [[{ text: '📅 Kalendarni ochish', web_app: { url: WEBAPP_URL.replace(/[?#].*$/, '') + '?open=kalendar' } }]] } : undefined;
  const t0 = Date.now(); let sent = 0, failed = 0;
  for (const r of rows) {
    if (Date.now() - t0 > 35000) break;
    const x = await tg('sendMessage', { chat_id: r.user_id.slice(2), text, parse_mode: 'HTML', reply_markup: kb }).catch(() => null);
    const ok = !!(x && x.ok); ok ? sent++ : failed++;
    await q('INSERT INTO reminders (user_id, kind, ok) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING RETURNING 1 x', [r.user_id, kind, ok]).catch(() => {});
    await new Promise((z) => setTimeout(z, 50));
  }
  return { day: t.day, sent, failed, left: Math.max(0, rows.length - sent - failed) };
}
async function careerSync(force) {
  const res = { fetched: 0, sent: 0, failed: 0 };
  const last = (await q("SELECT value FROM settings WHERE key='career_at'")).rows[0];
  if (!force && last && Date.now() - Date.parse(last.value) < 14 * 60000) res.skipped = 'recent';
  else {
    await q("INSERT INTO settings (key, value, updated_at) VALUES ('career_at', $1, now()) ON CONFLICT (key) DO UPDATE SET value=EXCLUDED.value, updated_at=now() RETURNING 1 x", [new Date().toISOString()]);
    const r = await fetch(`https://t.me/s/${JOB_CHANNEL}`, { headers: { 'user-agent': 'Mozilla/5.0 (compatible; UniVoiceBot/1.0)' } }).catch(() => null);
    if (!r || !r.ok) { res.error = r ? 'http ' + r.status : 'network'; return res; }
    const posts = parseChannel(await r.text());
    res.fetched = posts.length;
    if (posts.length) {
      // The very first sync only fills the list; nobody gets messages about old posts.
      const first = !(await q('SELECT 1 x FROM jobs LIMIT 1')).rowCount;
      // Rows go in as one JSON text: text[] params lose their line breaks on the way to Postgres.
      await q(`INSERT INTO jobs (id, text, posted_at, tags, notified)
        SELECT x.id, x.text, x.posted_at, coalesce(ARRAY(SELECT json_array_elements_text(x.tags)), '{}'), ($2::bool OR coalesce(x.posted_at < now() - interval '12 hours', false))
        FROM json_to_recordset($1::json) AS x(id int, text text, posted_at timestamptz, tags json)
        ON CONFLICT (id) DO UPDATE SET text=EXCLUDED.text, tags=EXCLUDED.tags, posted_at=coalesce(EXCLUDED.posted_at, jobs.posted_at), fetched_at=now() RETURNING 1 x`,
      [JSON.stringify(posts.map((p) => ({ id: p.id, text: p.text, posted_at: p.posted_at, tags: jobTags(p.text) }))), first]);
    }
  }
  const h = +new Intl.DateTimeFormat('en-GB', { timeZone: TZ, hour: '2-digit', hour12: false }).format(new Date());
  if (h < 9 || h >= 21) { res.paused = 'night'; return res; }
  await q(`UPDATE jobs j SET notified=true WHERE NOT notified AND NOT (${JOB_SQL_OK}) RETURNING 1 x`);
  const fresh = (await q('SELECT id, text, tags FROM jobs WHERE NOT notified ORDER BY id LIMIT 10')).rows;
  const t0 = Date.now();
  for (const j of fresh) {
    const kind = 'job_' + j.id;
    const subs = (await q(`SELECT s.user_id FROM job_subs s
      WHERE (s.tags && $1::text[] OR 'hammasi' = ANY(s.tags))
        AND NOT EXISTS (SELECT 1 FROM reminders r WHERE r.user_id=s.user_id AND r.kind=$2)
        AND (SELECT count(*) FROM reminders r WHERE r.user_id=s.user_id AND r.kind LIKE 'job\\_%' AND r.sent_at > now() - interval '24 hours') < $3`,
    [j.tags || [], kind, JOB_DAILY])).rows;
    let done = true;
    for (const s of subs) {
      if (Date.now() - t0 > 40000) { done = false; break; }
      const body = String(j.text).split('\n').slice(1).join('\n').trim().slice(0, 300);
      const text = `💼 <b>Sizga mos vakansiya</b>\n\n<b>${esc(jobTitle(j.text))}</b>${body ? '\n' + esc(body) + (j.text.length > 300 ? '…' : '') : ''}\n\n<i>Manba: MUU Career</i>`;
      const t = await tg('sendMessage', { chat_id: String(s.user_id).replace(/^tg/, ''), text, parse_mode: 'HTML', reply_markup: jobKb(j.id), disable_web_page_preview: true }).catch(() => null);
      const ok = !!(t && t.ok); ok ? res.sent++ : res.failed++;
      await q('INSERT INTO reminders (user_id, kind, ok) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING RETURNING 1 x', [s.user_id, kind, ok]).catch(() => {});
      await new Promise((z) => setTimeout(z, 60));
    }
    if (!done) { res.stopped = 'time'; break; }
    await q('UPDATE jobs SET notified=true WHERE id=$1 RETURNING 1 x', [j.id]);
  }
  return res;
}

// Cron-driven queue (trigger "campaign-queue", every 5 min). settings.campaign_queue = JSON list of
// {kind, to?, run_after?}; the first due job runs for up to 45 s and is dropped once it has reached everyone.
async function campaignQueue() {
  const row = (await q("SELECT value FROM settings WHERE key='campaign_queue'")).rows[0];
  let list = []; try { list = JSON.parse(row ? row.value : '[]'); } catch {}
  // one-off personal messages approved by the founder: { kind:'dm', to:'tg…', text:'…' } (HTML)
  // founder-approved channel post with a picture: { kind:'chpost', photo:'https://…', caption:'…' (HTML), chat?:'@x' }
  const cps = list.filter((j) => j.kind === 'chpost' && j.photo);
  if (cps.length) {
    await loadChannel(); const out = [];
    for (const j of cps) {
      const chat = j.chat || (CHANNEL.startsWith('@') || CHANNEL.startsWith('-') ? CHANNEL : '@' + CHANNEL);
      const t = await tg('sendPhoto', { chat_id: chat, photo: j.photo, caption: j.caption || '', parse_mode: 'HTML' }).catch((e) => ({ ok: false, e: String(e) }));
      out.push([chat, !!(t && t.ok), t && !t.ok ? (t.description || t.e || '') : '']);
    }
    list = list.filter((j) => j.kind !== 'chpost');
    await q('INSERT INTO selftest (result) VALUES ($1) RETURNING 1 x', [JSON.stringify({ chpost: out })]).catch(() => {});
    if (!list.length) { await q("DELETE FROM settings WHERE key='campaign_queue' RETURNING 1 x"); return json({ chpost: out }); }
    await q("UPDATE settings SET value=$1, updated_at=now() WHERE key='campaign_queue' RETURNING 1 x", [JSON.stringify(list)]);
  }
  const dms = list.filter((j) => j.kind === 'dm' && j.to && j.text);
  if (dms.length) {
    const sent = [];
    for (const j of dms) {
      const payload = { chat_id: String(j.to).replace(/^tg/, ''), parse_mode: 'HTML', text: j.text, disable_web_page_preview: true };
      let t = await tg('sendMessage', payload).catch(() => null);
      if (!(t && t.ok) && moved()) t = await tg('sendMessage', payload, OLD_TOKEN).catch(() => null);
      sent.push([j.to, !!(t && t.ok)]);
    }
    list = list.filter((j) => j.kind !== 'dm');
    await q('INSERT INTO selftest (result) VALUES ($1) RETURNING 1 x', [JSON.stringify({ dm: sent })]).catch(() => {});
    if (!list.length) { await q("DELETE FROM settings WHERE key='campaign_queue' RETURNING 1 x"); return json({ dm: sent }); }
    await q("UPDATE settings SET value=$1, updated_at=now() WHERE key='campaign_queue' RETURNING 1 x", [JSON.stringify(list)]);
  }
  const i = list.findIndex((j) => !j.run_after || Date.parse(j.run_after) <= Date.now());
  if (i < 0) return json({ queue: list.length, due: 0 });
  const job = list[i];
  const r = await (await campaignJob(job.kind, job.to || '', 45000)).json();
  if (job.to || !r.stopped) list.splice(i, 1);
  if (list.length) await q("UPDATE settings SET value=$1, updated_at=now() WHERE key='campaign_queue' RETURNING 1 x", [JSON.stringify(list)]);
  else await q("DELETE FROM settings WHERE key='campaign_queue' RETURNING 1 x");
  return json({ ran: job, result: r, left_in_queue: list.length });
}

async function selftest() {
  const out = [];
  const uid = 'selftest_' + Date.now();
  const call = async (m, path, body, h = {}) => {
    const r = await route(new Request('http://x' + path, { method: m, headers: { 'content-type': 'application/json', ...h }, body: body ? JSON.stringify(body) : undefined }));
    const j = await r.json();
    out.push([m, path.split('?')[0], r.status, JSON.stringify(j).slice(0, 300)]);
    return j;
  };
  try {
    await call('GET', '/api/health');
    await call('PUT', '/api/me', { uid, name: 'Selftest', major: 'IT', teach: 'Python', learn: 'Ingliz tili', interests: ['Startaplar'] });
    // Market: 1x1 PNG listing, list, detail, image, sold, delete.
    const px = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';
    const ml = await call('POST', '/api/market', { uid, title: 'Selftest kitob', price: 25000, category: 'Kitoblar', condition: 'yaxshi', photos: [px] }, { 'x-admin-key': ADMIN_KEY });
    await call('GET', '/api/market?cat=Kitoblar&uid=' + uid);
    const md = await call('GET', `/api/market/${ml.id}?uid=${uid}`);
    if (md.listing && md.listing.photos[0]) { const ir = await route(new Request(`http://x/api/market/img/${md.listing.photos[0]}`)); out.push(['GET', '/api/market/img', ir.status, ir.headers.get('content-type')]); }
    await call('POST', `/api/market/${ml.id}/want`, { uid });
    await call('PATCH', `/api/market/${ml.id}?uid=${uid}`, { status: 'sotildi' });
    await call('GET', `/api/market?mine=1&uid=${uid}`);
    await call('DELETE', `/api/market/${ml.id}?uid=${uid}`);
    const p = await call('POST', '/api/problems', { uid, title: 'Selftest muammosi', category: 'Infratuzilma', anon: true });
    await call('GET', '/api/problems?tab=top&uid=' + uid);
    const sv = await call('POST', '/api/problems', { uid, title: 'Selftest savoli', kind: 'savol' });
    await call('GET', '/api/problems?tab=new&kind=savol&uid=' + uid);
    await call('DELETE', `/api/problems/${sv.id}`, null, { 'x-admin-key': ADMIN_KEY });
    await call('POST', `/api/problems/${p.id}/vote`, { uid });
    await call('POST', `/api/problems/${p.id}/comments`, { uid, body: 'Selftest izohi' });
    await call('GET', `/api/problems/${p.id}/comments?uid=${uid}`);
    await call('PATCH', `/api/problems/${p.id}`, { status: 'hal' }, { 'x-admin-key': ADMIN_KEY });
    const e = await call('POST', '/api/events', { title: 'Selftest', starts_at: new Date(Date.now() + 864e5).toISOString(), capacity: 5 }, { 'x-admin-key': ADMIN_KEY });
    await call('POST', `/api/events/${e.id}/rsvp`, { uid });
    await call('GET', '/api/events?uid=' + uid);
    await call('GET', '/api/me?uid=' + uid);
    await call('GET', '/api/people?q=Self&uid=x' );
    await call('GET', `/api/people/${uid}?uid=${uid}`);
    await call('POST', '/api/service', { user_id: uid, hours: 2, note: 'Selftest xizmati' }, { 'x-admin-key': ADMIN_KEY });
    await call('POST', '/api/service', { user_id: uid, hours: 9, note: 'Selftest ikkinchi' }, { 'x-admin-key': ADMIN_KEY });
    await call('POST', '/api/service', { user_id: uid, hours: 1, note: 'ruxsatsiz' });
    await call('GET', `/api/clubs?uid=${uid}`);
    await call('GET', `/api/vol?uid=${uid}`);
    const sv2 = await call('GET', `/api/service/${uid}`);
    if (sv2.entries && sv2.entries[0]) await call('DELETE', `/api/service/entry/${sv2.entries[0].id}`, null, { 'x-admin-key': ADMIN_KEY });
    await call('GET', '/api/volunteers');
    await call('POST', `/api/people/${uid}/position`, { position: 'Test' }, { 'x-admin-key': ADMIN_KEY });
    await call('POST', `/api/people/${uid}/role`, { role: null }, { 'x-admin-key': ADMIN_KEY });
    await call('GET', '/api/requests?uid=' + uid);
    await call('POST', '/api/requests', { uid, to: 'tg1' });
    await call('GET', '/api/stats');
    // Relay: two fake Telegram users with an accepted request; /start dm_ then a text message.
    const A = 'tg990000001', B = 'tg990000002';
    await q("INSERT INTO users (id,name) VALUES ($1,'Selftest A'),($2,'Selftest B') ON CONFLICT DO NOTHING RETURNING 1 x", [A, B]);
    await q("INSERT INTO contact_requests (from_id,to_id,status) VALUES ($1,$2,'accepted') ON CONFLICT DO NOTHING RETURNING 1 x", [A, B]);
    const hook = async (text) => {
      const r = await tgWebhook(new Request('http://x/tg/webhook', { method: 'POST', headers: { 'content-type': 'application/json', 'x-telegram-bot-api-secret-token': hookSecret(BOT_TOKEN) },
        body: JSON.stringify({ message: { message_id: 1, chat: { id: 990000001, type: 'private' }, from: { id: 990000001 }, text } }) }));
      out.push(['HOOK', text, r.status]);
    };
    await hook('/start dm_990000002');
    out.push(['SESSION', (await q('SELECT peer_id FROM dm_sessions WHERE user_id=$1', [A])).rows]);
    await hook('Salom');
    await hook('/stop');
    out.push(['SESSION_AFTER_STOP', (await q('SELECT count(*)::int n FROM dm_sessions WHERE user_id=$1', [A])).rows]);
    await q('DELETE FROM contact_requests WHERE from_id=$1 RETURNING 1 x', [A]);
    await q('DELETE FROM users WHERE id = ANY($1) RETURNING 1 x', [[A, B]]);
    await call('DELETE', `/api/problems/${p.id}`, null, { 'x-admin-key': ADMIN_KEY });
    await call('DELETE', `/api/events/${e.id}`, null, { 'x-admin-key': ADMIN_KEY });
    await q('DELETE FROM users WHERE id=$1 RETURNING 1 x', [uid]);
  } catch (err) { out.push(['ERR', String(err && err.stack || err)]); }
  await q('INSERT INTO selftest (result) VALUES ($1) RETURNING 1 x', [JSON.stringify({ host: sqlHost, out })]).catch(() => {});
  return json({ out });
}

export default {
  async fetch(req) {
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    try {
      await loadChannel();
      await loadBots();
      const path = new URL(req.url).pathname;
      if (path === '/__selftest') {
        if (!keyOk(new URL(req.url).searchParams.get('key') || req.headers.get('x-admin-key'))) return bad('forbidden', 403);
        return await selftest();
      }
      if (path === '/tg/webhook' && req.method === 'POST') {
        const sec = req.headers.get('x-telegram-bot-api-secret-token');
        if (moved() && sec === hookSecret(OLD_TOKEN)) { await oldBotReply(await req.json().catch(() => ({}))); return json({ ok: true }); }
        if (sec !== hookSecret(BOT_TOKEN)) return bad('forbidden', 403);
        const raw = await req.text();
        const upd = (() => { try { return JSON.parse(raw); } catch (e) { return {}; } })();
        if (dbDownUntil > Date.now()) { await maintenanceReply(upd); return json({ ok: true }); }
        try { return await tgWebhook(new Request(req.url, { method: 'POST', headers: req.headers, body: raw })); }
        catch (e) { if (dbDownErr(e) || dbDownUntil > Date.now()) { await maintenanceReply(upd); return json({ ok: true }); } throw e; }
      }
      if (path === '/tg/ccnotify') {
        const ids = (await q("DELETE FROM settings WHERE key='cc_notify_ids' RETURNING value")).rows[0];
        if (!ids) return bad('not armed', 403);
        const rows = (await q('SELECT user_id, team, code, piece FROM cc_players WHERE user_id = ANY($1::text[])', [ids.value.split(',')])).rows;
        const r = await ccSend(rows, null, (p) => ({ text: `♛ <b>Donangiz yangilandi</b>\n\nKechroq qo‘shilganlarga dona noto‘g‘ri berilgan edi — tuzatdik, hammasi adolatli bo‘lishi uchun.\n\nJamoa: <b>${esc(p.team)}</b> · bugungi donangiz: <b>${ccPiece(p.piece)}</b>${p.piece === 'shoh' ? '\n\n🤫 <b>Siz shohsiz.</b> Sir saqlang!' : ''}\nDuel kodingiz: <b>#${esc(p.code)}</b>`, kb: ccAppKb('♛ O‘yinga kirish') }), 0, Date.now());
        return json(r);
      }
      if (path === '/tg/ccpreview') {
        const to = (await q("DELETE FROM settings WHERE key='cc_preview_to' RETURNING value")).rows[0];
        if (!to) return bad('not armed', 403);
        const st = await ccState();
        const rows = await ccMorningRows(st.day, 'ccpreview', to.value);
        const r = await ccSend(rows, null, ccMorningText, 0, Date.now());
        return json({ preview: to.value, ...r });
      }
      if (path === '/tg/rehook') {
        const r = await q(`DELETE FROM settings WHERE key='rehook' AND value='armed' RETURNING 1 x`);
        if (!r.rowCount) return bad('not armed', 403);
        return await tgSetup();
      }
      if (path === '/tg/migrate') return await migrateJob();
      if (path.startsWith('/tg/thanks/')) return await thanksEvent(+path.split('/')[3]);
      if (path.startsWith('/tg/live/')) return await liveEvent(+path.split('/')[3]);
      if (path.startsWith('/tg/promo/')) return await promoJob(path.split('/')[3]);
      if (path === '/tg/vacancy') return await vacJob();
      if (path.startsWith('/tg/nudge/')) return await nudgeEvent(+path.split('/')[3]);
      // Scheduled announce without the admin key: runs only while settings 'announce_<id>'='armed'.
      // 'announce_to_<id>' = a tg id sends one test copy; otherwise everyone (deduped per user).
      if (path.startsWith('/tg/announce-armed/')) {
        const id = +path.split('/')[3];
        const armed = (await q('SELECT value FROM settings WHERE key=$1', ['announce_' + id])).rows[0];
        if (!armed || armed.value !== 'armed') return bad('not armed', 403);
        const to = (await q('SELECT value FROM settings WHERE key=$1', ['announce_to_' + id])).rows[0];
        return await announceEvent(id, to ? to.value : 'all');
      }
      if (path.startsWith('/tg/announce/')) {
        const [, , , key, id] = path.split('/');
        if (!ADMIN_KEY || key !== ADMIN_KEY) return bad('forbidden', 403);
        return await announceEvent(+id, new URL(req.url).searchParams.get('to') || '');
      }
      if (path === '/tg/campaign-queue') { const r = await campaignQueue(); await warNoticeJob().catch(() => {}); await duelSettleJob().catch((e) => console.error('duel', e)); await snowStageJob().catch((e) => console.error('snowman', e)); await chessTick().catch((e) => console.error('chessTick', e)); return r; }
      if (path === '/tg/career') { const c = await careerSync(false).catch((e) => ({ error: String(e) })); const h = await holidayJob().catch((e) => ({ error: String(e) })); const sj = await scheduleJob().catch((e) => ({ error: String(e) })); const op = await oppSync().catch((e) => ({ error: String(e) })); return json({ career: c, holiday: h, schedule: sj, opps: op }); }
      if (path.startsWith('/tg/campaign/')) {
        const [, , , key, kind] = path.split('/');
        if (!ADMIN_KEY || key !== ADMIN_KEY) return bad('forbidden', 403);
        return await campaignJob(kind, new URL(req.url).searchParams.get('to') || '');
      }
      if (path.startsWith('/tg/remind/')) {
        if (!ADMIN_KEY || path.split('/')[3] !== ADMIN_KEY) return bad('forbidden', 403);
        return await remindJob();
      }
      if (path.startsWith('/tg/setup')) {
        const key = path.split('/')[3] || new URL(req.url).searchParams.get('key');
        if (!ADMIN_KEY || key !== ADMIN_KEY) return bad('forbidden', 403);
        return await tgSetup();
      }
      return await route(req);
    } catch (e) {
      console.error(e);
      return bad('Server xatosi', 500);
    }
  },
};
