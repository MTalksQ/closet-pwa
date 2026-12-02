/* Digital Closet — Phase 0 app shell
 * Talks to the Apps Script web app. Saves locally first, uploads in the
 * background, and caches thumbnails on the phone.
 */
'use strict';

const $ = (sel) => document.querySelector(sel);
const CFG_KEY = 'closet.config';
const ITEMS_KEY = 'closet.items';
const SETTINGS_KEY = 'closet.settings';

const DEFAULT_SETTINGS = {
  categories: ['Tops', 'Sweaters', 'Bottoms', 'Dresses', 'Outerwear', 'Suits & Blazers',
    'Activewear', 'Sleepwear & Loungewear', 'Shoes', 'Bags', 'Accessories'],
  colors: [], removalReasons: [],
};

const state = {
  config: readJSON(CFG_KEY, null),
  items: readJSON(ITEMS_KEY, []),
  settings: readJSON(SETTINGS_KEY, DEFAULT_SETTINGS),
  photo: null, // { tile, original } as {mime, base64}
  syncing: false,
};

function readJSON(key, fallback) {
  try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch { return fallback; }
}
function writeJSON(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch {}
}

// ---------- IndexedDB: image cache + upload queue ----------

const db = (() => {
  let p;
  const open = () => p || (p = new Promise((resolve, reject) => {
    const req = indexedDB.open('closet', 1);
    req.onupgradeneeded = () => {
      req.result.createObjectStore('images');
      req.result.createObjectStore('queue', { keyPath: 'item.item_id' });
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  }));
  const run = (store, mode, fn) => open().then(d => new Promise((resolve, reject) => {
    const tx = d.transaction(store, mode);
    const r = fn(tx.objectStore(store));
    tx.oncomplete = () => resolve(r && r.result);
    tx.onerror = () => reject(tx.error);
  }));
  return {
    get: (s, k) => run(s, 'readonly', st => st.get(k)),
    put: (s, v, k) => run(s, 'readwrite', st => k === undefined ? st.put(v) : st.put(v, k)),
    del: (s, k) => run(s, 'readwrite', st => st.delete(k)),
    all: (s) => run(s, 'readonly', st => st.getAll()),
  };
})();

// ---------- API ----------

async function api(action, body = {}) {
  if (!state.config) throw new Error('Add your Apps Script URL in Settings.');
  // Sent as text/plain so the browser skips the CORS preflight Apps Script can't answer.
  const res = await fetch(state.config.url, {
    method: 'POST',
    body: JSON.stringify({ action, passphrase: state.config.passphrase, ...body }),
  });
  const data = await res.json();
  if (!data.ok) throw new Error(data.error || 'Request failed');
  return data;
}

// ---------- images ----------

function loadImage(file) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
    img.onerror = reject;
    img.src = url;
  });
}

function toJpeg(img, maxSide, quality = 0.85) {
  const scale = Math.min(1, maxSide / Math.max(img.naturalWidth, img.naturalHeight));
  const c = document.createElement('canvas');
  c.width = Math.round(img.naturalWidth * scale);
  c.height = Math.round(img.naturalHeight * scale);
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, c.width, c.height);
  ctx.drawImage(img, 0, 0, c.width, c.height);
  const dataUrl = c.toDataURL('image/jpeg', quality);
  return { mime: 'image/jpeg', base64: dataUrl.split(',')[1] };
}

// Phase 0: tile is a centered square crop on white.
// Phase 1 replaces this with on-device background removal + auto-trim.
function toTile(img, side = 800) {
  const c = document.createElement('canvas');
  c.width = c.height = side;
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, side, side);
  const pad = side * 0.06;
  const scale = Math.min((side - 2 * pad) / img.naturalWidth, (side - 2 * pad) / img.naturalHeight);
  const w = img.naturalWidth * scale, h = img.naturalHeight * scale;
  ctx.drawImage(img, (side - w) / 2, (side - h) / 2, w, h);
  return { mime: 'image/jpeg', base64: c.toDataURL('image/jpeg', 0.85).split(',')[1] };
}

const dataUrl = (img) => `data:${img.mime};base64,${img.base64}`;

async function tileSrc(item) {
  if (item._localTile) return dataUrl(item._localTile);
  if (!item.tile_file_id) return null;
  const cached = await db.get('images', item.tile_file_id);
  if (cached) return dataUrl(cached);
  const { image } = await api('image', { file_id: item.tile_file_id });
  await db.put('images', image, item.tile_file_id);
  return dataUrl(image);
}

// ---------- board ----------

async function renderBoard() {
  const board = $('#board');
  board.innerHTML = '';
  const queued = await db.all('queue');
  const all = [
    ...state.items,
    ...queued.map(q => ({ ...q.item, _localTile: q.tile, _pending: true })),
  ];
  $('#board-empty').hidden = all.length > 0;

  const cats = [...state.settings.categories];
  all.forEach(it => { if (it.category && !cats.includes(it.category)) cats.push(it.category); });

  for (const cat of cats) {
    const list = all.filter(it => it.category === cat);
    if (!list.length) continue;
    const col = document.createElement('div');
    col.className = 'col';
    col.innerHTML = `<h3>${esc(cat)} <span>${list.length}</span></h3>`;
    for (const it of list) {
      const tile = document.createElement('button');
      tile.className = 'tile' + (it._pending ? ' pending' : '');
      tile.setAttribute('aria-label', [it.color_primary, it.brand, it.category].filter(Boolean).join(' '));
      tile.onclick = () => toast([it.brand, it.color_primary, it.size].filter(Boolean).join(' · ') || it.category);
      col.appendChild(tile);
      tileSrc(it).then(src => {
        if (src) tile.innerHTML = `<img src="${src}" alt="">`;
      }).catch(() => {});
    }
    board.appendChild(col);
  }
}

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// ---------- sync ----------

