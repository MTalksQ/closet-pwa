/* Digital Closet — Phase 1 + Phase 2 (remove, wears, sections, outfits, insights, email import)
 * Talks to the Apps Script web app. Saves locally first, uploads in the
 * background, and caches thumbnails on the phone.
 */
'use strict';

const $ = (sel) => document.querySelector(sel);
const CFG_KEY = 'closet.config';
const ITEMS_KEY = 'closet.items';
const APP_VERSION = '2027-01-01.7';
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
  wears: readJSON('closet.wears', {}),
  outfits: readJSON('closet.outfits', []),
  trips: readJSON('closet.trips', []),
  wishlist: readJSON('closet.wishlist', []),
  section: '',
  boardCat: localStorage.getItem('closet.boardCat') || '',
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
  const inSection = (it) => !state.section || splitList(it.sections).includes(state.section);
  const shown = (state.filter === 'needs' ? needs : all).filter(matches).filter(inSection);
  renderSectionFilters(all);
  $('#board-empty').textContent = state.filter === 'needs'
    ? 'Nothing needs details. Nice.' : 'No items yet. Tap + to add your first piece.';
  if (q && !shown.length) $('#board-empty').textContent = 'No matches.';
  $('#board-empty').hidden = shown.length > 0;

  const cats = [...state.settings.categories];
  all.forEach(it => { if (it.category && !cats.includes(it.category)) cats.push(it.category); });

  // Category picker: "All categories" stacks every section; picking one shows just that section.
  const pick = $('#cat-pick');
  const counts = Object.fromEntries(cats.map((c) => [c, shown.filter((it) => it.category === c).length]));
  const withItems = cats.filter((c) => all.some((it) => it.category === c));
  if (state.boardCat && !withItems.includes(state.boardCat)) state.boardCat = '';
  pick.innerHTML = `<option value="">All categories (${shown.length})</option>`
    + withItems.map((c) => `<option value="${esc(c)}">${esc(c)} (${counts[c]})</option>`).join('');
  pick.value = state.boardCat;
  pick.hidden = !withItems.length;

  for (const cat of cats) {
    if (state.boardCat && cat !== state.boardCat) continue;
    const list = sortItems(shown.filter(it => it.category === cat));
    if (!list.length) continue;
    const sec = document.createElement('section');
    sec.className = 'cat-section';
    sec.innerHTML = `<h3>${esc(cat)} <span>${list.length}</span></h3>`;
    const grid = document.createElement('div');
    grid.className = 'cat-grid';
    for (const it of list) {
      const tile = document.createElement('button');
      tile.className = 'tile' + (it._pending ? ' pending' : '');
      tile.setAttribute('aria-label', [it.color_primary, it.brand, it.category].filter(Boolean).join(' '));
      tile.onclick = () => it._pending ? toast('Still uploading. You can edit it in a moment.') : openEdit(it);
      grid.appendChild(tile);
      const dot = needsDetails(it) ? '<i class="dot" title="Needs details"></i>' : '';
      tile.innerHTML = tileLabel(it) + dot;
      tileSrc(it).then(src => {
        if (src) tile.innerHTML = `<img src="${src}" alt="">${dot}`;
      }).catch(() => {});
    }
    sec.appendChild(grid);
    board.appendChild(sec);
  }
  if (state.boardCat && shown.length && !board.children.length) {
    board.innerHTML = `<p class="empty">No ${esc(state.boardCat)} match. Try All categories.</p>`;
  }
}

const splitList = (v) => String(v || '').split(',').map((x) => x.trim()).filter(Boolean);
const tileLabel = (it) => `<span class="tile-label"><b>${esc(it.brand || '')}</b>${esc(it.subcategory || it.category || '')}${it.color_primary ? '<br>' + esc(it.color_primary) : ''}</span>`;

function renderSectionFilters(all) {
  const box = $('#section-filters');
  const sections = uniqueSorted(all.flatMap((it) => splitList(it.sections)));
  if (state.section && !sections.includes(state.section)) state.section = '';
  box.hidden = !sections.length;
  box.innerHTML = sections.map((sec) => `<button type="button" data-section="${esc(sec)}" class="${sec === state.section ? 'on' : ''}">${esc(sec)}</button>`).join('');
  box.querySelectorAll('button').forEach((b) => b.addEventListener('click', () => {
    state.section = state.section === b.dataset.section ? '' : b.dataset.section;
    renderBoard();
  }));
}

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// ---------- sync ----------

function setSync(text) { $('#sync').textContent = text; }

async function refresh() {
  if (!state.config) return;
  try {
    setSync('Syncing…');
    const [{ settings }, list] = await Promise.all([api('settings'), api('list')]);
    if (settings.categories.length) state.settings = settings;
    state.items = list.items;
    state.wears = list.wears || {};
    state.outfits = list.outfits || [];
    state.trips = list.trips || [];
    state.wishlist = list.wishlist || [];
    writeJSON('closet.trips', state.trips);
    writeJSON('closet.wishlist', state.wishlist);
    writeJSON('closet.wears', state.wears);
    writeJSON('closet.outfits', state.outfits);
    writeJSON(SETTINGS_KEY, state.settings);
    writeJSON(ITEMS_KEY, state.items);
    applyPrefs();
    fillPickers();
    setSync('Up to date');
  } catch (e) {
    setSync(navigator.onLine ? 'Sync error' : 'Offline');
  }
  renderBoard();
  if (window.onDataChanged) window.onDataChanged();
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
  if (state.editing) showEditPhoto(state.editing);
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
  const direct = colors.find((c) => t === c.toLowerCase()) || colors.find((c) => t.includes(c.toLowerCase()));
  if (direct) return direct;
  // Store color names like "Heathered Sassy Sage" -> the closest basic color in Settings.
  const SYN = [
    [/sage|mint|forest|emerald|jade|moss|pine|kelly|hunter|eucalyptus/, 'Green'], [/khaki|camel|sand|taupe|biscuit|fawn/, 'Tan'],
    [/ivory|bone|off[- ]?white|ecru|oat|vanilla|natural/, 'Cream'], [/heather|grey|graphite|slate|silver|ash|stone/, 'Gray'],
    [/indigo|cobalt|royal|azure|sapphire/, 'Blue'], [/sky|powder|baby blue|ice/, 'Light Blue'], [/midnight|ink/, 'Navy'],
    [/wine|maroon|oxblood|merlot|cabernet|plum/, 'Burgundy'], [/blush|rose|fuchsia|magenta|berry|peony/, 'Pink'],
    [/lilac|lavender|violet|mauve|grape/, 'Purple'], [/rust|terracotta|coral|tangerine|apricot|peach/, 'Orange'],
    [/mustard|lemon|gold(?!en)|butter|sunflower/, 'Yellow'], [/chocolate|espresso|mocha|cocoa|walnut|chestnut|cognac|tobacco/, 'Brown'],
    [/scarlet|crimson|cherry|ruby|tomato/, 'Red'], [/onyx|jet|obsidian/, 'Black'], [/army|olive|military/, 'Olive'], [/chambray|washed|stonewash|wash/, 'Denim'],
  ];
  const hit = SYN.find(([re, c]) => re.test(t) && colors.includes(c));
  return hit ? hit[1] : '';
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
  renderSectionChips();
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
    sections: getSections(),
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
  setSections('');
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

async function fillFormFrom(item, skip = []) {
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
  setSections(item.sections);
  for (const field of Object.keys(PICKS)) {
    const sel = form.elements[field + '_pick'];
    const v = String(item[field] ?? '').trim();
    sel.value = [...sel.options].some((o) => o.value === v) ? v : '';
  }
  skip.forEach((k) => { if (form.elements[k]) form.elements[k].value = ''; });
  $('#more-details').open = ['color_secondary', 'material', 'pattern', 'season', 'condition', 'store', 'purchase_date', 'barcode']
    .some((k) => !skip.includes(k) && String(item[k] ?? '').trim());
}

async function openEdit(item) {
  state.editing = item;
  resetForm();
  resetPhoto();
  await fillFormFrom(item);
  showWearPanel(item);

  $('#add-title').textContent = 'Edit item';
  $('#btn-save').textContent = 'Save changes';
  $('#btn-cancel-edit').hidden = false;
  $('#btn-remove').hidden = false;
  $('#btn-duplicate').hidden = false;
  $('#btn-scan').hidden = true;
  showEditPhoto(item);
  show('add', true);
}

// In edit mode the photo area shows the current photo, with buttons to replace it.
function showEditPhoto(item) {
  $('#photo-review').hidden = true;
  $('#photo-actions').hidden = false;
  $('#btn-camera').textContent = item.tile_file_id ? 'Replace photo' : 'Take photo';
  $('#photo-hint').hidden = !!item.tile_file_id;
  $('#photo-hint').textContent = 'No photo yet. Add one below.';
  $('#photo-preview').hidden = true;
  tileSrc(item).then((src) => {
    if (src && state.editing === item && !state.photo) { $('#photo-preview').src = src; $('#photo-preview').hidden = false; }
  }).catch(() => {});
}

// Duplicate: start a new item with the same details, minus color, barcode and photo.
$('#btn-duplicate').addEventListener('click', async () => {
  const src = state.editing;
  if (!src) return;
  leaveEdit();
  await fillFormFrom(src, ['color_primary', 'color_secondary', 'barcode']);
  $('#add-title').textContent = 'Add item (copy)';
  show('add', true);
  toast('Copied. Pick the color and add a photo.');
});

function leaveEdit() {
  state.editing = null;
  $('#add-title').textContent = 'Add item';
  $('#btn-save').textContent = 'Save item';
  $('#btn-cancel-edit').hidden = true;
  $('#btn-remove').hidden = true;
  $('#btn-duplicate').hidden = true;
  $('#btn-camera').textContent = 'Take photo';
  $('#wear-panel').hidden = true;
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
      if (state.photo && state.photo.tile) {
        const { item: withPhoto } = await api('photo', { item_id: state.editing.item_id, tile: state.photo.tile, original: state.photo.original });
        if (withPhoto.tile_file_id) await db.put('images', state.photo.tile, withPhoto.tile_file_id);
      }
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

// ---------- remove item (Phase 2) ----------

const REASON_LABELS = { donated: 'Donated', sold: 'Sold', trashed: 'Trashed', lost: 'Lost' };
let removeReason = '';

function openRemove() {
  const it = state.editing;
  if (!it) return;
  const form = $('#remove-form');
  form.reset();
  removeReason = '';
  form.date.value = new Date().toLocaleDateString('en-CA');
  $('#remove-what').textContent = [it.color_primary, it.brand, it.subcategory || it.category].filter(Boolean).join(' ');
  const reasons = state.settings.removalReasons.length ? state.settings.removalReasons : Object.values(REASON_LABELS);
  $('#reason-chips').innerHTML = reasons.map((r) => `<button type="button" data-reason="${esc(r)}">${esc(r)}</button>`).join('');
  $('#reason-chips').querySelectorAll('button').forEach((b) => b.addEventListener('click', () => {
    removeReason = b.dataset.reason;
    $('#reason-chips').querySelectorAll('button').forEach((x) => x.classList.toggle('on', x === b));
    const key = removeReason.toLowerCase();
    form.querySelectorAll('[data-for]').forEach((d) => { d.hidden = d.dataset.for !== key; });
    $('#btn-confirm-remove').disabled = false;
    $('#btn-confirm-remove').textContent = `Mark as ${removeReason.toLowerCase()}`;
  }));
  form.querySelectorAll('[data-for]').forEach((d) => { d.hidden = true; });
  $('#btn-confirm-remove').disabled = true;
  $('#btn-confirm-remove').textContent = 'Remove item';
  $('#remove-sheet').hidden = false;
}
const closeRemove = () => { $('#remove-sheet').hidden = true; };
$('#btn-remove').addEventListener('click', openRemove);
$('#btn-cancel-remove').addEventListener('click', closeRemove);
$('#remove-sheet').addEventListener('click', (e) => { if (e.target.id === 'remove-sheet') closeRemove(); });

$('#remove-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const it = state.editing;
  if (!it || !removeReason) return;
  const f = Object.fromEntries(new FormData(e.target).entries());
  const key = removeReason.toLowerCase();
  const removal = {
    reason: removeReason,
    date: f.date,
    amount_recovered: key === 'sold' ? f.amount_recovered : '',
    donation_value: key === 'donated' ? f.donation_value : '',
    recipient_or_buyer: key === 'sold' ? f.recipient_sold : key === 'donated' ? f.recipient_donated : '',
    notes: f.notes,
  };
  const btn = $('#btn-confirm-remove');
  btn.disabled = true;
  try {
    await api('remove', { item_id: it.item_id, removal });
    state.items = state.items.filter((x) => x.item_id !== it.item_id);
    writeJSON(ITEMS_KEY, state.items);
    closeRemove();
    leaveEdit();
    show('board');
    renderBoard();
    insightsExtra = null;
    toast(`Marked as ${key}.`, { label: 'Undo', fn: () => restoreItem(it) });
  } catch (err) {
    toast(navigator.onLine ? 'Could not remove: ' + err.message : 'You are offline. Removing needs a connection.');
  } finally {
    btn.disabled = false;
  }
});

async function restoreItem(it) {
  try {
    const { item } = await api('restore', { item_id: it.item_id });
    state.items.push(item);
    writeJSON(ITEMS_KEY, state.items);
    renderBoard();
    insightsExtra = null;
    toast('Restored to your closet.');
  } catch (err) {
    toast('Could not restore: ' + err.message);
  }
}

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
  if (window.onShow) window.onShow(view);
}
document.querySelectorAll('.tabbar button').forEach(b => b.addEventListener('click', () => show(b.dataset.view)));
$('#cat-pick').addEventListener('change', (e) => {
  state.boardCat = e.target.value;
  try { localStorage.setItem('closet.boardCat', state.boardCat); } catch {}
  renderBoard();
  window.scrollTo(0, 0);
});
$('#search').addEventListener('input', (e) => { state.query = e.target.value; renderBoard(); });
document.querySelectorAll('.filters button').forEach((b) => b.addEventListener('click', () => {
  state.filter = b.dataset.filter;
  document.querySelectorAll('.filters button').forEach((x) => x.classList.toggle('on', x === b));
  renderBoard();
}));

