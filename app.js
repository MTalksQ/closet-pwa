/* Digital Closet — Phase 1 (step 1: background cut-out, brand + size pickers)
 * Talks to the Apps Script web app. Saves locally first, uploads in the
 * background, and caches thumbnails on the phone.
 */
'use strict';

const $ = (sel) => document.querySelector(sel);
const CFG_KEY = 'closet.config';
const ITEMS_KEY = 'closet.items';
const SETTINGS_KEY = 'closet.settings';
const OPTS_KEY = 'closet.options';
const SIZES = ['XS', 'S', 'M', 'L', 'XL'];
const NEW = '__new__';
const BG_LIB = 'https://cdn.jsdelivr.net/npm/@imgly/background-removal@1.7.0/+esm';
const BG_CONFIG = { model: 'isnet_quint8', output: { format: 'image/png' } };

const DEFAULT_SETTINGS = {
  categories: ['Tops', 'Sweaters', 'Bottoms', 'Dresses', 'Outerwear', 'Suits & Blazers',
    'Activewear', 'Sleepwear & Loungewear', 'Shoes', 'Bags', 'Accessories'],
  colors: [], removalReasons: [],
};

const state = {
  config: readJSON(CFG_KEY, null),
  items: readJSON(ITEMS_KEY, []),
  settings: readJSON(SETTINGS_KEY, DEFAULT_SETTINGS),
  photo: null, // { tile, original, cutTile, plainTile, mode } as {mime, base64}
  options: readJSON(OPTS_KEY, { cutout: true }),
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

function loadImage(blob) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('Could not read that photo.')); };
    img.src = url;
  });
}

const sizeOf = (src) => ({ w: src.naturalWidth || src.videoWidth || src.width, h: src.naturalHeight || src.videoHeight || src.height });

// Draw any image, video frame or canvas onto a canvas no larger than maxSide.
function toCanvas(src, maxSide) {
  const { w, h } = sizeOf(src);
  const scale = Math.min(1, maxSide / Math.max(w, h));
  const c = document.createElement('canvas');
  c.width = Math.round(w * scale);
  c.height = Math.round(h * scale);
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, c.width, c.height);
  ctx.drawImage(src, 0, 0, c.width, c.height);
  return c;
}

const encode = (canvas, quality = 0.85) =>
  ({ mime: 'image/jpeg', base64: canvas.toDataURL('image/jpeg', quality).split(',')[1] });

// Center a region of src on a white square with 6% padding.
function toTile(src, box, side = 800) {
  const { w, h } = sizeOf(src);
  box = box || { x: 0, y: 0, w, h };
  const c = document.createElement('canvas');
  c.width = c.height = side;
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, side, side);
  const pad = side * 0.06;
  const scale = Math.min((side - 2 * pad) / box.w, (side - 2 * pad) / box.h);
  const dw = box.w * scale, dh = box.h * scale;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(src, box.x, box.y, box.w, box.h, (side - dw) / 2, (side - dh) / 2, dw, dh);
  return encode(c);
}

// ---------- background cut-out (runs on the phone) ----------

let bgLibPromise = null;
function loadBgLib() {
  if (!bgLibPromise) {
    bgLibPromise = (window.__bgLibOverride ? Promise.resolve(window.__bgLibOverride) : import(BG_LIB))
      .catch((e) => { bgLibPromise = null; throw e; });
  }
  return bgLibPromise;
}

function progressHandler(onStatus) {
  return (key, current, total) => {
    if (String(key).startsWith('fetch') && total) {
      onStatus(`Downloading cut-out tool… ${Math.round((current / total) * 100)}%`);
    } else {
      onStatus('Removing background…');
    }
  };
}

