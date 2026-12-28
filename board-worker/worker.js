/* 루틴성형 후기·질문 게시판 서버 (Cloudflare Worker: luafit-board)
   Cloudflare에서 연결할 것
   - D1 데이터베이스 바인딩: DB
   - 비밀 값(Secret): ADMIN_PW (루아쌤 관리 비밀번호, 10자 이상), ROOM_CODE (1기 단체방에만 알려 주는 참가 코드)
   비밀 값은 이 파일에 적지 않아요. 표(테이블)는 처음 열릴 때 저절로 만들어져요. */

const ORIGINS = ['https://luafit.kr', 'https://www.luafit.kr'];
const STAGES = ['1주 차', '2주 차', '3주 차', '4주 완주'];
const PAGE = 20;
const MAX_PHOTOS = 3;
const MAX_PHOTO_B64 = 800000; // 약 600KB
const enc = new TextEncoder();
let ready;

class Fail extends Error {
  constructor(status, msg) { super(msg); this.status = status; }
}

const hex = buf => [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
const randomHex = n => hex(crypto.getRandomValues(new Uint8Array(n)));
const sha = async s => hex(await crypto.subtle.digest('SHA-256', enc.encode(s)));

async function same(a, b) {
  const [x, y] = await Promise.all([sha(String(a)), sha(String(b))]);
  let d = 0;
  for (let i = 0; i < x.length; i++) d |= x.charCodeAt(i) ^ y.charCodeAt(i);
  return d === 0;
}

async function hashPw(pw, salt) {
  const key = await crypto.subtle.importKey('raw', enc.encode(pw), 'PBKDF2', false, ['deriveBits']);
  return hex(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: enc.encode(salt), iterations: 10000 }, key, 256));
}

function setup(db) {
  if (!ready) {
    ready = db.batch([
      db.prepare(`CREATE TABLE IF NOT EXISTS posts (
        id INTEGER PRIMARY KEY AUTOINCREMENT, type TEXT NOT NULL, nick TEXT NOT NULL, body TEXT NOT NULL,
        stage TEXT, secret INTEGER NOT NULL DEFAULT 0, promo INTEGER NOT NULL DEFAULT 0, pdf INTEGER NOT NULL DEFAULT 0,
        salt TEXT NOT NULL, pw TEXT NOT NULL, reply TEXT, replied_at INTEGER, created_at INTEGER NOT NULL)`),
      db.prepare('CREATE INDEX IF NOT EXISTS posts_type ON posts (type, id)'),
      db.prepare('CREATE TABLE IF NOT EXISTS photos (key TEXT PRIMARY KEY, post_id INTEGER NOT NULL, data TEXT NOT NULL)'),
      db.prepare('CREATE INDEX IF NOT EXISTS photos_post ON photos (post_id)'),
      db.prepare('CREATE TABLE IF NOT EXISTS hits (k TEXT NOT NULL, at INTEGER NOT NULL)'),
      db.prepare('CREATE INDEX IF NOT EXISTS hits_k ON hits (k, at)')
    ]).catch(e => { ready = null; throw e; });
  }
  return ready;
}

/* 같은 곳에서 너무 자주 누르는 것 막기. 접속 주소는 바꿔 적고 하루 뒤 지워요 */
const who = async (req, what) => what + ':' + (await sha('luafit-board|' + (req.headers.get('CF-Connecting-IP') || '-'))).slice(0, 24);

async function tooMany(db, k, max, ms) {
  const r = await db.prepare('SELECT COUNT(*) AS n FROM hits WHERE k = ? AND at > ?').bind(k, Date.now() - ms).first();
  if (r.n >= max) throw new Fail(429, '잠시 뒤에 다시 해 주세요.');
}

const hit = (db, k) => db.batch([
  db.prepare('INSERT INTO hits (k, at) VALUES (?, ?)').bind(k, Date.now()),
  db.prepare('DELETE FROM hits WHERE at < ?').bind(Date.now() - 864e5)
]);

async function isAdmin(req, env) {
  const m = /^Bearer (.+)$/.exec(req.headers.get('Authorization') || '');
  if (!m) return false;
  if (!env.ADMIN_PW || env.ADMIN_PW.length < 10) throw new Fail(503, '관리 비밀번호가 아직 설정되지 않았어요.');
  const k = await who(req, 'admin');
  await tooMany(env.DB, k, 10, 36e5);
  let given = '';
  try { given = decodeURIComponent(m[1]); } catch (e) { /* 잘못된 값은 틀린 비밀번호로 봐요 */ }
  if (await same(given, env.ADMIN_PW)) return true;
  await hit(env.DB, k);
  throw new Fail(401, '관리 비밀번호가 맞지 않아요.');
}

const text = (v, max) => (typeof v === 'string' ? v : '').replace(/\r\n?/g, '\n').replace(/[\u0000-\u0009\u000b-\u001f\u007f\u202a-\u202e]/g, '').trim().slice(0, max + 1);

