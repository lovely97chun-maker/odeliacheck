// 发财对奖簿 — Render 版本
// 只用 Node 自带的模块，加上 pg（Render 上的 Postgres）。没有设定 DATABASE_URL 时，资料存在 data/ 文件夹（本机测试用）。
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PORT = process.env.PORT || 3000;
process.on('unhandledRejection', e => console.error('unhandled', e && e.message || e));
const PASSWORD = process.env.APP_PASSWORD || '';
const SECRET = process.env.APP_SECRET || crypto.createHash('sha256').update('facai:' + PASSWORD).digest('hex');
const PUBLIC = path.join(__dirname, 'public');

/* ---------------- storage ---------------- */
let store;
if (process.env.DATABASE_URL) {
  const { Pool } = require('pg');
  const pool = new Pool({
    connectionString: process.env.DATABASE_URL,
    // Render 的 Internal URL（主机名没有点，例如 dpg-xxxx-a）不用 SSL；External URL（.render.com）要 SSL
    ssl: (() => { try { const h = new URL(process.env.DATABASE_URL).hostname; return h.includes('.') && !/^(localhost|127\.0\.0\.1)$/.test(h) ? { rejectUnauthorized: false } : false; } catch (e) { return false; } })(),
  });
  pool.on('error', e => console.error('pg pool error', e.message));
  const ready = pool.query(`
    create table if not exists facai_kv (coll text not null, id text not null, data jsonb not null, updated timestamptz default now(), primary key (coll, id));
    create table if not exists facai_images (id text primary key, mime text not null, bytes bytea not null, created timestamptz default now());
  `);
  ready.then(() => console.log('database ready')).catch(e => console.error('DATABASE ERROR — 请检查 DATABASE_URL:', e.message));
  store = {
    async list(coll) { await ready; const r = await pool.query('select id, data from facai_kv where coll=$1', [coll]); return r.rows.map(x => ({ id: x.id, ...x.data })); },
    async get(coll, id) { await ready; const r = await pool.query('select data from facai_kv where coll=$1 and id=$2', [coll, id]); return r.rows[0] ? r.rows[0].data : null; },
    async set(coll, id, data) { await ready; await pool.query('insert into facai_kv (coll,id,data) values ($1,$2,$3) on conflict (coll,id) do update set data=excluded.data, updated=now()', [coll, id, data]); },
    async del(coll, id) { await ready; await pool.query('delete from facai_kv where coll=$1 and id=$2', [coll, id]); },
    async putImage(id, mime, bytes) { await ready; await pool.query('insert into facai_images (id,mime,bytes) values ($1,$2,$3) on conflict (id) do nothing', [id, mime, bytes]); },
    async getImage(id) { await ready; const r = await pool.query('select mime, bytes from facai_images where id=$1', [id]); return r.rows[0] || null; },
  };
} else {
  const dir = path.join(__dirname, 'data');
  fs.mkdirSync(path.join(dir, 'img'), { recursive: true });
  const file = path.join(dir, 'db.json');
  let mem = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {};
  const save = () => fs.writeFileSync(file, JSON.stringify(mem));
  const safe = id => String(id).replace(/[^\w.-]/g, '_');
  store = {
    async list(coll) { return Object.entries(mem[coll] || {}).map(([id, d]) => ({ id, ...d })); },
    async get(coll, id) { return (mem[coll] || {})[id] || null; },
    async set(coll, id, data) { (mem[coll] = mem[coll] || {})[id] = data; save(); },
    async del(coll, id) { if (mem[coll]) delete mem[coll][id]; save(); },
    async putImage(id, mime, bytes) { fs.writeFileSync(path.join(dir, 'img', safe(id)), bytes); fs.writeFileSync(path.join(dir, 'img', safe(id) + '.mime'), mime); },
    async getImage(id) { const p = path.join(dir, 'img', safe(id)); if (!fs.existsSync(p)) return null; return { mime: fs.readFileSync(p + '.mime', 'utf8'), bytes: fs.readFileSync(p) }; },
  };
}