let toastTimer;
function toast(msg, action, ms) {
  const t = $('#toast');
  $('#toast-text').textContent = msg;
  const btn = $('#toast-action');
  btn.hidden = !action;
  btn.onclick = null;
  if (action) {
    btn.textContent = action.label;
    btn.onclick = () => { t.hidden = true; action.fn(); };
  }
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, ms || (action ? 7000 : 2500));
}

// ======================= Phase 2 =======================

// ---------- sections ----------

let sectionsOn = new Set();

function knownSections() {
  return uniqueSorted(state.items.flatMap((it) => splitList(it.sections)));
}
function renderSectionChips() {
  const box = $('#section-chips');
  if (!box) return;
  const all = uniqueSorted([...knownSections(), ...sectionsOn]);
  box.innerHTML = all.length
    ? all.map((s) => `<button type="button" data-section="${esc(s)}" class="${sectionsOn.has(s) ? 'on' : ''}">${esc(s)}</button>`).join('')
    : '<span class="opt">None yet. Add one below.</span>';
  box.querySelectorAll('button').forEach((b) => b.addEventListener('click', () => {
    const v = b.dataset.section;
    sectionsOn.has(v) ? sectionsOn.delete(v) : sectionsOn.add(v);
    b.classList.toggle('on');
  }));
}
function getSections() { return [...sectionsOn].join(', '); }
function setSections(v) { sectionsOn = new Set(splitList(v)); renderSectionChips(); }
function addSection() {
  const input = $('#section-new');
  const raw = input.value.replace(/,/g, ' ').trim().slice(0, 40);
  if (!raw) return;
  const existing = knownSections().find((s) => s.toLowerCase() === raw.toLowerCase());
  sectionsOn.add(existing || raw);
  input.value = '';
  renderSectionChips();
}
$('#btn-section-add').addEventListener('click', addSection);
$('#section-new').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); addSection(); } });

// ---------- wears + cost per wear ----------

const money = (n) => '$' + (Math.round(n * 100) / 100).toFixed(2).replace(/\.00$/, '');
const priceOf = (it) => Number(it.price_paid) || 0;
const wearsOf = (id) => (state.wears[id] && state.wears[id].count) || 0;
const todayStr = () => new Date().toLocaleDateString('en-CA');
const niceDate = (d) => {
  if (!d) return '';
  const dt = new Date(d + 'T12:00:00');
  return isNaN(dt) ? d : dt.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: dt.getFullYear() === new Date().getFullYear() ? undefined : 'numeric' });
};
function wearText(it) {
  const w = state.wears[it.item_id];
  const n = w ? w.count : 0;
  const parts = [n ? `Worn ${n} time${n === 1 ? '' : 's'}` : 'Not worn yet'];
  if (w && w.last) parts.push(`last ${niceDate(w.last)}`);
  const p = priceOf(it);
  if (p && n) parts.push(`${money(p / n)} per wear`);
  else if (p) parts.push(`${money(p)} per wear after the first`);
  return parts.join(' · ');
}
function showWearPanel(it) {
  $('#wear-panel').hidden = false;
  $('#wear-stats').textContent = wearText(it);
  const worn = state.wears[it.item_id] && state.wears[it.item_id].last === todayStr();
  $('#btn-wear').disabled = !!worn;
  $('#btn-wear').textContent = worn ? 'Worn today ✓' : 'Wore it today';
}
async function logWear(itemIds, outfitId) {
  const { wears } = await api('wear', { item_ids: itemIds, date: todayStr(), outfit_id: outfitId || '' });
  Object.assign(state.wears, wears);
  writeJSON('closet.wears', state.wears);
}
$('#btn-wear').addEventListener('click', async () => {
  const it = state.editing;
  if (!it) return;
  const btn = $('#btn-wear');
  btn.disabled = true;
  try {
    await logWear([it.item_id]);
    showWearPanel(it);
    toast('Logged a wear for today.');
  } catch (e) {
    btn.disabled = false;
    toast(navigator.onLine ? 'Could not log it: ' + e.message : 'Logging wears needs a connection.');
  }
});

// ---------- outfits ----------

const itemById = (id) => state.items.find((it) => it.item_id === id);
function miniTile(it) {
  const el = document.createElement('div');
  el.className = 'mini';
  el.innerHTML = tileLabel(it);
  tileSrc(it).then((src) => { if (src) el.innerHTML = `<img src="${src}" alt="">`; }).catch(() => {});
  return el;
}
const stars = (n) => n ? '★'.repeat(n) + '☆'.repeat(5 - n) : '';

function renderOutfits() {
  const list = $('#outfit-list');
  list.innerHTML = '';
  const outfits = [...state.outfits].sort((a, b) => (Number(b.rating) || 0) - (Number(a.rating) || 0));
  $('#outfits-empty').hidden = outfits.length > 0;
  for (const o of outfits) {
    const pieces = o.item_ids.map(itemById).filter(Boolean);
    const card = document.createElement('div');
    card.className = 'outfit-card';
    const wornToday = pieces.length && pieces.every((p) => state.wears[p.item_id] && state.wears[p.item_id].last === todayStr());
    card.innerHTML = `<h3>${esc(o.name || 'Untitled outfit')}</h3>
      <div class="meta">${[stars(Number(o.rating)), esc(o.occasion), `${pieces.length} piece${pieces.length === 1 ? '' : 's'}`].filter(Boolean).join(' · ')}</div>
      <div class="row"></div>
      <div class="actions"><button type="button" class="secondary small" data-act="wear" ${wornToday ? 'disabled' : ''}>${wornToday ? 'Worn today ✓' : 'Wore this today'}</button><button type="button" class="secondary small" data-act="edit">Edit</button></div>`;
    const row = card.querySelector('.row');
    pieces.forEach((p) => row.appendChild(miniTile(p)));
    if (pieces.length < o.item_ids.length) row.insertAdjacentHTML('beforeend', '<span class="note">Some pieces were removed from the closet.</span>');
    card.querySelector('[data-act=edit]').onclick = () => openOutfit(o);
    card.querySelector('[data-act=wear]').onclick = async (e) => {
      if (!pieces.length) return;
      e.target.disabled = true;
      try {
        await logWear(pieces.map((p) => p.item_id), o.outfit_id);
        toast(`Logged ${pieces.length} pieces for today.`);
        renderOutfits();
      } catch (err) {
        e.target.disabled = false;
        toast(navigator.onLine ? 'Could not log it: ' + err.message : 'Logging wears needs a connection.');
      }
    };
    list.appendChild(card);
  }
}

let outfitDraft = null; // { outfit_id?, item_ids:Set, rating }
function openOutfit(o) {
  outfitDraft = { outfit_id: o ? o.outfit_id : '', item_ids: new Set(o ? o.item_ids.filter(itemById) : []), rating: o ? Number(o.rating) || 0 : 0 };
  const f = $('#outfit-form');
  f.reset();
  f.name.value = o ? o.name || '' : '';
  f.occasion.value = o ? o.occasion || '' : '';
  $('#occasion-list').innerHTML = uniqueSorted(state.outfits.map((x) => x.occasion)).map((v) => `<option value="${esc(v)}">`).join('');
  $('#outfit-title').textContent = o ? 'Edit outfit' : 'New outfit';
  $('#btn-archive-outfit').hidden = !o;
  paintStars();
  renderPicker();
  show('outfit');
}
function paintStars() {
  $('#outfit-stars').querySelectorAll('button').forEach((b) => b.classList.toggle('on', Number(b.dataset.v) <= outfitDraft.rating));
}
$('#outfit-stars').querySelectorAll('button').forEach((b) => b.addEventListener('click', () => {
  const v = Number(b.dataset.v);
  outfitDraft.rating = outfitDraft.rating === v ? 0 : v;
  paintStars();
}));
function renderTray() {
  const tray = $('#outfit-tray');
  tray.innerHTML = '';
  const chosen = [...outfitDraft.item_ids].map(itemById).filter(Boolean);
  if (!chosen.length) tray.innerHTML = '<p class="status">Tap pieces below to add them.</p>';
  chosen.forEach((it) => tray.appendChild(miniTile(it)));
}
// Tap-to-select grid of closet items, grouped by category.
function buildPicker(box, selected, onChange) {
  box.innerHTML = '';
  const cats = [...state.settings.categories];
  state.items.forEach((it) => { if (it.category && !cats.includes(it.category)) cats.push(it.category); });
  for (const cat of cats) {
    const list = state.items.filter((it) => it.category === cat);
    if (!list.length) continue;
    const col = document.createElement('div');
    col.className = 'col';
    col.innerHTML = `<h3>${esc(cat)}</h3>`;
    for (const it of list) {
      const tile = document.createElement('button');
      tile.type = 'button';
      tile.className = 'tile' + (selected.has(it.item_id) ? ' selected' : '');
      tile.dataset.id = it.item_id;
      tile.innerHTML = tileLabel(it);
      tileSrc(it).then((src) => { if (src) tile.innerHTML = `<img src="${src}" alt="">`; }).catch(() => {});
      tile.onclick = () => {
        selected.has(it.item_id) ? selected.delete(it.item_id) : selected.add(it.item_id);
        tile.classList.toggle('selected', selected.has(it.item_id));
        onChange();
      };
      col.appendChild(tile);
    }
    box.appendChild(col);
  }
}
function renderPicker() {
  buildPicker($('#outfit-picker'), outfitDraft.item_ids, renderTray);
  renderTray();
}
$('#btn-new-outfit').addEventListener('click', () => openOutfit(null));
$('#btn-cancel-outfit').addEventListener('click', () => show('outfits'));
$('#outfit-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  if (outfitDraft.item_ids.size < 2) return toast('Pick at least two pieces.');
  const f = e.target;
  const btn = $('#btn-save-outfit');
  btn.disabled = true;
  try {
    const { outfit } = await api('outfit', { outfit: {
      outfit_id: outfitDraft.outfit_id || undefined,
      name: f.name.value.trim(), occasion: f.occasion.value.trim(),
      rating: outfitDraft.rating || '', item_ids: [...outfitDraft.item_ids],
    } });
    state.outfits = state.outfits.filter((o) => o.outfit_id !== outfit.outfit_id).concat(outfit);
    writeJSON('closet.outfits', state.outfits);
    toast('Outfit saved.');
    $('#plan-seg [data-pane=outfits]').click();
    show('outfits');
  } catch (err) {
    toast(navigator.onLine ? 'Could not save: ' + err.message : 'Saving outfits needs a connection.');
  } finally {
    btn.disabled = false;
  }
});
$('#btn-archive-outfit').addEventListener('click', async () => {
  if (!outfitDraft.outfit_id) return;
  if (!confirm('Delete this outfit? The pieces stay in your closet.')) return;
  try {
    await api('outfit', { outfit: { outfit_id: outfitDraft.outfit_id, archive: true } });
    state.outfits = state.outfits.filter((o) => o.outfit_id !== outfitDraft.outfit_id);
    writeJSON('closet.outfits', state.outfits);
    toast('Outfit deleted.');
    show('outfits');
  } catch (err) {
    toast('Could not delete: ' + err.message);
  }
});