// Returns { canvas, box } where box is the trimmed area around the item.
async function cutOut(canvas, onStatus) {
  onStatus('Loading cut-out tool…');
  const lib = await loadBgLib();
  const remove = lib.removeBackground || lib.default;
  const small = toCanvas(canvas, 1024);
  const input = await new Promise((r) => small.toBlob(r, 'image/jpeg', 0.92));
  const out = await remove(input, { ...BG_CONFIG, progress: progressHandler(onStatus) });
  const img = await loadImage(out);

  const c = document.createElement('canvas');
  c.width = img.naturalWidth; c.height = img.naturalHeight;
  const ctx = c.getContext('2d');
  ctx.drawImage(img, 0, 0);
  const { data, width, height } = ctx.getImageData(0, 0, c.width, c.height);
  let minX = width, minY = height, maxX = -1, maxY = -1, solid = 0;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if (data[(y * width + x) * 4 + 3] > 24) {
        solid++;
        if (x < minX) minX = x; if (x > maxX) maxX = x;
        if (y < minY) minY = y; if (y > maxY) maxY = y;
      }
    }
  }
  const coverage = solid / (width * height);
  if (maxX < 0 || coverage < 0.02) throw new Error('Could not find the item in the photo.');
  if (coverage > 0.97) throw new Error('Could not separate the item from the background.');
  return { canvas: c, box: { x: minX, y: minY, w: maxX - minX + 1, h: maxY - minY + 1 } };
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
  fillBrandSize();
}

// ---------- photo flow ----------

function setBusy(text) {
  $('#photo-busy').hidden = !text;
  if (text) $('#photo-busy-text').textContent = text;
}

function showPhoto() {
  const p = state.photo;
  $('#photo-preview').hidden = !p;
  $('#photo-hint').hidden = !!p;
  $('#photo-actions').hidden = !!p;
  $('#photo-review').hidden = !p;
  if (!p) return;
  p.tile = p.mode === 'cut' ? p.cutTile : p.plainTile;
  $('#photo-preview').src = dataUrl(p.tile);
  document.querySelectorAll('#photo-review .seg button').forEach((b) => {
    b.classList.toggle('on', b.dataset.mode === p.mode);
    b.disabled = b.dataset.mode === 'cut' && !p.cutTile;
  });
}

function resetPhoto() {
  state.photo = null;
  $('#photo-hint').textContent = 'Take a photo of the item laid flat on a plain surface.';
  setBusy(null);
  showPhoto();
}

async function processPhoto(src) {
  const full = toCanvas(src, 1600);
  const photo = { original: encode(full), plainTile: toTile(full), cutTile: null, mode: 'plain' };
  state.photo = photo;
  showPhoto();
  if (!state.options.cutout) return;
  try {
    const { canvas, box } = await cutOut(full, setBusy);
    if (state.photo !== photo) return; // user moved on
    photo.cutTile = toTile(canvas, box);
    photo.mode = 'cut';
  } catch (e) {
    console.warn('Cut-out failed', e);
    toast(e.message && e.message.startsWith('Could not') ? e.message + ' Using the original.' : 'Background removal is not available right now. Using the original.');
  } finally {
    setBusy(null);
    if (state.photo === photo) showPhoto();
  }
}

async function handleFile(file) {
  if (!file) return;
  setBusy('Reading photo…');
  try {
    await processPhoto(await loadImage(file));
  } catch (e) {
    setBusy(null);
    toast('Could not read that photo. Try again.');
  }
}

$('#camera-input').addEventListener('change', (e) => { handleFile(e.target.files[0]); e.target.value = ''; });
$('#library-input').addEventListener('change', (e) => { handleFile(e.target.files[0]); e.target.value = ''; });
$('#btn-library').addEventListener('click', () => $('#library-input').click());
$('#btn-camera').addEventListener('click', openCamera);
$('#btn-retake').addEventListener('click', () => { resetPhoto(); openCamera(); });
document.querySelectorAll('#photo-review .seg button').forEach((b) => b.addEventListener('click', () => {
  if (!state.photo || b.disabled) return;
  state.photo.mode = b.dataset.mode;
  showPhoto();
}));

// Live camera with the outline guide. Falls back to the system camera.
let camStream = null;
async function openCamera() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) return $('#camera-input').click();
  try {
    camStream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1920 } },
    });
  } catch (e) {
    return $('#camera-input').click();
  }
  const v = $('#cam-video');
  v.srcObject = camStream;
  $('#camera').hidden = false;
  try { await v.play(); } catch {}
}
function closeCamera() {
  if (camStream) camStream.getTracks().forEach((t) => t.stop());
  camStream = null;
  $('#cam-video').srcObject = null;
  $('#camera').hidden = true;
}
$('#cam-cancel').addEventListener('click', closeCamera);
$('#cam-library').addEventListener('click', () => { closeCamera(); $('#library-input').click(); });
$('#cam-shutter').addEventListener('click', async () => {
  const v = $('#cam-video');
  if (!v.videoWidth) return;
  const frame = toCanvas(v, 4000);
  closeCamera();
  await processPhoto(frame);
});