/* ---------------- first start: import old data from seed/data.json ---------------- */
(async () => {
  try {
    const f = path.join(__dirname, 'seed', 'data.json');
    if (!fs.existsSync(f)) return;
    if ((await store.list('tickets')).length || (await store.get('settings', 'rates'))) return;
    const seed = JSON.parse(fs.readFileSync(f, 'utf8'));
    for (const coll of ['tickets', 'results', 'settings']) for (const [id, d] of Object.entries(seed[coll] || {})) await store.set(coll, id, d);
    console.log('imported seed data');
  } catch (e) { console.error('seed import failed', e); }
})();

/* ---------------- auth ---------------- */
const token = () => crypto.createHmac('sha256', SECRET).update('facai-ok').digest('hex').slice(0, 40);
function authed(req, url) {
  if (!PASSWORD) return true;
  const t = req.headers['x-token'] || url.searchParams.get('t') || '';
  const a = Buffer.from(String(t)), b = Buffer.from(token());
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/* ---------------- results scraper (best effort) ---------------- */
const NAMES = {
  M: [/magnum\s*4d/i, /万能/],
  P: [/da\s*ma\s*cai/i, /damacai/i, /大马彩/],
  T: [/sports?\s*toto\s*4d/i, /多多/],
  S: [/singapore\s*4d/i, /新加坡/],
  B: [/sabah\s*88/i, /lotto\s*88/i],
  K: [/sandakan/i, /\bstc\s*4d/i],
  W: [/cash\s*sweep/i],
  H: [/grand\s*dragon/i, /gd\s*lotto/i, /豪龙/],
  E: [/9\s*lotto/i, /nine\s*lotto/i, /九乐/],
};
function htmlToText(h) {
  return h.replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ');
}
function extract(text, codes) {
  // every place a company name appears (menus too), in page order
  const hits = [];
  for (const [c, res] of Object.entries(NAMES)) for (const re of res) {
    const g = new RegExp(re.source, re.flags.includes('g') ? re.flags : re.flags + 'g');
    let m; while ((m = g.exec(text))) hits.push({ c, at: m.index, end: m.index + m[0].length });
  }
  hits.sort((a, b) => a.at - b.at);
  const clean = seg => seg.replace(/\d{1,4}\s*\/\s*\d{1,4}(\s*\/\s*\d{2,4})?/g, ' ')
    .replace(/\d{1,3}(,\d{3})+(\.\d+)?/g, ' ').replace(/\b\d{5,}\b/g, ' ');
  const out = {};
  hits.forEach((h, i) => {
    if (!codes.includes(h.c) || out[h.c]) return;
    let j = i + 1; while (j < hits.length && hits[j].c === h.c) j++;   // "Grand Dragon Grand Dragon" counts as one
    const seg = text.slice(h.end, j < hits.length ? hits[j].at : h.end + 3000);
    if (!/1st|prize|首|頭|头/i.test(seg)) return;                       // skip menu links
    const nums = clean(seg).match(/(?<![\d.])\d{4}(?![\d.])/g) || [];
    if (nums.length >= 23) out[h.c] = { t: nums.slice(0, 3), s: nums.slice(3, 13), c: nums.slice(13, 23) };
  });
  return out;
}
async function fetchResults(date, codes) {
  const [y, mo, d] = date.split('-');
  const urls = [`https://4d13.live/en/past-results-history/${d}-${mo}-${y}`];
  for (const u of urls) {
    try {
      const r = await fetch(u, { headers: { 'user-agent': 'Mozilla/5.0 (facai-4d)' } });
      if (!r.ok) continue;
      const res = extract(htmlToText(await r.text()), codes);
      if (Object.keys(res).length) return { results: res, sources: [u] };
    } catch (e) { /* try next */ }
  }
  return { results: {}, sources: [] };
}

/* ---------------- http ---------------- */
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.svg': 'image/svg+xml', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.ico': 'image/x-icon' };
const send = (res, code, obj, type = 'application/json') => { res.writeHead(code, { 'content-type': type, 'cache-control': 'no-store' }); res.end(type === 'application/json' ? JSON.stringify(obj) : obj); };
const body = (req, limit = 15e6) => new Promise((ok, bad) => { const ch = []; let n = 0; req.on('data', c => { n += c.length; if (n > limit) { bad(new Error('too big')); req.destroy(); } else ch.push(c); }); req.on('end', () => ok(Buffer.concat(ch))); req.on('error', bad); });
const json = async req => { const b = await body(req, 2e6); return b.length ? JSON.parse(b.toString('utf8')) : {}; };
const okId = s => /^[\w.-]{1,80}$/.test(s);

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x');
  const p = url.pathname;
  try {
    if (p === '/api/login' && req.method === 'POST') {
      const { password } = await json(req);
      if (!PASSWORD || password === PASSWORD) return send(res, 200, { token: PASSWORD ? token() : '' });
      return send(res, 401, { error: '密码不对' });
    }
    if (p === '/api/ping') return send(res, 200, { auth: !!PASSWORD, ok: authed(req, url) });
    if (p.startsWith('/api/') || p.startsWith('/img/')) {
      if (!authed(req, url)) return send(res, 401, { error: '请先登录' });
    }
    if (p === '/api/all' && req.method === 'GET') {
      const [tickets, results, settings] = await Promise.all([store.list('tickets'), store.list('results'), store.list('settings')]);
      const r = {}; results.forEach(({ id, ...d }) => r[id] = d);
      const s = {}; settings.forEach(({ id, ...d }) => s[id] = d);
      return send(res, 200, { tickets, results: r, settings: s });
    }
    let m;
    if ((m = p.match(/^\/api\/(tickets|results|settings)\/([^/]+)$/))) {
      const coll = m[1], id = decodeURIComponent(m[2]);
      if (!okId(id)) return send(res, 400, { error: 'bad id' });
      if (req.method === 'PUT') { await store.set(coll, id, await json(req)); return send(res, 200, { ok: true }); }
      if (req.method === 'DELETE') { await store.del(coll, id); return send(res, 200, { ok: true }); }
      if (req.method === 'GET') return send(res, 200, await store.get(coll, id));
    }
    if (p === '/api/images' && req.method === 'POST') {
      const mime = String(req.headers['content-type'] || '');
      if (!/^image\/(jpeg|png|webp|gif)$/.test(mime)) return send(res, 400, { error: '只收图片' });
      const bytes = await body(req);
      const id = crypto.randomBytes(9).toString('hex');
      await store.putImage(id, mime, bytes);
      return send(res, 200, { id });
    }
    if ((m = p.match(/^\/img\/([\w-]+)$/))) {
      const im = await store.getImage(m[1]);
      if (!im) return send(res, 404, { error: 'not found' });
      res.writeHead(200, { 'content-type': im.mime, 'cache-control': 'private, max-age=31536000' });
      return res.end(im.bytes);
    }
    if (p === '/api/fetch-results') {
      const date = url.searchParams.get('date') || '';
      const codes = (url.searchParams.get('codes') || '').replace(/[^MPTSBKWHE]/g, '').split('');
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || !codes.length) return send(res, 400, { error: 'bad request' });
      return send(res, 200, await fetchResults(date, codes));
    }
    // static files
    let f = path.normalize(path.join(PUBLIC, p === '/' ? 'index.html' : p));
    if (!f.startsWith(PUBLIC)) return send(res, 403, 'no', 'text/plain');
    if (!fs.existsSync(f) || fs.statSync(f).isDirectory()) f = path.join(PUBLIC, 'index.html');
    res.writeHead(200, { 'content-type': MIME[path.extname(f)] || 'application/octet-stream', 'cache-control': 'no-cache' });
    fs.createReadStream(f).pipe(res);
  } catch (e) {
    console.error(e);
    send(res, 500, { error: String(e.message || e) });
  }
});
if (require.main === module) server.listen(PORT, () => console.log('发财对奖簿 running on', PORT, process.env.DATABASE_URL ? '(postgres)' : '(file storage)'));

module.exports = { extract, htmlToText };