// ---------- insights ----------

const SWATCH = {
  black: '#111', white: '#fff', cream: '#f3ead8', gray: '#9a9a9a', grey: '#9a9a9a', charcoal: '#444', navy: '#1f2a44',
  blue: '#2f6fd6', 'light blue': '#9cc3ec', green: '#3a8d4c', olive: '#6b6b2f', brown: '#7a4a2a', tan: '#c8a77a',
  beige: '#e2d3b5', red: '#c8312b', burgundy: '#6d1f2c', pink: '#efa3bd', purple: '#7b4fa0', yellow: '#f2cf3b',
  orange: '#ee8a2b', denim: '#4f6d8f', metallic: 'linear-gradient(135deg,#ddd,#888,#eee)',
  multicolor: 'conic-gradient(#c8312b,#f2cf3b,#3a8d4c,#2f6fd6,#7b4fa0,#c8312b)',
};
let insightsExtra = null;

function countBy(list, key) {
  const m = new Map();
  list.forEach((it) => { const k = String(it[key] || '').trim(); if (k) m.set(k, (m.get(k) || 0) + 1); });
  return [...m.entries()].sort((a, b) => b[1] - a[1]);
}
function bars(entries, max, swatch) {
  const top = entries[0] ? entries[0][1] : 1;
  return entries.slice(0, max).map(([k, n]) =>
    `<div class="bar"><span class="lab">${swatch ? `<i class="sw" style="background:${SWATCH[k.toLowerCase()] || '#ccc'}"></i>` : ''}${esc(k)}</span><span class="track"><span class="fill" style="width:${Math.max(4, (n / top) * 100)}%"></span></span><span class="n">${n}</span></div>`).join('');
}
function itemRow(it, right) {
  const row = document.createElement('div');
  row.className = 'list-row';
  row.appendChild(miniTile(it));
  row.insertAdjacentHTML('beforeend', `<span class="grow">${esc([it.brand, it.subcategory || it.category].filter(Boolean).join(' '))}</span><span class="val">${esc(right)}</span>`);
  row.onclick = () => openEdit(it);
  return row;
}

async function renderInsights() {
  const box = $('#insights');
  const items = state.items;
  if (!items.length) { box.innerHTML = '<p class="empty">Add a few items and your insights show up here.</p>'; return; }
  const spent = items.reduce((s, it) => s + priceOf(it), 0);
  const priced = items.filter((it) => priceOf(it));
  const totalWears = items.reduce((s, it) => s + wearsOf(it.item_id), 0);
  const cats = countBy(items, 'category');
  const has = (c) => items.filter((it) => it.category === c).length;
  const tops = has('Tops') + has('Sweaters'), bottoms = has('Bottoms'), shoes = has('Shoes');
  const combos = tops * bottoms * Math.max(shoes, 1);

  box.innerHTML = `<div class="ins">
    <div class="cards">
      <div class="card"><b>${items.length}</b><span>items</span></div>
      <div class="card"><b>${money(spent)}</b><span>spent${priced.length < items.length ? ` (${priced.length} priced)` : ''}</span></div>
      <div class="card"><b>${priced.length ? money(spent / priced.length) : '–'}</b><span>average price</span></div>
      <div class="card"><b>${totalWears}</b><span>wears logged</span></div>
    </div>
    <h3>Most common colors</h3>${bars(countBy(items, 'color_primary'), 8, true) || '<p class="note">Add colors to see this.</p>'}
    <h3>By category</h3>${bars(cats, 12)}
    <h3>Top brands</h3>${bars(countBy(items, 'brand'), 6) || '<p class="note">Add brands to see this.</p>'}
    <h3>Outfit options</h3>
    <p class="note">${combos ? `You can make about <b>${combos.toLocaleString()}</b> top + bottom${shoes ? ' + shoes' : ''} combinations.` : 'Add tops and bottoms to see combinations.'} ${state.outfits.length} saved outfit${state.outfits.length === 1 ? '' : 's'}.</p>
    <h3>Best value (cost per wear)</h3><div id="ins-value"></div>
    <h3>Most worn</h3><div id="ins-worn"></div>
    <h3>Never worn</h3><div id="ins-never"></div>
    ${prefHidden('declutter') ? '' : '<h3>Declutter ideas</h3><div id="ins-declutter"></div>'}
    <h3>Cleared out</h3><div id="ins-removed"><p class="note">Loading…</p></div>
  </div>`;

  const value = items.filter((it) => priceOf(it) && wearsOf(it.item_id))
    .map((it) => [it, priceOf(it) / wearsOf(it.item_id)]).sort((a, b) => a[1] - b[1]).slice(0, 5);
  const v = $('#ins-value');
  if (value.length) value.forEach(([it, cpw]) => v.appendChild(itemRow(it, money(cpw) + '/wear')));
  else v.innerHTML = '<p class="note">Log wears on items that have a price to see this.</p>';

  const worn = items.filter((it) => wearsOf(it.item_id)).sort((a, b) => wearsOf(b.item_id) - wearsOf(a.item_id)).slice(0, 5);
  const w = $('#ins-worn');
  if (worn.length) worn.forEach((it) => w.appendChild(itemRow(it, wearsOf(it.item_id) + '×')));
  else w.innerHTML = '<p class="note">Tap "Wore it today" on an item, or on an outfit, to start.</p>';

  const never = items.filter((it) => !wearsOf(it.item_id));
  const nv = $('#ins-never');
  nv.innerHTML = `<p class="note">${never.length} of ${items.length} items have no wears logged.</p>`;
  never.sort((a, b) => priceOf(b) - priceOf(a)).slice(0, 5).forEach((it) => nv.appendChild(itemRow(it, priceOf(it) ? money(priceOf(it)) : '')));

  if (!prefHidden('declutter')) renderDeclutter($('#ins-declutter'));

  try {
    if (!insightsExtra) insightsExtra = await api('insights');
    const { removed, removals } = insightsExtra;
    const r = $('#ins-removed');
    if (!removed.length) { r.innerHTML = '<p class="note">Nothing removed yet.</p>'; return; }
    const recovered = removals.filter((x) => String(x.reason).toLowerCase() === 'sold').reduce((s, x) => s + (Number(x.amount_recovered) || 0), 0);
    const donated = removals.filter((x) => String(x.reason).toLowerCase() === 'donated').reduce((s, x) => s + (Number(x.donation_value) || 0), 0);
    const removedSpent = removed.reduce((s, it) => s + priceOf(it), 0);
    r.innerHTML = bars(countBy(removed.map((it) => ({ s: it.status.charAt(0).toUpperCase() + it.status.slice(1) })), 's'), 4)
      + `<p class="note">Recovered ${money(recovered)} from sales${donated ? ` and ${money(donated)} in donation value` : ''}${removedSpent ? `, against ${money(removedSpent)} originally paid` : ''}.</p>`;
  } catch (e) {
    $('#ins-removed').innerHTML = '<p class="note">Connect to see removed items.</p>';
  }
}

// ---------- import orders from email ----------

const MULTI_BRAND = /amazon|nordstrom|macy|target|walmart|zappos|asos|kohl|saks|bloomingdale|ssense|farfetch|shopbop|rei\b|dick'?s|foot ?locker|dsw|tj ?maxx|marshalls|costco|ebay|etsy|poshmark|mercari|revolve|zalando|jcpenney|belk|dillard|neiman|lands.?end|finish line|journeys|famous footwear|backcountry|moosejaw|end clothing|mr ?porter|net-a-porter|thredup|depop|grailed/i;
const CAT_WORDS = [
  ['Shoes', /\b(shoes?|sneakers?|boots?|loafers?|sandals?|slippers?|trainers?|clogs?|heels|flats|oxfords?|derby|mules?|slides?)\b/i],
  ['Outerwear', /\b(jacket|coat|parka|puffer|anorak|windbreaker|vest|gilet|peacoat|trench|shacket|overshirt)\b/i],
  ['Suits & Blazers', /\b(blazer|suit|sport coat|tuxedo)\b/i],
  ['Sweaters', /\b(sweater|cardigan|hoodie|sweatshirt|pullover|crewneck|quarter.?zip|half.?zip|fleece|knit)\b/i],
  ['Dresses', /\b(dress|jumpsuit|romper)\b/i],
  ['Sleepwear & Loungewear', /\b(pajamas?|pyjamas?|sleep|lounge|robe)\b/i],
  ['Activewear', /\b(running|athletic|training|gym|workout|performance|yoga|compression)\b/i],
  ['Bottoms', /\b(pants?|jeans?|chinos?|trousers?|shorts|joggers?|sweatpants|skirts?|leggings?|denim)\b/i],
  ['Bags', /\b(bag|backpack|tote|duffel|wallet|purse|crossbody)\b/i],
  ['Accessories', /\b(hat|cap|beanie|belt|scarf|gloves?|socks?|tie|bow tie|sunglasses|watch|bracelet|necklace|underwear|boxers?|briefs)\b/i],
  ['Tops', /\b(t-?shirt|tee|shirt|polo|henley|tank|top|blouse|oxford|flannel|button.?down|jersey)\b/i],
];
const SUBTYPE = /\b(t-?shirt|tee|polo|henley|tank|blouse|oxford|flannel|shirt|sweater|cardigan|hoodie|sweatshirt|pullover|jacket|coat|parka|vest|blazer|jeans|chinos?|pants|trousers|shorts|joggers|sweatpants|skirt|leggings|dress|sneakers?|boots?|loafers?|sandals?|slippers?|shoes?|socks|hat|cap|beanie|belt|scarf|gloves|backpack|bag|underwear|boxers?|briefs|pajamas)\b/i;
const SIZE_WORDS = { 'extra small': 'XS', 'x-small': 'XS', xsmall: 'XS', small: 'S', medium: 'M', large: 'L', 'extra large': 'XL', 'x-large': 'XL', xlarge: 'XL', 'xx-large': 'XXL', xxl: 'XXL' };