function setSync(text) { $('#sync').textContent = text; }

async function refresh() {
  if (!state.config) return;
  try {
    setSync('Syncing…');
    const [{ settings }, { items }] = await Promise.all([api('settings'), api('list')]);
    if (settings.categories.length) state.settings = settings;
    state.items = items;
    writeJSON(SETTINGS_KEY, state.settings);
    writeJSON(ITEMS_KEY, state.items);
    fillPickers();
    setSync('Up to date');
  } catch (e) {
    setSync(navigator.onLine ? 'Sync error' : 'Offline');
  }
  renderBoard();
}

async function flushQueue() {
  if (state.syncing || !state.config || !navigator.onLine) return;
  state.syncing = true;
  try {
    const queued = await db.all('queue');
    for (const q of queued) {
      setSync(`Uploading ${queued.indexOf(q) + 1} of ${queued.length}…`);
      const { item } = await api('add', { item: q.item, tile: q.tile, original: q.original });
      if (item.tile_file_id) await db.put('images', q.tile, item.tile_file_id);
      await db.del('queue', q.item.item_id);
      state.items.push(item);
      writeJSON(ITEMS_KEY, state.items);
    }
    if (queued.length) setSync('Up to date');
  } catch (e) {
    setSync('Will retry upload');
  } finally {
    state.syncing = false;
    renderBoard();
  }
}

// ---------- add item ----------

function fillPickers() {
  const cat = $('#add-form [name=category]');
  const color = $('#add-form [name=color_primary]');
  const prevCat = cat.value, prevColor = color.value;
  cat.innerHTML = state.settings.categories.map(c => `<option>${esc(c)}</option>`).join('');
  color.innerHTML = '<option value=""></option>' + state.settings.colors.map(c => `<option>${esc(c)}</option>`).join('');
  if (prevCat) cat.value = prevCat;
  if (prevColor) color.value = prevColor;
}

$('#photo-input').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  $('#photo-hint').textContent = 'Processing…';
  try {
    const img = await loadImage(file);
    state.photo = { tile: toTile(img), original: toJpeg(img, 1600) };
    $('#photo-preview').src = dataUrl(state.photo.tile);
    $('#photo-preview').hidden = false;
    $('#photo-hint').hidden = true;
  } catch {
    $('#photo-hint').textContent = 'Could not read that photo. Try again.';
  }
});

$('#add-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const fields = Object.fromEntries(new FormData(e.target).entries());
  if (fields.price_paid) fields.price_paid = Number(String(fields.price_paid).replace(/[^0-9.]/g, '')) || '';
  const item = { item_id: crypto.randomUUID(), ...fields };
  await db.put('queue', { item, tile: state.photo?.tile || null, original: state.photo?.original || null });

  // reset form, keep the category for fast entry of similar items
  const keepCat = fields.category;
  e.target.reset();
  $('#add-form [name=category]').value = keepCat;
  state.photo = null;
  $('#photo-preview').hidden = true;
  $('#photo-hint').hidden = false;
  $('#photo-hint').textContent = 'Tap to take a photo';
  $('#photo-input').value = '';

  toast('Saved. Uploading in the background.');
  show('board');
  flushQueue();
});

// ---------- settings ----------

$('#settings-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = Object.fromEntries(new FormData(e.target).entries());
  state.config = { url: f.url.trim(), passphrase: f.passphrase };
  const status = $('#settings-status');
  status.textContent = 'Testing…';
  try {
    await api('ping');
    writeJSON(CFG_KEY, state.config);
    status.textContent = 'Connected. Your closet is linked to Google Sheets.';
    await refresh();
    flushQueue();
  } catch (err) {
    status.textContent = 'Could not connect: ' + err.message;
  }
});

// ---------- navigation + toast ----------

function show(view) {
  document.querySelectorAll('.view').forEach(v => { v.hidden = v.id !== 'view-' + view; });
  document.querySelectorAll('.tabbar button').forEach(b => b.classList.toggle('active', b.dataset.view === view));
  window.scrollTo(0, 0);
}
document.querySelectorAll('.tabbar button').forEach(b => b.addEventListener('click', () => show(b.dataset.view)));

let toastTimer;
function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, 2500);
}

// ---------- start ----------

window.addEventListener('online', flushQueue);
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});

fillPickers();
if (state.config) {
  $('#settings-form [name=url]').value = state.config.url;
  renderBoard();
  refresh().then(flushQueue);
} else {
  show('settings');
  $('#settings-status').textContent = 'Paste your Apps Script URL and passphrase to connect.';
}