async function readJson(req, max) {
  const raw = await req.text();
  if (raw.length > max) throw new Fail(413, '사진 용량이 너무 커요.');
  try {
    const j = JSON.parse(raw);
    if (j && typeof j === 'object') return j;
  } catch (e) { /* 아래에서 알려요 */ }
  throw new Fail(400, '내용을 읽지 못했어요.');
}

function view(p, photos, open, admin) {
  const o = {
    id: p.id, type: p.type, nick: p.nick, stage: p.stage, secret: !!p.secret, at: p.created_at,
    pdf: !!p.pdf, answered: !!p.reply, locked: !open
  };
  if (open) Object.assign(o, { body: p.body, reply: p.reply, photos });
  if (admin) o.promo = !!p.promo;
  return o;
}

async function list(url, db, admin) {
  const type = url.searchParams.get('type') === 'question' ? 'question' : 'review';
  const before = Number(url.searchParams.get('before')) || Number.MAX_SAFE_INTEGER;
  const { results } = await db.prepare('SELECT * FROM posts WHERE type = ? AND id < ? ORDER BY id DESC LIMIT ?').bind(type, before, PAGE + 1).all();
  const rows = results.slice(0, PAGE);
  const photos = {};
  if (rows.length) {
    const ph = await db.prepare(`SELECT key, post_id FROM photos WHERE post_id IN (${rows.map(() => '?').join(',')}) ORDER BY rowid`).bind(...rows.map(r => r.id)).all();
    for (const x of ph.results) (photos[x.post_id] = photos[x.post_id] || []).push(x.key);
  }
  const out = { posts: rows.map(p => view(p, photos[p.id] || [], admin || !p.secret, admin)), more: results.length > PAGE };
  if (admin) {
    const w = await db.prepare("SELECT SUM(type = 'question' AND reply IS NULL) AS q, SUM(type = 'review' AND stage = ? AND pdf = 0) AS r FROM posts").bind(STAGES[3]).first();
    out.waiting = { question: w.q || 0, pdf: w.r || 0 };
  }
  return out;
}

async function create(req, env) {
  const db = env.DB;
  const k = await who(req, 'post');
  await tooMany(db, k, 6, 36e5);
  const j = await readJson(req, MAX_PHOTOS * MAX_PHOTO_B64 + 20000);
  if (j.site) throw new Fail(400, '글을 올리지 못했어요.'); // 사람에게 안 보이는 칸. 자동 글쓰기만 채워요
  const type = j.type === 'review' ? 'review' : 'question';
  const nick = text(j.nick, 12).replace(/\n/g, ' ');
  const body = text(j.body, 2000);
  const pw = typeof j.pw === 'string' ? j.pw : '';
  if (!nick || nick.length > 12) throw new Fail(400, '닉네임을 12자 안으로 적어 주세요.');
  if (/루아|luafit|운영자|관리자/i.test(nick.replace(/\s/g, ''))) throw new Fail(400, '이 닉네임은 쓸 수 없어요.');
  if (body.length < 5) throw new Fail(400, '내용을 5자 이상 적어 주세요.');
  if (body.length > 2000) throw new Fail(400, '내용은 2,000자까지 적을 수 있어요.');
  if (/https?:\/\/|www\./i.test(body)) throw new Fail(400, '링크는 넣을 수 없어요. 링크를 빼고 올려 주세요.');
  if (pw.length < 4 || pw.length > 30) throw new Fail(400, '비밀번호를 4자 이상 적어 주세요.');
  if (j.agree !== true) throw new Fail(400, '안내에 동의해 주세요.');

  let stage = null, photos = [];
  if (type === 'review') {
    if (!env.ROOM_CODE) throw new Fail(503, '참가 코드가 아직 설정되지 않았어요.');
    const c = await who(req, 'code');
    await tooMany(db, c, 10, 36e5);
    if (!await same(text(j.code, 40).toLowerCase(), env.ROOM_CODE.trim().toLowerCase())) {
      await hit(db, c);
      throw new Fail(403, '참가 코드가 맞지 않아요. 단체방 공지를 확인해 주세요.');
    }
    stage = STAGES.includes(j.stage) ? j.stage : null;
    if (!stage) throw new Fail(400, '언제 쓰는 후기인지 골라 주세요.');
    photos = Array.isArray(j.photos) ? j.photos : [];
    if (photos.length > MAX_PHOTOS) throw new Fail(400, '사진은 3장까지 올릴 수 있어요.');
    for (const p of photos) {
      // JPEG는 늘 /9j/ 로 시작해요
      if (typeof p !== 'string' || p.length > MAX_PHOTO_B64 || !p.startsWith('/9j/') || !/^[A-Za-z0-9+/]+={0,2}$/.test(p)) throw new Fail(400, '올릴 수 없는 사진이에요.');
    }
  }
  const salt = randomHex(16);
  await hit(db, k);
  const row = await db.prepare('INSERT INTO posts (type, nick, body, stage, secret, promo, salt, pw, created_at) VALUES (?,?,?,?,?,?,?,?,?) RETURNING *')
    .bind(type, nick, body, stage, type === 'question' && j.secret === true ? 1 : 0, type === 'review' && j.promo === true ? 1 : 0, salt, await hashPw(pw, salt), Date.now()).first();
  const keys = photos.map(() => randomHex(16));
  try {
    if (keys.length) await db.batch(keys.map((key, i) => db.prepare('INSERT INTO photos (key, post_id, data) VALUES (?,?,?)').bind(key, row.id, photos[i])));
  } catch (e) {
    await db.prepare('DELETE FROM posts WHERE id = ?').bind(row.id).run();
    throw e;
  }
  return view(row, keys, true, false);
}