function guessCategory(name) {
  const hit = CAT_WORDS.find(([cat, re]) => re.test(name) && state.settings.categories.includes(cat));
  return hit ? hit[0] : '';
}
function normSize(s) {
  const t = String(s || '').trim();
  const w = SIZE_WORDS[t.toLowerCase()];
  if (w) return w;
  return SIZES.includes(t.toUpperCase()) ? t.toUpperCase() : t;
}
const titleCase = (s) => String(s || '').toLowerCase().replace(/\b[a-z]/g, (c) => c.toUpperCase());

let importOrders = [];
$('#btn-open-import').addEventListener('click', () => {
  if (!state.config) return toast('Connect your closet first.');
  show('import');
});
$('#btn-import-back').addEventListener('click', () => show('settings'));
$('#btn-scan-orders').addEventListener('click', async () => {
  const status = $('#import-status');
  const btn = $('#btn-scan-orders');
  btn.disabled = true;
  $('#import-results').innerHTML = '';
  $('#btn-import-add').hidden = true;
  status.textContent = 'Searching your email for clothing orders… this can take up to a minute.';
  try {
    const { orders } = await api('scanOrders', { days: Number($('#import-days').value), include_done: $('#import-all').checked });
    importOrders = orders;
    renderImport();
    status.textContent = orders.length
      ? `Found ${orders.reduce((n, o) => n + o.items.length, 0)} items in ${orders.length} order emails. Uncheck anything that isn't yours to keep.`
      : 'No new clothing orders found. Orders you already imported or skipped are not shown again.';
  } catch (e) {
    status.textContent = /gmail|permission|authoriz/i.test(e.message)
      ? 'The script needs permission to read email. In Apps Script, run testSetup again and allow Gmail access, then deploy a new version.'
      : 'Search failed: ' + e.message;
  } finally {
    btn.disabled = false;
  }
});

