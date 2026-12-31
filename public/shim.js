// 把网页原本用的 claude.use('db' / 'assets' / 'sample') 换成自己的伺服器 + 免费文字辨识 (Tesseract)
(function () {
  let TOKEN = '';
  try { TOKEN = localStorage.getItem('facai_token') || ''; } catch (e) {}
  const api = async (path, opt = {}) => {
    const r = await fetch(path, { ...opt, headers: { ...(opt.headers || {}), 'x-token': TOKEN } });
    if (r.status === 401) { showLogin(); throw new Error('请先登录'); }
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(j.error || ('错误 ' + r.status));
    return j;
  };
  window.__imgUrl = id => '/img/' + encodeURIComponent(id) + (TOKEN ? '?t=' + TOKEN : '');

  /* ---------- login ---------- */
  let loginShown = false;
  function showLogin() {
    if (loginShown) return; loginShown = true;
    const box = document.createElement('div');
    box.style.cssText = 'position:fixed;inset:0;z-index:99;background:#b8f5d0;display:flex;align-items:center;justify-content:center;padding:20px;font:16px Inter,"Noto Sans SC",sans-serif;color:#111';
    box.innerHTML = '<form style="background:#fff;border-radius:18px;padding:24px;width:100%;max-width:360px"><h2 style="margin:0 0 12px;font-size:26px">发财对奖簿</h2><label for="pw">密码</label><input id="pw" type="password" autocomplete="current-password" style="width:100%;min-height:44px;border:1px solid #ccc;border-radius:10px;padding:10px;font-size:16px;margin:6px 0 12px"><button style="width:100%;min-height:44px;border-radius:12px;border:0;background:#111;color:#fff;font-weight:600;font-size:16px">登录</button><p id="pwMsg" style="color:#b3261e;font-size:14px;margin:8px 0 0"></p></form>';
    document.body.appendChild(box);
    box.querySelector('form').onsubmit = async e => {
      e.preventDefault();
      const r = await fetch('/api/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password: box.querySelector('#pw').value }) });
      const j = await r.json().catch(() => ({}));
      if (!r.ok) { box.querySelector('#pwMsg').textContent = j.error || '登录失败'; return; }
      TOKEN = j.token || ''; try { localStorage.setItem('facai_token', TOKEN); } catch (e) {}
      location.reload();
    };
    setTimeout(() => box.querySelector('#pw').focus(), 50);
  }

  /* ---------- db shim with polling ---------- */
  const state = { tickets: [], results: {}, settings: {} };
  const subs = { tickets: [], results: [], rates: [] };
  const snapDocs = arr => ({ docs: arr.map(d => { const { id, ...rest } = d; return { id, data: () => rest }; }), metadata: { fromCache: false } });
  const notify = () => {
    subs.tickets.forEach(cb => cb(snapDocs(state.tickets)));
    subs.results.forEach(cb => cb(snapDocs(Object.entries(state.results).map(([id, d]) => ({ id, ...d })))));
    const r = state.settings.rates; subs.rates.forEach(cb => cb({ exists: !!r, data: () => r || {} }));
  };
  let loaded = null;
  async function refresh() {
    const j = await api('/api/all');
    state.tickets = j.tickets || []; state.results = j.results || {}; state.settings = j.settings || {};
    notify();
  }
  const ensure = () => (loaded = loaded || refresh());
  setInterval(() => { if (document.visibilityState === 'visible') refresh().catch(() => {}); }, 20000);
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') refresh().catch(() => {}); });

  function doc(p) {
    const [coll, id] = p.split('/');
    const local = data => {
      if (coll === 'tickets') { const i = state.tickets.findIndex(t => t.id === id); if (data === null) { if (i >= 0) state.tickets.splice(i, 1); } else if (i >= 0) state.tickets[i] = { id, ...data }; else state.tickets.push({ id, ...data }); }
      else if (coll === 'results') { if (data === null) delete state.results[id]; else state.results[id] = data; }
      else if (coll === 'settings') { if (data === null) delete state.settings[id]; else state.settings[id] = data; }
      notify();
    };
    const url = '/api/' + coll + '/' + encodeURIComponent(id);
    return {
      async set(data) { await api(url, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) }); local(data); },
      async update(data) { const cur = coll === 'tickets' ? (state.tickets.find(t => t.id === id) || {}) : (state[coll] || {})[id] || {}; const { id: _, ...rest } = cur; const nd = { ...rest, ...data }; await this.set(nd); },
      async delete() { await api(url, { method: 'DELETE' }); local(null); },
      onSnapshot(cb) { if (p === 'settings/rates') subs.rates.push(cb); ensure().then(() => cb({ exists: !!state.settings.rates, data: () => state.settings.rates || {} })).catch(() => {}); return () => {}; },
    };
  }
  const db = {
    doc,
    collection(name) {
      return { onSnapshot(cb, err) { (subs[name] = subs[name] || []).push(cb);
        ensure().then(() => cb(name === 'tickets' ? snapDocs(state.tickets) : snapDocs(Object.entries(state.results).map(([id, d]) => ({ id, ...d }))))).catch(e => err && err(e)); return () => {}; } };
    },
  };

  /* ---------- images ---------- */
  const assets = {
    async upload(blob) { const j = await api('/api/images', { method: 'POST', headers: { 'content-type': blob.type || 'image/jpeg' }, body: blob }); return { id: j.id, url: window.__imgUrl(j.id) }; },
  };

  /* ---------- free OCR with Tesseract.js ---------- */
  function loadScript(src) { return new Promise((ok, bad) => { const s = document.createElement('script'); s.src = src; s.onload = ok; s.onerror = () => bad(new Error('载入文字辨识失败，请检查网络')); document.head.appendChild(s); }); }
  // two OCR workers so two screenshots are read at the same time
  const pool = [], waiters = [];
  let poolP = null;
  function loadPool() {
    if (!poolP) poolP = (async () => {
      if (!window.Tesseract) await loadScript('https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/tesseract.min.js');
      const n = Math.min(2, Math.max(1, (navigator.hardwareConcurrency || 2) >> 1));
      for (let i = 0; i < n; i++) {
        const slot = { busy: false, cb: null };
        slot.w = await Tesseract.createWorker('eng', 1, { logger: m => { if (slot.cb && m.status === 'recognizing text') slot.cb(m.progress); } });
        await slot.w.setParameters({ tessedit_char_whitelist: '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz=()[]/*.:+- ', preserve_interword_spaces: '1' });
        pool.push(slot);
      }
    })();
    return poolP;
  }
  async function acquire() { await loadPool(); const free = pool.find(x => !x.busy); if (free) { free.busy = true; return free; } return new Promise(r => waiters.push(r)); }
  function release(slot) { slot.cb = null; const nx = waiters.shift(); if (nx) nx(slot); else slot.busy = false; }
  // preprocessing variants; mode: 'soft' contrast stretch, 'otsu' black/white, 'none' grey only
  async function prep(blob, v = {}) {
    try {
      const bm = await createImageBitmap(blob);
      let k = bm.width < 800 ? Math.min(2, 1000 / bm.width) : bm.width > 1300 ? 1300 / bm.width : 1;
      if (v.scale) k *= v.scale;
      const c = document.createElement('canvas'); c.width = Math.round(bm.width * k); c.height = Math.round(bm.height * k);
      const x = c.getContext('2d'); x.imageSmoothingQuality = 'high'; x.drawImage(bm, 0, 0, c.width, c.height);
      const im = x.getImageData(0, 0, c.width, c.height), d = im.data, n = d.length / 4;
      const g = new Uint8ClampedArray(n);
      for (let i = 0; i < n; i++) g[i] = 0.299 * d[i * 4] + 0.587 * d[i * 4 + 1] + 0.114 * d[i * 4 + 2];
      let th = 128;
      if (v.mode === 'otsu') { const h = new Array(256).fill(0); for (let i = 0; i < n; i++) h[g[i]]++; let sum = 0; for (let i = 0; i < 256; i++) sum += i * h[i];
        let sB = 0, wB = 0, best = 0; for (let t = 0; t < 256; t++) { wB += h[t]; if (!wB) continue; const wF = n - wB; if (!wF) break; sB += t * h[t]; const mB = sB / wB, mF = (sum - sB) / wF, between = wB * wF * (mB - mF) * (mB - mF); if (between > best) { best = between; th = t; } } }
      for (let i = 0; i < n; i++) { let y = g[i];
        if (v.mode === 'otsu') y = y > th ? 255 : 0;
        else if (v.mode !== 'none') y = y > 170 ? 255 : y < 90 ? 0 : (y - 90) * 3.19;
        d[i * 4] = d[i * 4 + 1] = d[i * 4 + 2] = y; }
      x.putImageData(im, 0, 0);
      return await new Promise(r => c.toBlob(b => r(b || blob), 'image/png'));
    } catch (e) { return blob; }
  }
  const DIG = { O: '0', o: '0', D: '0', Q: '0', I: '1', l: '1', i: '1', '|': '1', Z: '2', z: '2', S: '5', s: '5', B: '8', G: '6', b: '6', T: '7', g: '9', q: '9' };
  const toDig = s => s.replace(/[OoDQIli|ZzSsBGbTgq]/g, ch => DIG[ch]);
  function fixOCR(text) {
    const out = [];
    for (let ln of text.split(/\r?\n/)) {
      ln = ln.replace(/[—–]/g, '-').replace(/\s+/g, ' ').trim();
      if (!ln) continue;
      let m;
      // company line like *MPTHE (star often read as # % x +)
      if ((m = ln.match(/^[*#%x+'"]?\s*([MPKTSBWHE]{1,9})$/))) { out.push('*' + m[1]); continue; }
      if ((m = ln.match(/^[*#%+]\s*([A-Za-z0-9]{1,9})$/))) { const fx = m[1].toUpperCase().replace(/F/g, 'E').replace(/R/g, 'P').replace(/8/g, 'B').replace(/X/g, 'K').replace(/N/g, 'M'); if (/^[MPKTSBWHE]+$/.test(fx)) { out.push('*' + fx); continue; } }
      if ((m = ln.match(/^([MPKTSBWHE]{1,9})\s*\*\s*\w*$/))) { out.push(ln); continue; } // mw style "MPTHE * BSSACA"
      // GT line
      if ((m = ln.match(/^[G6C]\s*[T7]\s*[=\-:]\s*([0-9OoIlS.,]+)/))) { out.push('GT=' + toDig(m[1])); continue; }
      // date line 30/12
      if ((m = ln.match(/^([0-9OoIlSZ]{1,2})\s*[/1lI]\s*([0-9OoIlS]{1,2})$/)) && ln.includes('/')) { out.push(toDig(m[1]) + '/' + toDig(m[2])); continue; }
      // bet line  NNNN=amounts
      // "=" is often read as "-", "~", ":" or dropped (e.g. "7831 2B"), so accept those when an amount follows
      if ((m = ln.match(/^([\[(]?)\s*([0-9OoDQIli|ZzSsBGbTgq]{4})\s*([\])]?)\s*(?:[=:~\-—]|\s)\s*(.+)$/)) &&
          (/[=:]/.test(ln) || /^(\d+(?:\.\d+)?\s*[BSA8]|[BS]\s*\d)/i.test(m[4]))) {
        let num = toDig(m[2]), rest = m[4];
        rest = rest.replace(/\(\s*[iIl1|]\s*[B8]\s*[o0O]\s*[xX]\s*\)/g, ' \u0001')
                   .replace(/\(\s*[B8]\s*[o0O]\s*[xX]\s*\)/g, ' \u0002')
                   .replace(/(\d)\s*[B8](?=\s|$|\(|-|\d+(?:\.\d+)?\s*[S5A])/g, (x, d) => d + 'B')
                   .replace(/(\d)\s*[S5](?=\s|$|\(|-)/g, (x, d) => d + 'S')
                   .replace(/(\d)\s*A\s*[1lI]/g, (x, d) => d + 'A1');
        // "128 (IBox)" with no letter at all is almost always "12B (IBox)"
        if (!/[BSA]/.test(rest.replace(/[\u0001\u0002]/g, ''))) rest = rest.replace(/^(\d+(?:\.\d+)?)8(?=\s|$)/, '$1B');
        rest = rest.replace(/\u0001/g, '(IBox)').replace(/\u0002/g, '(Box)');
        out.push(m[1] + num + m[3] + '=' + rest.replace(/\s+/g, ' ').trim());
        continue;
      }
      out.push(ln);
    }
    return out.join('\n');
  }
  window.__fixOCR = fixOCR;
  // Accuracy first: read the screenshot several ways and keep the reading whose total matches the ticket's GT.
  const VARIANTS = [
    { mode: 'soft', psm: '3' },
    { mode: 'otsu', psm: '6' },
    { mode: 'soft', psm: '6', scale: 1.5 },
    { mode: 'none', psm: '4' },
    { mode: 'otsu', psm: '4', scale: 1.8 },
  ];
  async function sample(prompt, opts = {}) {
    if (!opts.images || !opts.images.length) throw new Error('这个版本只用来读截图');
    const slot = await acquire();
    let best = null;
    try {
      for (let vi = 0; vi < VARIANTS.length; vi++) {
        const v = VARIANTS[vi];
        const img = await prep(opts.images[0], v);
        await slot.w.setParameters({ tessedit_pageseg_mode: v.psm });
        slot.cb = p => opts.onText && opts.onText({ text: 'x'.repeat(Math.round(((vi + p) / VARIANTS.length) * 400)), delta: '' });
        const { data } = await slot.w.recognize(img);
        const text = fixOCR(data.text || '');
        const sc = window.__ocrScore ? window.__ocrScore(text) : { ok: true, score: 0 };
        if (!best || sc.score > best.sc.score) best = { text, sc };
        if (sc.ok) break;                       // total matches GT: good enough
      }
      return { text: best.text, truncated: false, matched: best.sc.ok };
    } finally { release(slot); }
  }
  loadPool().catch(() => {}); // start downloading the OCR engine as soon as the page opens
  sample.limits = async () => ({ images: true, webSearch: true });
  sample.json = async () => { throw new Error('not used'); };

  window.__fetchResults = (date, codes) => api('/api/fetch-results?date=' + date + '&codes=' + codes.join(''));

  window.claude = {
    use: async name => {
      if (name === 'db') { try { await ensure(); } catch (e) { if (/登录/.test(e.message)) return new Promise(() => {}); } return db; }
      if (name === 'assets') return assets;
      if (name === 'sample') return sample;
      return null;
    },
  };
  fetch('/api/ping', { headers: { 'x-token': TOKEN } }).then(r => r.json()).then(j => { if (j.auth && !j.ok) showLogin(); }).catch(() => {});
})();