// ---------- brand + size pickers ----------

function uniqueSorted(values) {
  const seen = new Map();
  values.forEach((v) => {
    const t = String(v ?? '').trim();
    if (t && !seen.has(t.toLowerCase())) seen.set(t.toLowerCase(), t);
  });
  return [...seen.values()].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }));
}

async function knownValues(field) {
  const queued = await db.all('queue').catch(() => []);
  return [...state.items.map((i) => i[field]), ...queued.map((q) => q.item[field])];
}

function fillPick(select, options, newLabel) {
  const prev = select.value;
  select.innerHTML = '<option value=""></option>'
    + options.map((o) => `<option>${esc(o)}</option>`).join('')
    + `<option value="${NEW}">${esc(newLabel)}</option>`;
  if (prev && [...select.options].some((o) => o.value === prev)) select.value = prev;
}

async function fillBrandSize() {
  const form = $('#add-form');
  fillPick(form.brand_pick, uniqueSorted(await knownValues('brand')), '+ Add new brand…');
  const custom = uniqueSorted(await knownValues('size')).filter((s) => !SIZES.includes(s.toUpperCase()));
  fillPick(form.size_pick, [...SIZES, ...custom], 'Other size…');
}

function wireNewEntry(pick, entry) {
  pick.addEventListener('change', () => {
    const on = pick.value === NEW;
    entry.hidden = !on;
    entry.required = on;
    if (on) entry.focus(); else entry.value = '';
  });
}
wireNewEntry($('#add-form').brand_pick, $('#add-form').brand_new);
wireNewEntry($('#add-form').size_pick, $('#add-form').size_new);

// Use the existing spelling when a "new" value matches one already saved.
async function resolvePick(pick, entry, field) {
  if (pick !== NEW) return pick;
  const typed = String(entry || '').trim();
  const match = (await knownValues(field)).find((v) => String(v ?? '').trim().toLowerCase() === typed.toLowerCase());
  return match ? String(match).trim() : typed;
}

$('#add-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  if ($('#photo-busy').hidden === false) return toast('Still working on the photo…');
  const f = Object.fromEntries(new FormData(e.target).entries());
  const sizeTyped = f.size_pick === NEW ? String(f.size_new).trim() : '';
  const fields = {
    category: f.category,
    brand: await resolvePick(f.brand_pick, f.brand_new, 'brand'),
    color_primary: f.color_primary,
    size: SIZES.includes(sizeTyped.toUpperCase()) ? sizeTyped.toUpperCase() : await resolvePick(f.size_pick, f.size_new, 'size'),
    price_paid: f.price_paid ? (Number(String(f.price_paid).replace(/[^0-9.]/g, '')) || '') : '',
    notes: f.notes,
  };
  const item = { item_id: crypto.randomUUID(), ...fields };
  await db.put('queue', { item, tile: state.photo?.tile || null, original: state.photo?.original || null });

  // reset form, keep the category for fast entry of similar items
  e.target.reset();
  e.target.category.value = fields.category;
  ['brand_new', 'size_new'].forEach((n) => { e.target[n].hidden = true; e.target[n].required = false; });
  resetPhoto();
  fillBrandSize();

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

$('#opt-cutout').checked = state.options.cutout !== false;
$('#opt-cutout').addEventListener('change', (e) => {
  state.options.cutout = e.target.checked;
  writeJSON(OPTS_KEY, state.options);
});
$('#btn-preload').addEventListener('click', async () => {
  const status = $('#preload-status');
  const btn = $('#btn-preload');
  btn.disabled = true;
  status.textContent = 'Downloading…';
  try {
    const lib = await loadBgLib();
    await lib.preload({ ...BG_CONFIG, progress: progressHandler((t) => { status.textContent = t; }) });
    status.textContent = 'Cut-out tool is ready on this phone.';
  } catch (e) {
    status.textContent = 'Download failed. Check your connection and try again.';
  } finally {
    btn.disabled = false;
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