function renderImport() {
  const box = $('#import-results');
  box.innerHTML = '';
  const catOpts = (sel) => '<option value="">Pick a category</option>' + state.settings.categories.map((c) => `<option ${c === sel ? 'selected' : ''}>${esc(c)}</option>`).join('');
  importOrders.forEach((o, oi) => {
    const card = document.createElement('div');
    card.className = 'order';
    card.innerHTML = `<h3>${esc(o.store || 'Order')}</h3><div class="meta">${esc(niceDate(o.date))} · ${esc(o.subject)}</div>`;
    o.items.forEach((it, ii) => {
      it._cat = it._cat ?? guessCategory(it.name);
      it._have = it._have ?? alreadyInCloset(o, it);
      it._on = it._on ?? !it._have;
      const row = document.createElement('div');
      row.className = 'imp';
      row.innerHTML = `<input type="checkbox" ${it._on ? 'checked' : ''} aria-label="Add this item">
        <div>${it.img_url && /^https:\/\//.test(it.img_url) ? `<img class="imp-img" src="${esc(it.img_url)}" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.remove()">` : ''}<div class="nm">${esc(it.name)}</div>
        <div class="dt">${esc([it.color && 'Color ' + it.color, it.size && 'Size ' + it.size, it.price && '$' + it.price, it.qty > 1 && 'Qty ' + it.qty].filter(Boolean).join(' · '))}</div>
        ${it._have ? '<div class="dt have">Already in your closet</div>' : ''}
        ${it.needs_name ? `<input class="imp-name" placeholder="The email only gives a style number. What is it?" value="${esc(it._name || '')}">` : ''}
        <select aria-label="Category">${catOpts(it._cat)}</select></div>`;
      row.querySelector('input').onchange = (e) => { it._on = e.target.checked; updateImportButton(); };
      row.querySelector('select').onchange = (e) => { it._cat = e.target.value; updateImportButton(); };
      const nameBox = row.querySelector('.imp-name');
      if (nameBox) nameBox.oninput = (e) => {
        it._name = e.target.value.trim();
        const g = guessCategory(it._name);
        if (g && !it._catTouched) { it._cat = g; row.querySelector('select').value = g; updateImportButton(); }
      };
      row.querySelector('select').addEventListener('change', () => { it._catTouched = true; });
      card.appendChild(row);
    });
    const skip = document.createElement('button');
    skip.type = 'button';
    skip.className = 'link skip';
    skip.textContent = 'Not clothing, hide this order';
    if (o.also_ids && o.also_ids.length) {
      card.querySelector('.meta').insertAdjacentHTML('beforeend', ` · also in ${o.also_ids.length} later email${o.also_ids.length === 1 ? '' : 's'} (shipping, delivery)`);
    }
    skip.onclick = async () => {
      try { await api('markImported', { message_ids: [o.message_id, ...(o.also_ids || [])] }); } catch {}
      importOrders.splice(oi, 1);
      renderImport();
    };
    card.appendChild(skip);
    box.appendChild(card);
  });
  updateImportButton();
}
function updateImportButton() {
  const chosen = importOrders.flatMap((o) => o.items.filter((it) => it._on));
  const missingCat = chosen.filter((it) => !it._cat).length;
  const btn = $('#btn-import-add');
  btn.hidden = !importOrders.length;
  btn.disabled = !chosen.length || missingCat > 0;
  btn.textContent = missingCat ? `Pick a category for ${missingCat} item${missingCat === 1 ? '' : 's'}` : `Add ${chosen.length} item${chosen.length === 1 ? '' : 's'}`;
}
// Product photos come from the order email through the script (so the browser
// never has to load another site's image into a canvas). Each one becomes a tile:
// white edges trimmed, centered on white.
// Is this piece already in the closet (imported before, or added by hand)?
function alreadyInCloset(o, it) {
  const norm = (v) => String(v || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
  const name = norm(it.name), size = norm(normSize(it.size)), color = norm(it.color);
  return state.items.some((x) => {
    const notes = norm(x.notes);
    return notes.startsWith(name) && norm(x.size) === size
      && (!color || notes.includes(color) || norm(x.color_primary) === color)
      && (!x.store || norm(x.store) === norm(o.store));
  });
}

async function orderPhoto(o, it) {
  try {
    const { image } = await api('orderImage', { message_id: it.img_from || o.message_id, index: it.img_from ? it.img_index : it.index });
    if (!image) return null;
    const bytes = Uint8Array.from(atob(image.base64), (c) => c.charCodeAt(0));
    const img = await loadImage(new Blob([bytes], { type: image.mime }));
    const full = toCanvas(img, 1600);
    return { tile: toTile(full, contentBox(full)), original: encode(full) };
  } catch (e) {
    return null;
  }
}

// Bounding box of the non-white part of an image, so product shots fill the tile.
function contentBox(canvas) {
  const w = canvas.width, h = canvas.height;
  const s = Math.min(1, 400 / Math.max(w, h));
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(w * s)); c.height = Math.max(1, Math.round(h * s));
  const x = c.getContext('2d');
  x.drawImage(canvas, 0, 0, c.width, c.height);
  const d = x.getImageData(0, 0, c.width, c.height).data;
  let minX = c.width, minY = c.height, maxX = -1, maxY = -1;
  for (let y = 0; y < c.height; y++) {
    for (let i = 0; i < c.width; i++) {
      const k = (y * c.width + i) * 4;
      if (d[k] < 238 || d[k + 1] < 238 || d[k + 2] < 238) {
        if (i < minX) minX = i; if (i > maxX) maxX = i;
        if (y < minY) minY = y; if (y > maxY) maxY = y;
      }
    }
  }
  if (maxX < 0) return null;
  const pad = 2;
  return {
    x: Math.max(0, (minX - pad) / s), y: Math.max(0, (minY - pad) / s),
    w: Math.min(w, (maxX - minX + 1 + pad * 2) / s), h: Math.min(h, (maxY - minY + 1 + pad * 2) / s),
  };
}

$('#btn-import-add').addEventListener('click', async () => {
  const btn = $('#btn-import-add');
  btn.disabled = true;
  let added = 0, withPhotos = 0;
  const done = [];
  const total = importOrders.reduce((n, o) => n + o.items.filter((x) => x._on && x._cat).length, 0);
  for (const o of importOrders) {
    for (const it of o.items) {
      if (!it._on || !it._cat) continue;
      $('#import-status').textContent = `Adding ${added + 1} of ${total}${it.img_url ? ' (getting the photo)' : ''}…`;
      const photo = it.img_url ? await orderPhoto(o, it) : null;
      if (photo) withPhotos++;
      const color = matchColor(it.color);
      const label = it._name || (it.needs_name ? '' : it.name);
      const sub = ((it._name || it.name).match(SUBTYPE) || [''])[0];
      const fields = {
        category: it._cat,
        subcategory: sub ? titleCase(sub).replace(/^T-?shirt$|^Tee$/i, 'T-shirt') : '',
        brand: MULTI_BRAND.test(o.store) ? '' : o.store,
        store: o.store,
        color_primary: color,
        size: normSize(it.size),
        price_paid: it.price ? Number(it.price) : '',
        purchase_date: o.date,
        notes: [it._name, it.details || [label, it.color && 'Color: ' + it.color].filter(Boolean).join(' · '), it.qty > 1 ? `Bought ${it.qty}` : ''].filter(Boolean).join(' · ').replace(/\bStyle:?\s*[A-Z0-9_\-.\/]*\d[A-Z0-9_\-.\/]*\s*(·\s*)?/gi, '').replace(/\s*·\s*$/, ''),
      };
      await db.put('queue', { item: { item_id: crypto.randomUUID(), ...fields }, tile: photo ? photo.tile : null, original: photo ? photo.original : null });
      added++;
    }
    done.push(o.message_id, ...(o.also_ids || []));
  }
  try { await api('markImported', { message_ids: done }); } catch {}
  importOrders = [];
  $('#import-results').innerHTML = '';
  btn.hidden = true;
  $('#import-status').textContent = '';
  const noPhoto = added - withPhotos;
  toast(`Added ${added} items${withPhotos ? `, ${withPhotos} with the store's photo` : ''}.${noPhoto ? ` ${noPhoto} need a photo (see Needs details).` : ''}`, null, 5000);
  show('board');
  flushQueue();
  fillPicks();
});


// ---------- segmented panes (Today/Outfits/Trips, Insights/Wishlist) ----------

function wireSeg(segId, onPick) {
  const seg = $('#' + segId);
  const view = seg.closest('.view');
  seg.querySelectorAll('button').forEach((b) => b.addEventListener('click', () => {
    seg.querySelectorAll('button').forEach((x) => x.classList.toggle('on', x === b));
    view.querySelectorAll('[data-pane-box]').forEach((p) => { p.hidden = p.dataset.paneBox !== b.dataset.pane; });
    onPick(b.dataset.pane);
  }));
}
const currentPane = (segId) => ($('#' + segId).querySelector('button.on') || {}).dataset?.pane;
function renderPlan() {
  const pane = currentPane('plan-seg');
  if (pane === 'today') renderToday();
  if (pane === 'outfits') renderOutfits();
  if (pane === 'trips') renderTrips();
}
wireSeg('plan-seg', renderPlan);
wireSeg('ins-seg', (pane) => pane === 'wishlist' ? renderWishlist() : renderInsights());

// ---------- what to wear today ----------

const NEUTRALS = ['black', 'white', 'cream', 'gray', 'grey', 'charcoal', 'navy', 'tan', 'beige', 'brown', 'denim', 'olive', 'khaki'];
const isNeutral = (c) => !c || NEUTRALS.includes(String(c).toLowerCase());
const seasonNow = () => ['Winter', 'Winter', 'Spring', 'Spring', 'Spring', 'Summer', 'Summer', 'Summer', 'Fall', 'Fall', 'Fall', 'Winter'][new Date().getMonth()];
const daysSince = (d) => d ? Math.max(0, Math.round((Date.now() - new Date(d + 'T12:00:00')) / 86400000)) : null;

const WX_KEY = 'closet.weather';
let weather = readJSON(WX_KEY, null);
const WX_CODES = { 0: 'Clear', 1: 'Mostly clear', 2: 'Partly cloudy', 3: 'Cloudy', 45: 'Fog', 48: 'Fog', 51: 'Drizzle', 53: 'Drizzle', 55: 'Drizzle', 61: 'Rain', 63: 'Rain', 65: 'Heavy rain', 66: 'Freezing rain', 67: 'Freezing rain', 71: 'Snow', 73: 'Snow', 75: 'Heavy snow', 77: 'Snow', 80: 'Showers', 81: 'Showers', 82: 'Heavy showers', 85: 'Snow showers', 86: 'Snow showers', 95: 'Thunderstorms', 96: 'Thunderstorms', 99: 'Thunderstorms' };

async function loadWeather(ask) {
  const fresh = weather && Date.now() - weather.at < 60 * 60 * 1000;
  if (fresh && !ask) return weather;
  if (!state.options.weather && !ask) return weather;
  if (!navigator.geolocation) return weather;
  const pos = await new Promise((res, rej) => navigator.geolocation.getCurrentPosition(res, rej, { timeout: 10000, maximumAge: 30 * 60 * 1000 }));
  const lat = pos.coords.latitude.toFixed(2), lon = pos.coords.longitude.toFixed(2);
  const r = await fetch(`https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&current=temperature_2m,weather_code&daily=temperature_2m_max,temperature_2m_min,precipitation_probability_max&temperature_unit=fahrenheit&timezone=auto&forecast_days=1`);
  const d = await r.json();
  weather = {
    at: Date.now(),
    now: Math.round(d.current.temperature_2m), code: d.current.weather_code,
    hi: Math.round(d.daily.temperature_2m_max[0]), lo: Math.round(d.daily.temperature_2m_min[0]),
    rain: d.daily.precipitation_probability_max[0] || 0,
  };
  state.options.weather = true;
  writeJSON(OPTS_KEY, state.options);
  writeJSON(WX_KEY, weather);
  return weather;
}

function renderWeather() {
  const box = $('#weather');
  if (weather && Date.now() - weather.at < 6 * 60 * 60 * 1000) {
    box.innerHTML = `<div><b>${deg(weather.now)}${unit()}</b> ${esc(WX_CODES[weather.code] || '')}<div class="note">High ${deg(weather.hi)}° · Low ${deg(weather.lo)}°${weather.rain >= 30 ? ` · ${weather.rain}% chance of rain or snow` : ''}</div></div>`;
  } else {
    box.innerHTML = `<p class="note">Suggestions use the season (${seasonNow()}). Add the weather for better picks.</p><button type="button" class="secondary small" id="btn-weather">Use my location</button>`;
    $('#btn-weather').onclick = async () => {
      try { await loadWeather(true); renderToday(); }
      catch (e) { toast('Could not get the weather. Check that location is allowed for this app.'); }
    };
  }
}

function feel() {
  const t = weather && Date.now() - weather.at < 6 * 60 * 60 * 1000 ? Math.round((weather.hi + weather.now) / 2) : null;
  if (t == null) return { Winter: 'cold', Spring: 'mild', Summer: 'hot', Fall: 'cool' }[seasonNow()];
  return t < 45 ? 'cold' : t < 62 ? 'cool' : t < 78 ? 'mild' : 'hot';
}

// Weighted pick: favors pieces you haven't worn in a while, and never-worn pieces.
function weightedPick(pool, extra = () => 1) {
  const scored = pool.map((it) => {
    const w = state.wears[it.item_id];
    const since = w && w.last ? daysSince(w.last) : 60;
    const base = (w && w.last === todayStr()) ? 0.05 : Math.min(8, 1 + since / 5) + (w ? 0 : 2);
    return [it, base * extra(it)];
  }).filter(([, w]) => w > 0);
  const total = scored.reduce((s, [, w]) => s + w, 0);
  let r = Math.random() * total;
  for (const [it, w] of scored) { r -= w; if (r <= 0) return it; }
  return scored.length ? scored[scored.length - 1][0] : null;
}

function suggestOutfit() {
  const season = seasonNow();
  const f = feel();
  const ok = (it) => !splitList(it.season).length || splitList(it.season).includes(season);
  const pool = (cats) => state.items.filter((it) => cats.includes(it.category) && ok(it));
  const sub = (it, re) => re.test(String(it.subcategory || '') + ' ' + String(it.notes || ''));
  const pieces = [];

  const dresses = pool(['Dresses']);
  const useDress = dresses.length && Math.random() < 0.25;
  if (useDress) {
    pieces.push(weightedPick(dresses));
  } else {
    const topCats = f === 'cold' || f === 'cool' ? ['Sweaters', 'Tops'] : ['Tops'];
    const top = weightedPick(pool(topCats), (it) => (f === 'cold' && it.category === 'Sweaters' ? 2 : 1) * (f === 'hot' && sub(it, /long sleeve|flannel/i) ? 0.3 : 1));
    if (top) pieces.push(top);
    const bottom = weightedPick(pool(['Bottoms']), (it) => {
      const shorts = sub(it, /short/i);
      const shortsW = f === 'hot' ? (shorts ? 3 : 1) : f === 'cold' ? (shorts ? 0.05 : 1) : (shorts ? 0.4 : 1);
      const colorW = top && !isNeutral(top.color_primary) && !isNeutral(it.color_primary) ? 0.3 : 1;
      return shortsW * colorW;
    });
    if (bottom) pieces.push(bottom);
  }
  const shoes = weightedPick(pool(['Shoes']), (it) => (f === 'cold' || (weather && weather.rain >= 50)) && sub(it, /boot/i) ? 2.5 : (f === 'hot' && sub(it, /boot/i) ? 0.3 : 1));
  if (shoes) pieces.push(shoes);
  if (f === 'cold' || f === 'cool' || (weather && weather.rain >= 50)) {
    const outer = weightedPick(pool(['Outerwear']), (it) => f === 'cold' && sub(it, /coat|parka|puffer/i) ? 3 : 1);
    if (outer) pieces.push(outer);
  }
  return pieces.filter(Boolean);
}

let todayPick = null;
function bestSavedOutfit() {
  const scored = state.outfits.map((o) => {
    const pieces = o.item_ids.map(itemById).filter(Boolean);
    if (pieces.length < 2) return null;
    const last = Math.max(...pieces.map((p) => (state.wears[p.item_id] && state.wears[p.item_id].last) ? new Date(state.wears[p.item_id].last).getTime() : 0));
    const since = last ? (Date.now() - last) / 86400000 : 99;
    if (since < 5) return null;
    return [o, pieces, (Number(o.rating) || 3) + Math.min(since, 30) / 10];
  }).filter(Boolean).sort((a, b) => b[2] - a[2]);
  return scored[0] || null;
}

function suggestionCard(title, why, pieces, actions) {
  const card = document.createElement('div');
  card.className = 'suggest';
  card.innerHTML = `<h3>${esc(title)}</h3><div class="why">${esc(why)}</div><div class="row"></div><div class="actions"></div>`;
  pieces.forEach((p) => { const m = miniTile(p); m.onclick = () => openEdit(p); card.querySelector('.row').appendChild(m); });
  actions.forEach(([label, fn, primary]) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = primary ? 'primary small-primary' : 'secondary small';
    b.textContent = label;
    b.onclick = () => fn(b);
    card.querySelector('.actions').appendChild(b);
  });
  return card;
}

async function wearPieces(pieces, btn, outfitId) {
  btn.disabled = true;
  try {
    await logWear(pieces.map((p) => p.item_id), outfitId);
    btn.textContent = 'Worn today ✓';
    toast(`Logged ${pieces.length} pieces for today.`);
  } catch (e) {
    btn.disabled = false;
    toast(navigator.onLine ? 'Could not log it: ' + e.message : 'Logging wears needs a connection.');
  }
}

async function renderToday() {
  renderWeather();
  if (state.options.weather) loadWeather(false).then(() => renderWeather()).catch(() => {});
  const box = $('#today');
  box.innerHTML = '';
  if (state.items.length < 2) { box.innerHTML = '<p class="empty">Add a few tops, bottoms and shoes to get outfit ideas.</p>'; return; }
  if (!todayPick || !todayPick.every((p) => itemById(p.item_id))) todayPick = suggestOutfit();
  const f = feel();
  const why = [`${seasonNow()}`, { cold: 'cold out', cool: 'cool out', mild: 'mild out', hot: 'hot out' }[f], 'favors pieces you haven\'t worn lately'].join(' · ');
  if (todayPick.length) {
    box.appendChild(suggestionCard('Idea for today', why, todayPick, [
      ['Shuffle', () => { todayPick = suggestOutfit(); renderToday(); }],
      ['Save', () => openOutfitFrom(todayPick)],
      ['Wear this', (b) => wearPieces(todayPick, b), true],
    ]));
  } else {
    box.innerHTML = '<p class="empty">Nothing in season to suggest. Check the Season tags on your items.</p>';
  }
  const saved = bestSavedOutfit();
  if (saved) {
    const [o, pieces] = saved;
    box.appendChild(suggestionCard(`From your outfits: ${o.name || 'Untitled'}`, [stars(Number(o.rating)), o.occasion, 'not worn in a while'].filter(Boolean).join(' · '), pieces, [
      ['Wear this', (b) => wearPieces(pieces, b, o.outfit_id), true],
    ]));
  }
}

function openOutfitFrom(pieces) {
  openOutfit(null);
  pieces.forEach((p) => outfitDraft.item_ids.add(p.item_id));
  renderPicker();
}

// ---------- trips / packing lists ----------

let tripDraft = null;
const tripDays = (a, b) => (a && b) ? Math.max(1, Math.round((new Date(b) - new Date(a)) / 86400000) + 1) : 0;

function renderTrips() {
  const list = $('#trip-list');
  list.innerHTML = '';
  const trips = [...state.trips].sort((a, b) => String(a.start_date || '9').localeCompare(String(b.start_date || '9')));
  $('#trips-empty').hidden = trips.length > 0;
  for (const t of trips) {
    const total = t.item_ids.filter(itemById).length;
    const packed = t.packed_ids.filter((id) => t.item_ids.includes(id) && itemById(id)).length;
    const card = document.createElement('div');
    card.className = 'trip-card';
    const dates = [t.start_date && niceDate(t.start_date), t.end_date && niceDate(t.end_date)].filter(Boolean).join(' – ');
    card.innerHTML = `<h3>${esc(t.name)}</h3><div class="meta">${esc(dates || 'No dates')} · ${packed} of ${total} packed</div>
      <div class="progress"><i style="width:${total ? (packed / total) * 100 : 0}%"></i></div>
      <div class="actions"><button type="button" class="secondary small">Open packing list</button></div>`;
    card.querySelector('button').onclick = () => openTrip(t);
    list.appendChild(card);
  }
}

function openTrip(t) {
  tripDraft = {
    trip_id: t ? t.trip_id : '',
    item_ids: new Set(t ? t.item_ids.filter(itemById) : []),
    packed_ids: new Set(t ? t.packed_ids : []),
  };
  const f = $('#trip-form');
  f.reset();
  f.name.value = t ? t.name : '';
  f.start_date.value = t ? t.start_date || '' : '';
  f.end_date.value = t ? t.end_date || '' : '';
  f.notes.value = t ? t.notes || '' : '';
  $('#trip-title').textContent = t ? t.name : 'New trip';
  $('#btn-archive-trip').hidden = !t;
  $('#trip-add-outfit').innerHTML = '<option value="">Choose an outfit…</option>'
    + state.outfits.map((o) => `<option value="${esc(o.outfit_id)}">${esc(o.name || 'Untitled')}</option>`).join('');
  renderTripLists();
  show('trip');
}

function tripHint() {
  const f = $('#trip-form');
  const days = tripDays(f.start_date.value, f.end_date.value);
  $('#trip-hint').textContent = days
    ? `${days} day${days === 1 ? '' : 's'}: about ${Math.min(days, 7)} tops, ${Math.max(1, Math.ceil(days / 3))} bottoms and ${days > 3 ? '2' : '1–2'} pairs of shoes.`
    : '';
}

function renderTripLists() {
  tripHint();
  const box = $('#trip-checklist');
  box.innerHTML = '';
  const chosen = [...tripDraft.item_ids].map(itemById).filter(Boolean);
  const packed = chosen.filter((it) => tripDraft.packed_ids.has(it.item_id)).length;
  $('#trip-count').textContent = chosen.length ? `${packed} of ${chosen.length} packed` : '';
  if (!chosen.length) box.innerHTML = '<p class="note">Add pieces below, or add a saved outfit.</p>';
  const cats = [...new Set(chosen.map((it) => it.category))];
  for (const cat of cats) {
    box.insertAdjacentHTML('beforeend', `<div class="cat-label">${esc(cat)}</div>`);
    chosen.filter((it) => it.category === cat).forEach((it) => {
      const row = document.createElement('label');
      const on = tripDraft.packed_ids.has(it.item_id);
      row.className = 'check-row' + (on ? ' done' : '');
      row.innerHTML = `<input type="checkbox" ${on ? 'checked' : ''}><span class="grow">${esc([it.color_primary, it.brand, it.subcategory || it.category].filter(Boolean).join(' '))}</span><button type="button" class="x" aria-label="Remove from trip">×</button>`;
      row.insertBefore(miniTile(it), row.querySelector('.grow'));
      row.querySelector('input').onchange = (e) => {
        e.target.checked ? tripDraft.packed_ids.add(it.item_id) : tripDraft.packed_ids.delete(it.item_id);
        row.classList.toggle('done', e.target.checked);
        $('#trip-count').textContent = `${chosen.filter((x) => tripDraft.packed_ids.has(x.item_id)).length} of ${chosen.length} packed`;
        if (tripDraft.trip_id) saveTrip(true);
      };
      row.querySelector('.x').onclick = (e) => {
        e.preventDefault();
        tripDraft.item_ids.delete(it.item_id);
        tripDraft.packed_ids.delete(it.item_id);
        renderTripLists();
      };
      box.appendChild(row);
    });
  }
  buildPicker($('#trip-picker'), tripDraft.item_ids, renderTripChecklistOnly);
}
function renderTripChecklistOnly() {
  const y = window.scrollY;
  renderTripLists();
  window.scrollTo(0, y);
}

let tripSaveTimer = null;
async function saveTrip(quiet) {
  const f = $('#trip-form');
  const payload = {
    trip_id: tripDraft.trip_id || undefined,
    name: f.name.value.trim() || 'Trip',
    start_date: f.start_date.value, end_date: f.end_date.value, notes: f.notes.value.trim(),
    item_ids: [...tripDraft.item_ids], packed_ids: [...tripDraft.packed_ids].filter((id) => tripDraft.item_ids.has(id)),
  };
  if (quiet) {
    clearTimeout(tripSaveTimer);
    return new Promise((resolve) => { tripSaveTimer = setTimeout(() => saveTripNow(payload, true).then(resolve), 600); });
  }
  return saveTripNow(payload, false);
}
async function saveTripNow(payload, quiet) {
  try {
    const { trip } = await api('trip', { trip: payload });
    tripDraft.trip_id = trip.trip_id;
    state.trips = state.trips.filter((t) => t.trip_id !== trip.trip_id).concat(trip);
    writeJSON('closet.trips', state.trips);
    $('#btn-archive-trip').hidden = false;
    return true;
  } catch (e) {
    toast(navigator.onLine ? 'Could not save the trip: ' + e.message : 'Saving trips needs a connection.');
    return false;
  }
}
['start_date', 'end_date'].forEach((n) => $('#trip-form').elements[n].addEventListener('change', tripHint));
$('#trip-add-outfit').addEventListener('change', (e) => {
  const o = state.outfits.find((x) => x.outfit_id === e.target.value);
  if (o) o.item_ids.filter(itemById).forEach((id) => tripDraft.item_ids.add(id));
  e.target.value = '';
  renderTripLists();
});
$('#btn-new-trip').addEventListener('click', () => openTrip(null));
$('#btn-cancel-trip').addEventListener('click', () => { show('outfits'); });
$('#trip-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  $('#btn-save-trip').disabled = true;
  const ok = await saveTrip(false);
  $('#btn-save-trip').disabled = false;
  if (ok) { toast('Trip saved.'); show('outfits'); }
});
$('#btn-archive-trip').addEventListener('click', async () => {
  if (!tripDraft.trip_id || !confirm('Delete this trip? Your clothes stay in your closet.')) return;
  try {
    await api('trip', { trip: { trip_id: tripDraft.trip_id, archive: true } });
    state.trips = state.trips.filter((t) => t.trip_id !== tripDraft.trip_id);
    writeJSON('closet.trips', state.trips);
    toast('Trip deleted.');
    show('outfits');
  } catch (err) { toast('Could not delete: ' + err.message); }
});

// ---------- declutter ideas (shown in Insights) ----------

function declutterList(months) {
  const cutoff = months * 30.4;
  return state.items.filter((it) => {
    const w = state.wears[it.item_id];
    if (w && w.last) return daysSince(w.last) >= cutoff;
    const added = String(it.date_added || '').slice(0, 10);
    return added && daysSince(added) >= cutoff;
  }).sort((a, b) => priceOf(a) - priceOf(b));
}

function renderDeclutter(box) {
  const months = Number(state.options.declutterMonths || 12);
  box.innerHTML = `<select class="ins-select" aria-label="Time without wearing">
      <option value="6" ${months === 6 ? 'selected' : ''}>Not worn in 6 months</option>
      <option value="12" ${months === 12 ? 'selected' : ''}>Not worn in 12 months</option>
      <option value="24" ${months === 24 ? 'selected' : ''}>Not worn in 2 years</option>
    </select><div class="dl"></div>`;
  box.querySelector('select').onchange = (e) => {
    state.options.declutterMonths = Number(e.target.value);
    writeJSON(OPTS_KEY, state.options);
    renderDeclutter(box);
  };
  const list = declutterList(months);
  const dl = box.querySelector('.dl');
  if (!list.length) {
    dl.innerHTML = '<p class="note">Nothing to clear out. Items count once they have gone this long without a logged wear.</p>';
    return;
  }
  dl.innerHTML = `<p class="note">${list.length} item${list.length === 1 ? '' : 's'} to think about. Tap one to donate, sell or keep it.</p>`;
  list.slice(0, 12).forEach((it) => {
    const w = state.wears[it.item_id];
    const row = itemRow(it, w && w.last ? niceDate(w.last) : 'never');
    row.onclick = async () => { await openEdit(it); openRemove(); };
    dl.appendChild(row);
  });
}

// ---------- wishlist ----------

const BASICS = [
  { name: 'White T-shirt', category: 'Tops', color: 'White', has: (i) => i.category === 'Tops' && /white/i.test(i.color_primary) },
  { name: 'Black T-shirt', category: 'Tops', color: 'Black', has: (i) => i.category === 'Tops' && /black/i.test(i.color_primary) },
  { name: 'Blue jeans', category: 'Bottoms', color: 'Denim', has: (i) => i.category === 'Bottoms' && (/jean|denim/i.test(i.subcategory + ' ' + i.notes + ' ' + i.material) || /denim/i.test(i.color_primary)) },
  { name: 'Neutral trousers or chinos', category: 'Bottoms', color: 'Tan', has: (i) => i.category === 'Bottoms' && !/jean|denim|short/i.test(i.subcategory + ' ' + i.notes) && isNeutral(i.color_primary) && i.color_primary },
  { name: 'Neutral sweater', category: 'Sweaters', color: 'Gray', has: (i) => i.category === 'Sweaters' && isNeutral(i.color_primary) },
  { name: 'Everyday jacket', category: 'Outerwear', color: '', has: (i) => i.category === 'Outerwear' },
  { name: 'Warm winter coat', category: 'Outerwear', color: '', has: (i) => i.category === 'Outerwear' && /coat|parka|puffer|down/i.test(i.subcategory + ' ' + i.notes) },
  { name: 'White sneakers', category: 'Shoes', color: 'White', has: (i) => i.category === 'Shoes' && /white/i.test(i.color_primary) },
  { name: 'Boots', category: 'Shoes', color: 'Brown', has: (i) => i.category === 'Shoes' && /boot/i.test(i.subcategory + ' ' + i.notes) },
  { name: 'Blazer', category: 'Suits & Blazers', color: 'Navy', has: (i) => i.category === 'Suits & Blazers' },
  { name: 'Belt', category: 'Accessories', color: 'Brown', has: (i) => i.category === 'Accessories' && /belt/i.test(i.subcategory + ' ' + i.notes) },
];

let wishEditing = null;
function openWish(w, preset) {
  wishEditing = w || null;
  const f = $('#wish-form');
  f.reset();
  f.category.innerHTML = '<option value=""></option>' + state.settings.categories.map((c) => `<option>${esc(c)}</option>`).join('');
  f.color.innerHTML = '<option value=""></option>' + state.settings.colors.map((c) => `<option>${esc(c)}</option>`).join('');
  const src = w || preset || {};
  ['name', 'category', 'brand', 'size', 'color', 'target_price', 'link', 'notes'].forEach((k) => { if (src[k] != null) f.elements[k].value = src[k]; });
  $('#wish-title').textContent = w ? 'Edit wish' : 'Add to wishlist';
  $('#btn-archive-wish').hidden = !w;
  $('#wish-sheet').hidden = false;
}
const closeWish = () => { $('#wish-sheet').hidden = true; };
$('#btn-new-wish').addEventListener('click', () => openWish(null));
$('#btn-cancel-wish').addEventListener('click', closeWish);
$('#wish-sheet').addEventListener('click', (e) => { if (e.target.id === 'wish-sheet') closeWish(); });

async function saveWish(payload) {
  const { wish } = await api('wish', { wish: payload });
  state.wishlist = state.wishlist.filter((x) => x.wish_id !== wish.wish_id);
  if (wish.status !== 'archived') state.wishlist.push(wish);
  writeJSON('closet.wishlist', state.wishlist);
  return wish;
}
$('#wish-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const f = Object.fromEntries(new FormData(e.target).entries());
  try {
    await saveWish({ ...f, wish_id: wishEditing ? wishEditing.wish_id : undefined, status: wishEditing ? wishEditing.status : 'active' });
    closeWish();
    renderWishlist();
    toast('Saved to your wishlist.');
  } catch (err) { toast(navigator.onLine ? 'Could not save: ' + err.message : 'The wishlist needs a connection.'); }
});
$('#btn-archive-wish').addEventListener('click', async () => {
  if (!wishEditing) return;
  try {
    await api('wish', { wish: { wish_id: wishEditing.wish_id, archive: true } });
    state.wishlist = state.wishlist.filter((x) => x.wish_id !== wishEditing.wish_id);
    writeJSON('closet.wishlist', state.wishlist);
    closeWish();
    renderWishlist();
  } catch (err) { toast('Could not delete: ' + err.message); }
});

async function boughtWish(w) {
  try { await saveWish({ ...w, status: 'bought' }); } catch (err) { return toast('Could not update: ' + err.message); }
  leaveEdit();
  resetForm();
  await fillFormFrom({
    category: w.category || state.settings.categories[0], brand: w.brand, size: w.size,
    color_primary: state.settings.colors.includes(w.color) ? w.color : '',
    price_paid: '', notes: w.name, purchase_date: todayStr(),
  }, []);
  $('#add-title').textContent = 'Add item (from wishlist)';
  show('add', true);
  toast('Nice! Add the price you paid and a photo.');
}

function renderWishlist() {
  const list = $('#wish-list');
  list.innerHTML = '';
  const active = state.wishlist.filter((w) => w.status !== 'bought');
  if (!active.length) list.innerHTML = '<p class="empty">Nothing on your wishlist yet.</p>';
  for (const w of active) {
    const card = document.createElement('div');
    card.className = 'wish-card';
    const details = [w.category, w.color, w.brand, w.size && 'Size ' + w.size, w.target_price && 'Target ' + money(Number(w.target_price))].filter(Boolean).join(' · ');
    card.innerHTML = `<h3>${esc(w.name)}</h3><div class="meta">${esc(details)}${w.notes ? '<br>' + esc(w.notes) : ''}</div><div class="actions"></div>`;
    const acts = card.querySelector('.actions');
    if (/^https?:\/\//i.test(w.link || '')) {
      const a = document.createElement('a');
      a.className = 'secondary'; a.href = w.link; a.target = '_blank'; a.rel = 'noopener noreferrer'; a.textContent = 'Open link';
      acts.appendChild(a);
    }
    [['Edit', () => openWish(w)], ['Bought it', () => boughtWish(w)]].forEach(([label, fn]) => {
      const b = document.createElement('button'); b.type = 'button'; b.className = 'secondary small'; b.textContent = label; b.onclick = fn; acts.appendChild(b);
    });
    list.appendChild(card);
  }

  const gaps = $('#wish-gaps');
  const missing = BASICS.filter((b) => state.settings.categories.includes(b.category))
    .filter((b) => !state.items.some((i) => b.has({ ...i, subcategory: i.subcategory || '', notes: i.notes || '', material: i.material || '', color_primary: i.color_primary || '' })))
    .filter((b) => !state.wishlist.some((w) => w.name.toLowerCase() === b.name.toLowerCase()));
  gaps.innerHTML = missing.length ? '' : '<p class="note">You have all the everyday basics covered.</p>';
  missing.forEach((b) => {
    const row = document.createElement('div');
    row.className = 'gap-row';
    row.innerHTML = `<span>${esc(b.name)}</span><button type="button" class="secondary small">+ Wishlist</button>`;
    row.querySelector('button').onclick = () => openWish(null, { name: b.name, category: b.category, color: b.color });
    gaps.appendChild(row);
  });

  const bought = state.wishlist.filter((w) => w.status === 'bought');
  $('#wish-bought').innerHTML = bought.length
    ? `<h3 class="pick-head">Bought</h3>` + bought.map((w) => `<div class="gap-row"><span>${esc(w.name)}</span><span class="note">✓</span></div>`).join('')
    : '';
}

// ---------- view hooks ----------

window.onShow = (view) => {
  if (view === 'outfits') renderPlan();
  if (view === 'insights') currentPane('ins-seg') === 'wishlist' ? renderWishlist() : renderInsights();
};
window.onDataChanged = () => {
  insightsExtra = null;
  if (!$('#view-outfits').hidden) renderPlan();
  if (!$('#view-insights').hidden) window.onShow('insights');
};

// ======================= User customizations + suggestions =======================

const MAINTAINER = 'Max';
const TILE_SIZES = { small: '80px', medium: '104px', large: '164px' };
const ACCENTS = {
  black: '#1c1c1e', navy: '#1f2a44', blue: '#2f6fd6', 'light blue': '#4a9be0', teal: '#178a86', green: '#2f7d4a',
  olive: '#5f6b2f', red: '#c8312b', burgundy: '#6d1f2c', pink: '#d9578a', purple: '#7b4fa0', orange: '#e07b24',
  brown: '#7a4a2a', gold: '#b8892b', gray: '#636366', grey: '#636366',
  'dark blue': '#1f3a7a', 'dark green': '#1f5a35', 'light pink': '#e48aa8', lavender: '#8e7cc3', mint: '#3aa889', coral: '#e8664f',
};
const FEATURES = { today: 'Today', trips: 'Trips', wishlist: 'Wishlist', declutter: 'Declutter ideas' };
const TAB_NAMES = { closet: 'board', board: 'board', outfits: 'outfits', outfit: 'outfits', today: 'outfits', insights: 'insights', wishlist: 'insights', add: 'add', camera: 'add' };

const prefs = () => (state.settings && state.settings.prefs) || {};
const prefHidden = (f) => (prefs().hide || []).includes(f);
const deg = (f) => prefs().tempUnit === 'C' ? Math.round((f - 32) * 5 / 9) : f;
const unit = () => prefs().tempUnit === 'C' ? '°C' : '°F';

function applyPrefs(p = prefs()) {
  const root = document.documentElement;
  const title = p.title || 'Closet';
  $('.topbar h1').textContent = title;
  document.title = title;
  root.dataset.theme = p.theme === 'dark' ? 'dark' : 'light';
  root.style.setProperty('--tile', TILE_SIZES[p.tileSize] || TILE_SIZES.medium);
  if (p.accent) { root.style.setProperty('--accent', p.accent); delete root.dataset.accentDefault; }
  else { root.style.removeProperty('--accent'); root.dataset.accentDefault = ''; }
  // Hidden features
  const planBtn = (pane) => $(`#plan-seg [data-pane=${pane}]`);
  planBtn('today').hidden = prefHidden('today');
  planBtn('trips').hidden = prefHidden('trips');
  $('#ins-seg [data-pane=wishlist]').hidden = prefHidden('wishlist');
  $('#ins-seg').hidden = prefHidden('wishlist');
  const on = $('#plan-seg button.on');
  if (on && on.hidden) $('#plan-seg [data-pane=outfits]').click();
  const insOn = $('#ins-seg button.on');
  if (insOn && insOn.hidden) $('#ins-seg [data-pane=insights]').click();
  document.querySelectorAll('.maintainer').forEach((el) => { el.textContent = MAINTAINER; });
}

function sortItems(list) {
  const by = prefs().sort;
  const key = {
    newest: (it) => String(it.date_added || ''),
    added: (it) => String(it.date_added || ''),
    brand: (it) => String(it.brand || '~').toLowerCase(),
    color: (it) => String(it.color_primary || '~').toLowerCase(),
    price: (it) => Number(it.price_paid) || 0,
  }[by];
  if (!key) return list;
  const out = [...list].sort((a, b) => {
    const x = key(a), y = key(b);
    return typeof x === 'number' ? x - y : x.localeCompare(y);
  });
  return by === 'newest' || by === 'price' ? out.reverse() : out;
}

// ---------- turning a typed or spoken suggestion into changes ----------

const clean = (v) => String(v || '').replace(/^(the|a|an)\s+/i, '').replace(/["“”'.!?]+$/g, '').replace(/^["“”']+/, '').trim();
const titleWords = (v) => clean(v).replace(/\b([a-z])([a-z']*)/g, (w, f, r, i) => (i > 0 && /^(and|or|of|the|for|to|&)$/.test(w)) ? w : f.toUpperCase() + r);
const findIn = (list, v) => list.find((x) => x.toLowerCase() === clean(v).toLowerCase());
const plural = (v) => {
  const c = clean(v);
  return findIn(state.settings.categories, c) || findIn(state.settings.categories, c + 's') || findIn(state.settings.categories, c.replace(/s$/i, '')) || '';
};

function parseClause(raw) {
  const c = raw.trim().replace(/^(and|also|then|plus|ok|okay)\s+/i, '').replace(/^(please|can you|could you|i want to|i'd like to|i would like to|let's|lets|we should|maybe)\s+/i, '').replace(/\s+please$/i, '').trim();
  const t = c.toLowerCase();
  if (!t) return null;
  let m;
  const P = (key, value, label) => ({ change: { type: 'setPref', key, value }, label });
  const featureOf = (s) => Object.keys(FEATURES).find((k) => new RegExp('\\b' + k + '\\b').test(s));

  // hide / show features (checked before "remove category")
  if ((m = t.match(/^(hide|turn off|remove|get rid of|disable)\s+(?:the\s+)?(today|trips?|wish ?list|declutter)\b/))) {
    const f = featureOf(m[2].replace(/\s/g, '').replace(/^trip$/, 'trips'));
    if (f) return P('hide', [...new Set([...(prefs().hide || []), f])], `Hide ${FEATURES[f]}`);
  }
  if ((m = t.match(/^(show|turn on|bring back|enable|unhide)\s+(?:the\s+)?(today|trips?|wish ?list|declutter)\b/))) {
    const f = featureOf(m[2].replace(/\s/g, '').replace(/^trip$/, 'trips'));
    if (f) return P('hide', (prefs().hide || []).filter((x) => x !== f), `Show ${FEATURES[f]}`);
  }
  // categories, colors, removal reasons
  if ((m = t.match(/^(?:add|create|make|new)\s+(?:a\s+|an\s+)?(?:new\s+)?(category|section|colou?r|removal reason|reason)\s+(?:for\s+|called\s+|named\s+|of\s+)?(.+)$/))
    || (m = t.match(/^(?:add|create)\s+(.+?)\s+(?:as\s+)?(?:a\s+|an\s+)?(?:new\s+)?(category|section|colou?r|removal reason)$/))) {
    const [kindRaw, val] = /category|section|colou?r|reason/.test(m[1]) && !/category|section|colou?r|reason/.test(m[2]) ? [m[1], m[2]] : [m[2], m[1]];
    const kind = /colou?r/.test(kindRaw) ? 'Color' : /reason/.test(kindRaw) ? 'Reason' : 'Category';
    const value = titleWords(val);
    if (!value) return null;
    const list = kind === 'Color' ? state.settings.colors : kind === 'Reason' ? state.settings.removalReasons : state.settings.categories;
    if (findIn(list, value)) return { note: `${value} is already a ${kind.toLowerCase()}.` };
    return { change: { type: 'add' + kind, value }, label: `Add the ${kind === 'Reason' ? 'removal reason' : kind.toLowerCase()} "${value}"` };
  }
  if ((m = t.match(/^(?:remove|delete|get rid of|drop)\s+(?:the\s+)?(.+?)\s+(category|section|colou?r)$/))
    || (m = t.match(/^(?:remove|delete|get rid of|drop)\s+(?:the\s+)?(category|section|colou?r)\s+(.+)$/))) {
    const [kindRaw, val] = /category|section|colou?r/.test(m[1]) && !/category|section|colou?r/.test(m[2]) ? [m[1], m[2]] : [m[2], m[1]];
    const isColor = /colou?r/.test(kindRaw);
    const found = isColor ? findIn(state.settings.colors, val) : plural(val);
    if (!found) return { note: `There's no ${isColor ? 'color' : 'category'} called "${titleWords(val)}".` };
    if (!isColor && state.items.some((it) => it.category === found)) return { note: `"${found}" still has items, so it can't be removed. Move those items first.` };
    return { change: { type: isColor ? 'removeColor' : 'removeCategory', value: found }, label: `Remove the ${isColor ? 'color' : 'category'} "${found}"` };
  }
  if ((m = t.match(/^(?:move|put|show)\s+(?:the\s+)?(.+?)\s+(?:category\s+|section\s+)?(?:to\s+)?(?:the\s+)?(?:at\s+the\s+)?(top|first|beginning|start|front|bottom|last|end)\b/))) {
    const found = plural(m[1]);
    if (found) {
      const first = /top|first|beginning|start|front/.test(m[2]);
      return { change: { type: 'moveCategory', value: found, position: first ? 'first' : 'last' }, label: `Move ${found} to the ${first ? 'top' : 'bottom'}` };
    }
  }
  if ((m = t.match(/^(?:move|put)\s+(?:the\s+)?(.+?)\s+(?:right\s+)?(?:after|below|under)\s+(?:the\s+)?(.+)$/))) {
    const a = plural(m[1]), b = plural(m[2]);
    if (a && b) return { change: { type: 'moveCategory', value: a, after: b }, label: `Move ${a} after ${b}` };
  }
  // app title
  if ((m = c.match(/^(?:rename|call|name)\s+(?:the\s+)?(?:app|it|closet|title)\s+(?:to\s+)?(.+)$/i)) || (m = c.match(/^change\s+(?:the\s+)?(?:app'?s?\s+)?(?:title|name)\s+to\s+(.+)$/i))) {
    const v = clean(m[1]).slice(0, 30);
    if (v) return P('title', v, `Rename the app to "${v}"`);
  }
  // theme
  if ((/\b(dark|night)\s*(mode|theme)\b/.test(t) || /^(go |switch to |use |make it |turn on )?dark$/.test(t)) && !/\b(turn off|no|disable)\b/.test(t)) return P('theme', 'dark', 'Switch to dark mode');
  if (/\b(light\s*(mode|theme)|turn off dark( mode)?|white background)\b/.test(t)) return P('theme', 'light', 'Switch to light mode');
  // tile size
  if (/\b(bigger|larger|large|huge)\b.*\b(tiles?|pictures?|photos?|images?|squares?|items?)\b|\b(tiles?|pictures?|photos?)\b.*\b(bigger|larger)\b/.test(t)) return P('tileSize', 'large', 'Show bigger pictures (2 across)');
  if (/\b(smaller|small|tiny|more per (row|screen)|fit more)\b.*\b(tiles?|pictures?|photos?|images?|squares?|items?|screen|row)?/.test(t) && /tile|picture|photo|image|square|item|screen|row|fit/.test(t)) return P('tileSize', 'small', 'Show smaller pictures (4 across)');
  if (/\b(normal|medium|default|regular)\b.*\b(tiles?|pictures?|photos?|size)\b/.test(t)) return P('tileSize', 'medium', 'Show normal-size pictures (3 across)');
  // temperature
  if (/\b(celsius|centigrade|°c)\b/.test(t)) return P('tempUnit', 'C', 'Show temperatures in °C');
  if (/\b(fahrenheit|°f)\b/.test(t)) return P('tempUnit', 'F', 'Show temperatures in °F');
  // start tab
  if ((m = t.match(/\b(?:open|start|launch|begin|land)\s+(?:on|to|with|in|at)\s+(?:the\s+)?(closet|board|outfits?|today|insights|wishlist|add|camera)\b/))) {
    const tab = TAB_NAMES[m[1]];
    const name = { board: 'Closet', outfits: 'Outfits', insights: 'Insights', add: 'Add item' }[tab];
    return P('startTab', tab, `Open the app on ${name}`);
  }
  // sorting
  if ((m = t.match(/\b(?:sort|order|arrange)\b.*?\b(newest|recent|latest|oldest|brand|colou?r|price|cheapest|expensive)\b/))) {
    const k = m[1];
    const v = /newest|recent|latest/.test(k) ? 'newest' : k === 'oldest' ? 'added' : /colou?r/.test(k) ? 'color' : /price|cheap|expens/.test(k) ? 'price' : 'brand';
    const label = { newest: 'newest first', added: 'oldest first', color: 'color', price: 'price, highest first', brand: 'brand' }[v];
    return P('sort', v, `Sort items by ${label}`);
  }
  // accent color
  if ((m = t.match(/\b(?:accent|button|buttons|main|theme|highlight)\s*colou?r?\s+(?:to\s+|is\s+)?([a-z ]+)$/)) || (m = t.match(/\bmake\s+(?:the\s+)?(?:buttons?|app|accent)\s+([a-z ]+)$/))) {
    const name = clean(m[1]).toLowerCase();
    if (ACCENTS[name]) return P('accent', ACCENTS[name], `Make the buttons ${name}`);
    if (/default|black|normal/.test(name)) return P('accent', '', 'Use the default button color');
  }
  return null;
}

function parseSuggestion(text) {
  const parts = String(text || '')
    .split(/[\n;!?]+|\.(?=\s|$)|,|\s+(?:also|then|plus)\s+|\s+and\s+(?=(?:also\s+|then\s+)?(?:please\s+)?(?:add|create|remove|delete|move|put|make|use|hide|show|open|start|sort|rename|call|change|switch|turn|go|dark|light|night|bigger|smaller|larger|celsius|fahrenheit|i)\b)/i)
    .map((p) => p.trim()).filter(Boolean);
  const changes = [], labels = [], notes = [], leftover = [];
  parts.forEach((p) => {
    const r = parseClause(p);
    if (r && r.change) { changes.push(r.change); labels.push(r.label); }
    else if (r && r.note) notes.push(r.note);
    else leftover.push(p);
  });
  return { changes, labels, notes, leftover };
}

// ---------- suggestion UI ----------

let pendingSuggestion = null;

function renderSuggestPreview() {
  const box = $('#suggest-preview');
  const s = pendingSuggestion;
  if (!s) { box.innerHTML = ''; return; }
  const li = (arr, cls) => arr.map((x) => `<li${cls ? ` class="${cls}"` : ''}>${esc(x)}</li>`).join('');
  box.innerHTML = `<div class="preview">
    ${s.labels.length ? `<h4>Changes now:</h4><ul>${li(s.labels)}</ul>` : ''}
    ${s.notes.length ? `<ul>${li(s.notes, 'later')}</ul>` : ''}
    ${s.leftover.length ? `<h4>Needs an app update, so it goes to ${esc(MAINTAINER)}:</h4><ul>${li(s.leftover.map((x) => `"${x}"`), 'later')}</ul>` : `<p class="note">${esc(MAINTAINER)} gets a copy of this suggestion too.</p>`}
    <div class="suggest-row"><button type="button" class="secondary small" id="btn-suggest-cancel">Cancel</button><button type="button" class="primary" id="btn-suggest-go">${s.labels.length ? 'Apply now' : 'Send to ' + esc(MAINTAINER)}</button></div>
  </div>`;
  $('#btn-suggest-cancel').onclick = () => { pendingSuggestion = null; renderSuggestPreview(); };
  $('#btn-suggest-go').onclick = submitSuggestion;
}

$('#btn-suggest').addEventListener('click', () => {
  if (!state.config) return toast('Connect your closet first.');
  const text = $('#suggest-text').value.trim();
  if (!text) return toast('Type or say a suggestion first.');
  pendingSuggestion = { text, ...parseSuggestion(text) };
  renderSuggestPreview();
});

async function submitSuggestion() {
  const s = pendingSuggestion;
  if (!s) return;
  const btn = $('#btn-suggest-go');
  btn.disabled = true;
  let applied = [];
  try {
    if (s.changes.length) {
      const { settings } = await api('customize', { changes: s.changes });
      state.settings = settings;
      writeJSON(SETTINGS_KEY, state.settings);
      applied = s.labels;
      applyPrefs();
      fillPickers();
      renderBoard();
    }
  } catch (e) {
    btn.disabled = false;
    return toast(navigator.onLine ? 'Could not apply that: ' + e.message : 'Changes need a connection.');
  }
  let emailed = false;
  try { ({ emailed } = await api('suggest', { text: s.text, applied, needs_update: s.leftover.length > 0 })); } catch {}
  pendingSuggestion = null;
  $('#suggest-text').value = '';
  renderSuggestPreview();
  const done = applied.length ? `Done: ${applied.join(', ')}.` : '';
  const sent = s.leftover.length ? (emailed ? ` Sent the rest to ${MAINTAINER}.` : ` Saved the rest for ${MAINTAINER} (email was not sent).`) : '';
  toast((done + sent).trim() || `Thanks! Sent to ${MAINTAINER}.`, null, 5000);
}

// Voice: use the browser's speech recognition when it exists; otherwise point to keyboard dictation.
// iPhone Safari doesn't always stop or send "ended" events, so the app stops it itself:
// on a second tap, after a few seconds of silence, after 30 seconds, or when any other button is tapped.
const SpeechRec = window.SpeechRecognition || window.webkitSpeechRecognition;
let rec = null;
let recTimers = [];
function clearRecTimers() { recTimers.forEach(clearTimeout); recTimers = []; }
function micUi(listening) {
  const btn = $('#btn-mic');
  btn.classList.toggle('listening', listening);
  btn.textContent = listening ? '■' : '🎤';
  btn.setAttribute('aria-label', listening ? 'Stop listening' : 'Speak your suggestion');
  $('#mic-status').hidden = !listening;
}
function stopListening() {
  const r = rec;
  rec = null;
  clearRecTimers();
  micUi(false);
  if (!r) return;
  r.onresult = null; r.onerror = null; r.onend = null;
  try { r.stop(); } catch {}
  setTimeout(() => { try { r.abort(); } catch {} }, 600);
}
function voiceUnavailable() {
  stopListening();
  $('#btn-mic').hidden = true;
  $('#mic-hint').hidden = false;
}
if (SpeechRec) {
  $('#btn-mic').hidden = false;
  $('#btn-mic').addEventListener('click', () => {
    if (rec) return stopListening();
    const box = $('#suggest-text');
    const before = box.value ? box.value.replace(/\s*$/, ' ') : '';
    let r;
    try {
      r = new SpeechRec();
      r.lang = navigator.language || 'en-US';
      r.interimResults = true;
      r.continuous = false;
    } catch (e) { return voiceUnavailable(); }
    const silence = () => { clearTimeout(recTimers[0]); recTimers[0] = setTimeout(stopListening, 3000); };
    r.onresult = (e) => {
      if (rec !== r) return;
      box.value = before + [...e.results].map((x) => x[0].transcript).join(' ');
      silence();
    };
    r.onerror = (e) => {
      if (e.error === 'not-allowed' || e.error === 'service-not-allowed') {
        voiceUnavailable();
        toast('Voice is not available in this app. Tap the 🎤 on your keyboard instead.');
      } else {
        stopListening();
      }
    };
    r.onend = () => { if (rec === r) stopListening(); };
    rec = r;
    micUi(true);
    silence();
    recTimers[1] = setTimeout(stopListening, 30000);
    try { r.start(); } catch (e) { voiceUnavailable(); }
  });
  // Any other tap (Send, a tab, the text box) ends listening first, so nothing feels stuck.
  document.addEventListener('pointerdown', (e) => {
    if (rec && !e.target.closest('#btn-mic')) stopListening();
  }, true);
  document.addEventListener('visibilitychange', () => { if (document.hidden) stopListening(); });
} else {
  $('#mic-hint').hidden = false;
}

// ---------- start ----------

window.addEventListener('online', flushQueue);
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('sw.js', { updateViaCache: 'none' })
    .then((reg) => reg.update())
    .catch(() => {});
  // When a new version takes over, reload once so the new code runs.
  // Only for updates: on a first visit there is no old version to replace.
  const hadController = !!navigator.serviceWorker.controller;
  let reloaded = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (reloaded || !hadController) return;
    reloaded = true;
    location.reload();
  });
}
document.getElementById('app-version').textContent = 'App version ' + APP_VERSION;

// Settings: force-refresh the app code (keeps your connection and closet data).
$('#btn-force-update').addEventListener('click', async () => {
  $('#btn-force-update').disabled = true;
  try {
    const regs = navigator.serviceWorker ? await navigator.serviceWorker.getRegistrations() : [];
    await Promise.all(regs.map((r) => r.unregister()));
    const keys = await caches.keys();
    await Promise.all(keys.filter((k) => k.startsWith('closet-v')).map((k) => caches.delete(k)));
  } catch {}
  location.replace(location.pathname + '?v=' + Date.now());
});

fillPickers();
applyPrefs();
if (state.config) {
  $('#settings-form [name=url]').value = state.config.url;
  renderBoard();
  if (prefs().startTab && prefs().startTab !== 'board') show(prefs().startTab);
  refresh().then(flushQueue);
} else {
  show('settings');
  $('#settings-status').textContent = 'Paste your Apps Script URL and passphrase to connect.';
}