const getPost = async (db, id) => {
  const p = await db.prepare('SELECT * FROM posts WHERE id = ?').bind(id).first();
  if (!p) throw new Fail(404, '지워진 글이에요.');
  return p;
};

async function owner(req, db, p) {
  const k = await who(req, 'pw');
  await tooMany(db, k, 10, 6e5);
  const j = await readJson(req, 2000);
  const pw = typeof j.pw === 'string' ? j.pw.slice(0, 30) : '';
  if (await same(await hashPw(pw, p.salt), p.pw)) return;
  await hit(db, k);
  throw new Fail(403, '비밀번호가 맞지 않아요.');
}

const remove = (db, id) => db.batch([
  db.prepare('DELETE FROM photos WHERE post_id = ?').bind(id),
  db.prepare('DELETE FROM posts WHERE id = ?').bind(id)
]);

const keysOf = async (db, id) => (await db.prepare('SELECT key FROM photos WHERE post_id = ? ORDER BY rowid').bind(id).all()).results.map(x => x.key);

async function photo(db, key) {
  const r = await db.prepare('SELECT data FROM photos WHERE key = ?').bind(key).first();
  if (!r) throw new Fail(404, '사진이 없어요.');
  const bin = atob(r.data), out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return new Response(out, { headers: { 'Content-Type': 'image/jpeg', 'Cache-Control': 'private, max-age=86400', 'X-Content-Type-Options': 'nosniff' } });
}

async function route(req, env) {
  const url = new URL(req.url), db = env.DB, path = url.pathname, m = req.method;
  if (!db) throw new Fail(503, '데이터베이스가 아직 연결되지 않았어요.');
  await setup(db);
  let r;
  if (m === 'GET' && (r = /^\/photo\/([0-9a-f]{32})$/.exec(path))) return photo(db, r[1]);
  if (m === 'GET' && path === '/posts') return list(url, db, await isAdmin(req, env));
  if (m === 'POST' && path === '/posts') return create(req, env);
  if (m === 'POST' && (r = /^\/posts\/(\d+)\/(open|delete)$/.exec(path))) {
    const p = await getPost(db, +r[1]);
    await owner(req, db, p);
    if (r[2] === 'open') return view(p, await keysOf(db, p.id), true, false);
    await remove(db, p.id);
    return { ok: true };
  }
  if (m === 'POST' && (r = /^\/admin\/(\d+)\/(reply|pdf|delete)$/.exec(path))) {
    if (!await isAdmin(req, env)) throw new Fail(401, '관리 비밀번호가 필요해요.');
    const p = await getPost(db, +r[1]);
    if (r[2] === 'delete') { await remove(db, p.id); return { ok: true }; }
    const j = await readJson(req, 20000);
    if (r[2] === 'reply') {
      const t = text(j.reply, 3000).slice(0, 3000);
      await db.prepare('UPDATE posts SET reply = ?, replied_at = ? WHERE id = ?').bind(t || null, t ? Date.now() : null, p.id).run();
    } else {
      await db.prepare('UPDATE posts SET pdf = ? WHERE id = ?').bind(j.pdf ? 1 : 0, p.id).run();
    }
    return view(await getPost(db, p.id), await keysOf(db, p.id), true, true);
  }
  throw new Fail(404, '없는 주소예요.');
}

export default {
  async fetch(req, env) {
    const origin = req.headers.get('Origin');
    const allowed = ORIGINS.concat(env.DEV_ORIGIN || []);
    const cors = {
      'Access-Control-Allow-Origin': allowed.includes(origin) ? origin : ORIGINS[0],
      'Access-Control-Allow-Methods': 'GET, POST',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization',
      'Access-Control-Max-Age': '86400',
      'Vary': 'Origin'
    };
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors });
    let res;
    try {
      if (req.method === 'POST' && !allowed.includes(origin)) throw new Fail(403, '루아핏 홈페이지에서만 쓸 수 있어요.');
      const out = await route(req, env);
      res = out instanceof Response ? out : Response.json(out, { headers: { 'Cache-Control': 'no-store' } });
    } catch (e) {
      if (!(e instanceof Fail)) console.error(e);
      res = Response.json({ error: e instanceof Fail ? e.message : '잠시 문제가 생겼어요. 조금 뒤에 다시 해 주세요.' }, { status: e instanceof Fail ? e.status : 500, headers: { 'Cache-Control': 'no-store' } });
    }
    for (const k in cors) res.headers.set(k, cors[k]);
    return res;
  }
};
