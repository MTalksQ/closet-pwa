/* Digital Closet — Phase 1 (cut-out, pickers, full details, edit, filters, search, barcode)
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
const MATERIALS = ['Cotton', 'Wool', 'Cashmere', 'Linen', 'Silk', 'Denim', 'Leather', 'Suede', 'Polyester', 'Nylon', 'Blend'];
const PATTERNS = ['Solid', 'Striped', 'Plaid', 'Check', 'Floral', 'Graphic', 'Print', 'Camo'];
// Pick-list fields: a dropdown of known values plus an "add new" entry.
const PICKS = {
  brand:    { base: [], newLabel: '+ Add new brand…' },
  size:     { base: SIZES, newLabel: 'Other size…', upper: true },
  material: { base: MATERIALS, newLabel: 'Other material…' },
  pattern:  { base: PATTERNS, newLabel: 'Other pattern…' },
  store:    { base: [], newLabel: '+ Add new store…' },
};
const SEARCH_FIELDS = ['brand', 'category', 'subcategory', 'color_primary', 'color_secondary', 'size', 'material', 'pattern', 'season', 'store', 'condition', 'notes'];
// An item "needs details" until it has a photo, brand, color and size.
const needsDetails = (it) => !it.tile_file_id && !it._localTile || !it.brand || !it.color_primary || !it.size;
const NEW = '__new__';
const BG_LIB = 'https://cdn.jsdelivr.net/npm/@imgly/background-removal@1.7.0/+esm';
const SCAN_LIB = 'https://cdn.jsdelivr.net/npm/barcode-detector@3.2.6/dist/es/ponyfill.min.js';
const SCAN_FORMATS = ['ean_13', 'ean_8', 'upc_a', 'upc_e', 'code_128'];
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
  filter: 'all',
  query: '',
  editing: null, // item being edited, or null when adding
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

const errText = (e) => (e && (e.message || e.name)) ? `${e.name || 'Error'}: ${e.message || ''}`.slice(0, 300) : String(e).slice(0, 300);
function recordCutoutError(e) {
  state.options.lastCutoutError = `${new Date().toLocaleString()} — ${errText(e)}`;
  writeJSON(OPTS_KEY, state.options);
  showCutoutStatus();
}
function showCutoutStatus() {
  const el = document.getElementById('cutout-status');
  if (el) el.textContent = state.options.lastCutoutError ? 'Last problem: ' + state.options.lastCutoutError : '';
}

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
  const needs = all.filter(needsDetails);
  $('#count-all').textContent = all.length || '';
  $('#count-needs').textContent = needs.length || '';
  const q = state.query.trim().toLowerCase();
  const matches = (it) => !q || q.split(/\s+/).every((w) => SEARCH_FIELDS.some((k) => String(it[k] ?? '').toLowerCase().includes(w)));
  const shown = (state.filter === 'needs' ? needs : all).filter(matches);
  $('#board-empty').textContent = state.filter === 'needs'
    ? 'Nothing needs details. Nice.' : 'No items yet. Tap + to add your first piece.';
  if (q && !shown.length) $('#board-empty').textContent = 'No matches.';
  $('#board-empty').hidden = shown.length > 0;

  const cats = [...state.settings.categories];
  all.forEach(it => { if (it.category && !cats.includes(it.category)) cats.push(it.category); });

  for (const cat of cats) {
    const list = shown.filter(it => it.category === cat);
    if (!list.length) continue;
    const col = document.createElement('div');
    col.className = 'col';
    col.innerHTML = `<h3>${esc(cat)} <span>${list.length}</span></h3>`;
    for (const it of list) {
      const tile = document.createElement('button');
      tile.className = 'tile' + (it._pending ? ' pending' : '');
      tile.setAttribute('aria-label', [it.color_primary, it.brand, it.category].filter(Boolean).join(' '));
      tile.onclick = () => it._pending ? toast('Still uploading. You can edit it in a moment.') : openEdit(it);
      col.appendChild(tile);
      const dot = needsDetails(it) ? '<i class="dot" title="Needs details"></i>' : '';
      tile.innerHTML = dot;
      tileSrc(it).then(src => {
        if (src) tile.innerHTML = `<img src="${src}" alt="">${dot}`;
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
  const prevCat = cat.value;
  cat.innerHTML = state.settings.categories.map(c => `<option>${esc(c)}</option>`).join('');
  if (prevCat) cat.value = prevCat;
  ['color_primary', 'color_secondary'].forEach((n) => {
    const sel = $('#add-form').elements[n];
    const prev = sel.value;
    sel.innerHTML = '<option value=""></option>' + state.settings.colors.map(c => `<option>${esc(c)}</option>`).join('');
    if (prev) sel.value = prev;
  });
  fillPicks();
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
    recordCutoutError(e);
    toast(e.message && e.message.startsWith('Could not')
      ? e.message + ' Using the original.'
      : 'Background removal failed, so the original was used. Details are in Settings.');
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
let camMode = 'photo';
let scanTimer = null;
async function startCamera(mode) {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) return false;
  try {
    camStream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1920 } },
    });
  } catch (e) {
    return false;
  }
  camMode = mode;
  const v = $('#cam-video');
  v.srcObject = camStream;
  $('#camera').classList.toggle('scan', mode === 'scan');
  $('#cam-tip').textContent = mode === 'scan'
    ? 'Point at the barcode on the tag. Hold steady.'
    : 'Lay it flat on a plain surface and fill the frame';
  $('#cam-shutter').hidden = mode === 'scan';
  $('#cam-library').hidden = mode === 'scan';
  $('#camera').hidden = false;
  try { await v.play(); } catch {}
  return true;
}
async function openCamera() {
  if (!(await startCamera('photo'))) $('#camera-input').click();
}
function closeCamera() {
  clearTimeout(scanTimer);
  scanTimer = null;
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

// ---------- barcode scan + lookup ----------

let detectorPromise = null;
function getDetector() {
  if (!detectorPromise) {
    detectorPromise = (async () => {
      if (window.__scanOverride) return window.__scanOverride;
      if ('BarcodeDetector' in window) {
        try {
          const supported = await window.BarcodeDetector.getSupportedFormats();
          const formats = SCAN_FORMATS.filter((f) => supported.includes(f));
          if (formats.length) return new window.BarcodeDetector({ formats });
        } catch {}
      }
      const { BarcodeDetector } = await import(SCAN_LIB);
      return new BarcodeDetector({ formats: SCAN_FORMATS });
    })().catch((e) => { detectorPromise = null; throw e; });
  }
  return detectorPromise;
}

function setScanStatus(text) {
  $('#scan-status').hidden = !text;
  $('#scan-status').textContent = text || '';
}

$('#btn-scan').addEventListener('click', async () => {
  setScanStatus('Starting scanner…');
  let detector;
  try {
    detector = await getDetector();
  } catch (e) {
    return setScanStatus('The scanner could not load. Check your connection, or type the barcode under More details.');
  }
  if (!(await startCamera('scan'))) return setScanStatus('Camera access is needed to scan. You can type the barcode under More details.');
  setScanStatus('');
  const v = $('#cam-video');
  const grab = document.createElement('canvas');
  const tick = async () => {
    if (!camStream) return;
    if (v.videoWidth) {
      // Scan the middle band where the guide frame sits.
      const w = v.videoWidth, h = v.videoHeight;
      const bw = Math.round(w * 0.9), bh = Math.round(Math.min(h, bw * 0.5));
      grab.width = Math.min(1280, bw);
      grab.height = Math.round(grab.width * bh / bw);
      grab.getContext('2d').drawImage(v, (w - bw) / 2, (h - bh) / 2, bw, bh, 0, 0, grab.width, grab.height);
      try {
        const found = await detector.detect(grab);
        const code = found && found[0] && String(found[0].rawValue || '').trim();
        if (code) {
          closeCamera();
          if (navigator.vibrate) navigator.vibrate(60);
          return onBarcode(code);
        }
      } catch {}
    }
    scanTimer = setTimeout(tick, 250);
  };
  tick();
});

async function onBarcode(code) {
  const form = $('#add-form');
  form.barcode.value = code;
  setScanStatus(`Barcode ${code}. Looking it up…`);
  let product = null;
  try {
    ({ product } = await api('lookup', { code }));
  } catch (e) {
    return setScanStatus(`Barcode ${code} saved. ${navigator.onLine ? e.message : 'Lookup needs a connection.'}`);
  }
  if (!product) return setScanStatus(`Barcode ${code} saved. No product info found, which is common for store tags.`);
  const filled = [];
  if (product.brand && !pickValue('brand')) { await setPick('brand', product.brand); filled.push('brand'); }
  if (product.size && !pickValue('size')) { await setPick('size', product.size); filled.push('size'); }
  if (product.color && !form.color_primary.value) {
    const c = matchColor(product.color);
    if (c) { form.color_primary.value = c; filled.push('color'); }
  }
  if (product.title && !form.notes.value) { form.notes.value = product.title; filled.push('description'); }
  setScanStatus(`Found: ${product.title || product.brand || code}.` + (filled.length ? ` Filled in ${filled.join(', ')}.` : ''));
}

function matchColor(text) {
  const t = String(text).toLowerCase();
  const colors = [...state.settings.colors].sort((a, b) => b.length - a.length);
  return colors.find((c) => t === c.toLowerCase()) || colors.find((c) => t.includes(c.toLowerCase())) || '';
}

const pickValue = (field) => {
  const f = $('#add-form');
  const v = f.elements[field + '_pick'].value;
  return v === NEW ? f.elements[field + '_new'].value.trim() : v;
};

async function setPick(field, value) {
  const f = $('#add-form');
  const sel = f.elements[field + '_pick'];
  const entry = f.elements[field + '_new'];
  const match = (await pickOptions(field)).find((o) => o.toLowerCase() === value.toLowerCase());
  if (match) {
    sel.value = match;
    entry.hidden = true; entry.required = false; entry.value = '';
  } else {
    sel.value = NEW;
    entry.hidden = false; entry.required = true; entry.value = value;
  }
}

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

async function pickOptions(field) {
  const cfg = PICKS[field];
  const known = uniqueSorted(await knownValues(field));
  const inBase = (v) => cfg.base.some((b) => b.toLowerCase() === v.toLowerCase());
  return [...cfg.base, ...known.filter((v) => !inBase(v))];
}

async function fillPicks() {
  const form = $('#add-form');
  for (const field of Object.keys(PICKS)) {
    fillPick(form.elements[field + '_pick'], await pickOptions(field), PICKS[field].newLabel);
  }
  fillSubcats();
}

async function fillSubcats() {
  const cat = $('#add-form').category.value;
  const all = [...state.items, ...(await db.all('queue').catch(() => [])).map((q) => q.item)];
  $('#subcat-list').innerHTML = uniqueSorted(all.filter((i) => i.category === cat).map((i) => i.subcategory))
    .map((v) => `<option value="${esc(v)}">`).join('');
}
$('#add-form').category.addEventListener('change', fillSubcats);

function wireNewEntry(pick, entry) {
  pick.addEventListener('change', () => {
    const on = pick.value === NEW;
    entry.hidden = !on;
    entry.required = on;
    if (on) entry.focus(); else entry.value = '';
  });
}
Object.keys(PICKS).forEach((f) => wireNewEntry($('#add-form').elements[f + '_pick'], $('#add-form').elements[f + '_new']));

// Use the existing spelling when a "new" value matches one already saved.
async function resolvePick(field, f) {
  const pick = f[field + '_pick'];
  if (pick !== NEW) return pick || '';
  const typed = String(f[field + '_new'] || '').trim();
  const options = await pickOptions(field);
  const match = options.find((v) => v.toLowerCase() === typed.toLowerCase());
  return match || typed;
}

// Season chips
document.querySelectorAll('#season-chips button').forEach((b) =>
  b.addEventListener('click', () => b.classList.toggle('on')));
const getSeasons = () => [...document.querySelectorAll('#season-chips button.on')].map((b) => b.dataset.season).join(', ');
const setSeasons = (v) => {
  const on = String(v || '').split(',').map((x) => x.trim().toLowerCase());
  document.querySelectorAll('#season-chips button').forEach((b) => b.classList.toggle('on', on.includes(b.dataset.season.toLowerCase())));
};

async function readForm(form) {
  const f = Object.fromEntries(new FormData(form).entries());
  const out = {
    category: f.category,
    subcategory: String(f.subcategory || '').trim(),
    color_primary: f.color_primary || '',
    color_secondary: f.color_secondary || '',
    price_paid: f.price_paid ? (Number(String(f.price_paid).replace(/[^0-9.]/g, '')) || '') : '',
    season: getSeasons(),
    condition: f.condition || '',
    purchase_date: f.purchase_date || '',
    barcode: String(f.barcode || '').trim(),
    notes: f.notes || '',
  };
  for (const field of Object.keys(PICKS)) out[field] = await resolvePick(field, f);
  return out;
}

function resetForm() {
  const form = $('#add-form');
  setScanStatus('');
  const keepCat = form.category.value;
  form.reset();
  if (!state.editing) form.category.value = keepCat;
  Object.keys(PICKS).forEach((f) => { const n = form.elements[f + '_new']; n.hidden = true; n.required = false; });
  setSeasons('');
  $('#more-details').open = false;
}

const dateOnly = (v) => {
  const s = String(v || '');
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) {
    const d = new Date(s);
    return s.length > 10 && !isNaN(d) ? d.toLocaleDateString('en-CA') : s.slice(0, 10);
  }
  return '';
};

async function openEdit(item) {
  state.editing = item;
  resetForm();
  await fillPicks();
  const form = $('#add-form');
  form.category.value = item.category;
  await fillSubcats();
  ['subcategory', 'color_primary', 'color_secondary', 'condition', 'barcode', 'notes'].forEach((k) => {
    form.elements[k].value = item[k] ?? '';
  });
  form.price_paid.value = item.price_paid === '' || item.price_paid == null ? '' : item.price_paid;
  form.purchase_date.value = dateOnly(item.purchase_date);
  setSeasons(item.season);
  for (const field of Object.keys(PICKS)) {
    const sel = form.elements[field + '_pick'];
    const v = String(item[field] ?? '').trim();
    sel.value = [...sel.options].some((o) => o.value === v) ? v : '';
  }
  $('#more-details').open = ['color_secondary', 'material', 'pattern', 'season', 'condition', 'store', 'purchase_date', 'barcode']
    .some((k) => String(item[k] ?? '').trim());

  $('#add-title').textContent = 'Edit item';
  $('#btn-save').textContent = 'Save changes';
  $('#btn-cancel-edit').hidden = false;
  $('#photo-actions').hidden = true;
  $('#photo-review').hidden = true;
  $('#btn-scan').hidden = true;
  $('#photo-hint').hidden = !!item.tile_file_id;
  $('#photo-hint').textContent = 'No photo for this item.';
  $('#photo-preview').hidden = true;
  tileSrc(item).then((src) => { if (src && state.editing === item) { $('#photo-preview').src = src; $('#photo-preview').hidden = false; } });
  show('add', true);
}

function leaveEdit() {
  state.editing = null;
  $('#add-title').textContent = 'Add item';
  $('#btn-save').textContent = 'Save item';
  $('#btn-cancel-edit').hidden = true;
  $('#btn-scan').hidden = false;
  resetForm();
  resetPhoto();
}
$('#btn-cancel-edit').addEventListener('click', () => { leaveEdit(); show('board'); });

$('#add-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  if ($('#photo-busy').hidden === false) return toast('Still working on the photo…');
  const fields = await readForm(e.target);
  if (fields.size && SIZES.includes(fields.size.toUpperCase())) fields.size = fields.size.toUpperCase();

  if (state.editing) {
    const btn = $('#btn-save');
    btn.disabled = true;
    try {
      const { item } = await api('update', { item: { item_id: state.editing.item_id, ...fields } });
      state.items = state.items.map((it) => it.item_id === item.item_id ? item : it);
      writeJSON(ITEMS_KEY, state.items);
      leaveEdit();
      fillPicks();
      toast('Changes saved.');
      show('board');
      renderBoard();
    } catch (err) {
      toast(navigator.onLine ? 'Could not save: ' + err.message : 'You are offline. Edits need a connection.');
    } finally {
      btn.disabled = false;
    }
    return;
  }

  const item = { item_id: crypto.randomUUID(), ...fields };
  await db.put('queue', { item, tile: state.photo?.tile || null, original: state.photo?.original || null });
  resetForm();
  resetPhoto();
  fillPicks();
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

// Run the cut-out on a built-in sample so problems can be seen without a photo.
function sampleCanvas() {
  const c = document.createElement('canvas');
  c.width = 600; c.height = 800;
  const x = c.getContext('2d');
  x.fillStyle = '#c9c2b8'; x.fillRect(0, 0, 600, 800);
  x.fillStyle = '#7a4a2a';
  x.beginPath();
  x.moveTo(150, 170); x.lineTo(240, 130); x.quadraticCurveTo(300, 175, 360, 130); x.lineTo(450, 170);
  x.lineTo(520, 300); x.lineTo(455, 335); x.lineTo(440, 300); x.lineTo(440, 650); x.lineTo(160, 650);
  x.lineTo(160, 300); x.lineTo(145, 335); x.lineTo(80, 300); x.closePath(); x.fill();
  return c;
}
$('#btn-test-cutout').addEventListener('click', async () => {
  const status = $('#cutout-status');
  const btn = $('#btn-test-cutout');
  btn.disabled = true;
  $('#cutout-test').hidden = true;
  const t0 = performance.now();
  try {
    const { canvas, box } = await cutOut(sampleCanvas(), (t) => { status.textContent = t; });
    const tile = toTile(canvas, box);
    $('#cutout-test-img').src = dataUrl(tile);
    $('#cutout-test').hidden = false;
    state.options.lastCutoutError = '';
    writeJSON(OPTS_KEY, state.options);
    status.textContent = `Background removal works on this phone (${((performance.now() - t0) / 1000).toFixed(1)} s).`;
  } catch (e) {
    recordCutoutError(e);
    status.textContent = 'Test failed. ' + errText(e) + (window.crossOriginIsolated ? '' : ' (not isolated)');
  } finally {
    btn.disabled = false;
  }
});
showCutoutStatus();

// ---------- navigation + toast ----------

function show(view, keepEdit) {
  if (!keepEdit && state.editing) leaveEdit();
  document.querySelectorAll('.view').forEach(v => { v.hidden = v.id !== 'view-' + view; });
  document.querySelectorAll('.tabbar button').forEach(b => b.classList.toggle('active', b.dataset.view === view));
  window.scrollTo(0, 0);
}
document.querySelectorAll('.tabbar button').forEach(b => b.addEventListener('click', () => show(b.dataset.view)));
$('#search').addEventListener('input', (e) => { state.query = e.target.value; renderBoard(); });
document.querySelectorAll('.filters button').forEach((b) => b.addEventListener('click', () => {
  state.filter = b.dataset.filter;
  document.querySelectorAll('.filters button').forEach((x) => x.classList.toggle('on', x === b));
  renderBoard();
}));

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
