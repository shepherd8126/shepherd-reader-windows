/* Shepherd Reader — UI.
 *
 * One virtualized page pipeline serves both PDF and comic archives. Each format supplies a
 * small "source" adapter (count, natural page size, render, unload) and the pipeline handles
 * layout, the preload window, active unloading and render cancellation. That combination is
 * what makes a 900-page PDF and a 400-page CBZ scroll the same way:
 *
 *   - every page gets a correctly-sized placeholder up front, so the scrollbar is stable
 *     from the moment the book opens and never jumps as bitmaps land;
 *   - only pages inside [visible - preloadBefore, visible + preloadAfter] hold a bitmap;
 *   - pages leaving that window are released and their in-flight decode is cancelled.
 *
 * EPUB is flowed text, not bitmaps, so it takes a separate, simpler path.
 */
'use strict';

pdfjsLib.GlobalWorkerOptions.workerSrc = '/lib/pdf.worker.min.js';

/* ============================ host bridge ============================ */

const host = {
  send(msg) { try { window.chrome.webview.postMessage(msg); } catch (_) {} },
  log(level, text) { this.send({ cmd: 'log', level, text: String(text).slice(0, 900) }); },
  win(action, edge) { this.send({ cmd: 'win', action, edge }); },
  pickFolder() { this.send({ cmd: 'pickFolder' }); },
  pickFile() { this.send({ cmd: 'pickFile' }); },
  keepAwake(on) { this.send({ cmd: 'keepAwake', on: !!on }); },
  theme(bg, fg) { this.send({ cmd: 'theme', bg, fg }); },
};

// Anything that escapes to the top level lands in %APPDATA%\Shepherd Reader\Logs\reader.log
window.addEventListener('error', (e) => {
  host.log('error', (e.message || 'script error') + ' @ ' + (e.filename || '?') + ':' + (e.lineno || 0));
});
window.addEventListener('unhandledrejection', (e) => {
  const r = e.reason;
  host.log('error', 'unhandled rejection: ' + ((r && (r.stack || r.message)) || r));
});

document.getElementById('w-min').onclick = () => host.win('min');
document.getElementById('w-max').onclick = () => host.win('max');
document.getElementById('w-close').onclick = () => host.win('close');
document.getElementById('tb-drag').addEventListener('mousedown', (e) => {
  if (e.button === 0 && e.target.closest('#tb-drag')) host.win('drag');
});
document.getElementById('tb-drag').addEventListener('dblclick', () => host.win('max'));
document.querySelectorAll('.rz').forEach((el) => {
  el.addEventListener('mousedown', (e) => { if (e.button === 0) host.win('resize', el.dataset.edge); });
});
window.__winState = (s) => document.body.classList.toggle('maximized', s === 'max');

/* Fullscreen. The host owns the window side (monitor bounds, topmost); the page drops its
 * chrome so nothing but the book is on screen. Esc and F11 both leave. */
let isFullscreen = false;
window.__fullscreen = (on) => {
  const entering = !!on && !isFullscreen;
  isFullscreen = !!on;
  document.body.classList.toggle('fullscreen', isFullscreen);
  if (!isFullscreen) document.body.classList.remove('reveal-top', 'reveal-bottom');
  if (entering) toast('Esc or F11 to exit full screen', 2600);
  if (typeof updateChrome === 'function' && cur && cur.book) updateChrome();
  // the stage changed size, so page boxes and the offset cache are both stale
  if (cur && cur.book) { requestAnimationFrame(() => { resizeBoxes(); invalidateOffsets(); sweep(); }); }
};
function toggleFullscreen(on) {
  host.send({ cmd: 'fullscreen', on: on === undefined ? !isFullscreen : !!on });
}

/* Chrome reveal in fullscreen. An 8px hover strip was technically enough and practically
 * undiscoverable — you had to already know it was there. Approaching either edge with the
 * pointer brings the bar back, which is the behaviour people already expect from video players
 * and native fullscreen. */
const REVEAL_ZONE = 64;
function wireFullscreenReveal() {
  window.addEventListener('mousemove', (e) => {
    if (!isFullscreen) return;
    document.body.classList.toggle('reveal-top', e.clientY <= REVEAL_ZONE);
    document.body.classList.toggle('reveal-bottom', e.clientY >= window.innerHeight - REVEAL_ZONE);
  }, { passive: true });

  // double-click the page to leave, the same gesture that enters fullscreen in most viewers
  stage.addEventListener('dblclick', (e) => {
    if (!isFullscreen) return;
    if (e.target.closest('a, button, .textlayer')) return;
    toggleFullscreen(false);
  });
}

function syncNativeTheme() {
  const cs = getComputedStyle(document.body);
  const parse = (v) => {
    const m = (v || '').match(/(\d+),\s*(\d+),\s*(\d+)/);
    if (m) return [+m[1], +m[2], +m[3]];
    const h = (v || '').trim().match(/^#([0-9a-f]{6})$/i);
    if (h) return [parseInt(h[1].slice(0, 2), 16), parseInt(h[1].slice(2, 4), 16), parseInt(h[1].slice(4, 6), 16)];
    return [24, 24, 27];
  };
  host.theme(parse(cs.getPropertyValue('--bg')), parse(cs.getPropertyValue('--fg')));
}

/* ============================ api ============================ */

const api = {
  async get(url) { const r = await fetch(url); if (!r.ok) throw new Error(r.status + ' ' + url); return r.json(); },
  async post(url, body) {
    const r = await fetch(url, {
      method: 'POST',
      headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!r.ok && r.status !== 204) throw new Error(r.status + ' ' + url);
    return r.status === 204 ? null : r.json().catch(() => null);
  },
  async postRaw(url, blob) {
    await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/octet-stream' }, body: blob });
  },
};

/* ============================ settings ============================ */

// Six reading surfaces, matching Aquile's set. Silver uses Aquile's own stored values
// (#CECECE on #000000). Sepia is warmer and lighter than Aquile's — taken off the
// Quran.com palette: ivory paper, umber ink.
const PAGE_THEMES = [
  { id: 'white', name: 'White', bg: '#ffffff', fg: '#1a1a1a' },
  { id: 'silver', name: 'Silver', bg: '#cecece', fg: '#000000' },
  { id: 'sepia', name: 'Sepia', bg: '#faf4e6', fg: '#3b3122' },
  { id: 'night', name: 'Night', bg: '#0b0b0d', fg: '#c9c6c0' },
  { id: 'solarized', name: 'Solarized', bg: '#002b36', fg: '#93a1a1' },
  { id: 'custom', name: 'Custom', bg: '#1b1b1f', fg: '#e8e5de' },
];

const DEFAULTS = {
  theme: 'dark',
  // Opens every book in the sideways scroll view — the layout the user settled on.
  pageMode: 'cont',           // one | two | twoCover | cont
  contAxis: 'h',              // v | h   (horizontal continuous is the Comics++ feel)
  fitMode: 'height',          // width | height | page | actual
  zoom: 1,
  gap: 12,
  mangaDefault: false,
  preloadBefore: 2,
  preloadAfter: 4,
  scrollFeel: 'heavy',        // heavy | medium | snappy | off — how much weight the glide has
  quality: 'balanced',        // crisp | balanced | light  (Cover's three-way trade)
  brightness: 0,              // 0..0.75 virtual dim
  pageTheme: 'sepia',         // one of PAGE_THEMES
  customPageBg: '#1b1b1f',
  customPageFg: '#e8e5de',
  showPageNumber: 'on',       // on | fade | off
  footer: 'pages-title-progress',
  historyMarkers: 12,
  keepAwake: true,
  animations: true,
  epubFontSize: 17,
  epubLineHeight: 1.65,
  epubWidth: 44,
  tileSize: 164,
  groupBy: 'none',
  sortBy: 'name',
  sortDesc: false,
  libView: 'grid',            // grid | list
  sideOpen: true,
  homeOn: true,
  folderMode: 'roots',        // roots | all
  firstRunDone: false,        // flipped by the setup flow; see startFirstRun
};

/* Fireproofing: a settings file can be hand-edited, written by an older build, or left over
 * from a rename. Anything that drives a lookup gets validated against the values this build
 * actually understands, and falls back rather than silently rendering an empty library. */
const ENUMS = {
  theme: ['dark', 'dim', 'black', 'light', 'sepia'],
  pageMode: ['one', 'two', 'twoCover', 'cont'],
  contAxis: ['v', 'h'],
  fitMode: ['width', 'height', 'page', 'actual'],
  quality: ['crisp', 'balanced', 'light'],
  scrollFeel: ['heavy', 'medium', 'snappy', 'off'],
  pageTheme: PAGE_THEMES.map((t) => t.id),
  showPageNumber: ['on', 'fade', 'off'],
  footer: ['pages-title-progress', 'pages-progress', 'pages', 'none'],
  groupBy: ['none', 'folder', 'series', 'author', 'type', 'status'],
  sortBy: ['name', 'author', 'series', 'added', 'lastRead', 'progress', 'pages', 'size'],
  libView: ['grid', 'list'],
  folderMode: ['roots', 'all'],
};

const NUM_BOUNDS = {
  zoom: [0.15, 8], gap: [0, 40], preloadBefore: [0, 24], preloadAfter: [0, 48],
  brightness: [0, 0.9], historyMarkers: [0, 60], epubFontSize: [10, 48],
  epubLineHeight: [1.1, 2.6], epubWidth: [24, 100], tileSize: [110, 300],
};

function sanitizeSettings(raw) {
  const out = Object.assign({}, DEFAULTS);
  if (!raw || typeof raw !== 'object') return out;
  for (const k of Object.keys(DEFAULTS)) {
    if (!(k in raw)) continue;
    const v = raw[k];
    if (ENUMS[k]) { if (ENUMS[k].indexOf(v) >= 0) out[k] = v; continue; }
    if (NUM_BOUNDS[k]) {
      const n = Number(v);
      if (Number.isFinite(n)) out[k] = Math.min(NUM_BOUNDS[k][1], Math.max(NUM_BOUNDS[k][0], n));
      continue;
    }
    if (typeof DEFAULTS[k] === 'boolean') { out[k] = !!v; continue; }
    if (typeof DEFAULTS[k] === 'string' && typeof v === 'string') { out[k] = v; continue; }
    if (typeof DEFAULTS[k] === 'number' && Number.isFinite(Number(v))) { out[k] = Number(v); }
  }
  return out;
}

let S = Object.assign({}, DEFAULTS);
let saveTimer = null;

function saveSettings() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => api.post('/api/settings', S).catch(() => {}), 250);
}

/* Two-tier settings, but ONLY for keys where a per-book value is genuinely what the user
 * means. Everything else is global.
 *
 * This used to apply to every key, and the toolbar toggles (F, P, N, the axis button, zoom)
 * wrote per-book. So the first time you pressed F on a book, that book latched a fit mode
 * forever and the Fit control in Settings silently stopped doing anything for it — which is
 * why "the fitting modes aren't working" and "page modes don't change". A setting you reach
 * through a global panel has to BE global.
 *
 * isManga stays per-book on purpose: it is a statement about the book, not a preference, and
 * Cover models it the same way (with IsMangaSet recording that the user chose deliberately).
 */
const PER_BOOK_KEYS = new Set(['isManga']);

function opt(key) {
  if (PER_BOOK_KEYS.has(key) && cur.book && cur.book.settings && cur.book.settings[key] !== undefined) {
    return cur.book.settings[key];
  }
  return S[key];
}

function setOpt(key, val) {
  if (PER_BOOK_KEYS.has(key) && cur.book) {
    cur.book.settings = cur.book.settings || {};
    cur.book.settings[key] = val;
    patchBook(cur.book.id, { settings: { [key]: val } });
    return;
  }
  S[key] = val;
  saveSettings();
}

function applyTheme() {
  document.body.dataset.theme = S.theme;
  document.body.style.setProperty('--gap', opt('gap') + 'px');
  applyPageTheme();
  document.getElementById('dim').style.opacity = String(opt('brightness') || 0);
  syncNativeTheme();
}

// The page theme is a body data attribute so the CSS can carry per-theme bitmap filters;
// Custom is the one case that needs inline values.
function applyPageTheme() {
  const id = opt('pageTheme') || 'sepia';
  document.body.dataset.page = id;
  if (id === 'custom') {
    document.body.style.setProperty('--page-bg', opt('customPageBg'));
    document.body.style.setProperty('--page-fg', opt('customPageFg'));
  } else {
    document.body.style.removeProperty('--page-bg');
    document.body.style.removeProperty('--page-fg');
  }
}

/* ============================ state ============================ */

let lib = { books: [], roots: [], shelves: [], rarAvailable: true };
const byId = new Map();
let filter = 'all';
let activeRoot = null;
let query = '';

const cur = {
  book: null,
  placed: false,     // the open book is at the reader's place; until then there is no place of its own to save
  opening: 0,        // counts openings and closings; an opening that finds it moved on was overtaken, and stops there
  source: null,      // PdfSource | ComicSource | null
  epub: null,
  count: 0,
  page: 0,
  pages: [],         // { el, w, h, state, token, task }
  scale: 1,
  rtl: false,
  mode: 'paged',     // paged | cont-v | cont-h
  token: 0,
  history: [],
  bookmarks: [],
  toc: [],
};

const $ = (id) => document.getElementById(id);
const surface = $('surface');   // the scroll container
const pages = $('pages');       // the laid-out content, and what a zoom gesture scales
const spacer = $('spacer');     // carries scroll extent while #pages is only visually scaled
const stage = $('stage');

function withTimeout(ms, what, promise) {
  let t;
  return Promise.race([
    promise.then((v) => { clearTimeout(t); return v; }, (e) => { clearTimeout(t); throw e; }),
    new Promise((_, rej) => { t = setTimeout(() => rej(new Error('timed out ' + what + ' after ' + Math.round(ms / 1000) + 's')), ms); }),
  ]);
}

function toast(msg, ms) {
  const t = $('toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => { t.hidden = true; }, ms || 2200);
}

/* ============================ boot ============================ */

(async function boot() {
  host.log('info', 'boot: ua=' + navigator.userAgent.replace(/^.*Chrome\/([\d.]+).*$/, 'Chrome/$1'));
  try { S = sanitizeSettings(await api.get('/api/settings')); } catch (e) { host.log('warn', 'settings load failed: ' + e); }
  applyTheme();
  $('group-by').value = S.groupBy;
  $('sort-by').value = S.sortBy;
  $('tile-size').value = S.tileSize;
  $('sort-dir').textContent = S.sortDesc ? '↓' : '↑';
  folderMode = S.folderMode;
  applyLibView();
  applySidebar();
  applyFooter();
  try {
    await reloadLibrary();
    host.log('info', 'library ready: ' + lib.books.length + ' books, ' + lib.roots.length + ' roots');
  } catch (e) { host.log('error', 'library load failed: ' + e); }
  wireLibrary();
  wireReader();
  wireKeys();
  wireFullscreenReveal();

  // The progress patch is debounced 700ms, so closing the window straight from the reader threw
  // away the last few seconds of reading. keepalive lets the request outlive the page.
  window.addEventListener('pagehide', flushProgress);
  window.addEventListener('beforeunload', flushProgress);

  // Opening a file straight from Explorer on a fresh profile should read the file, not sit behind
  // a setup wizard — so an initial book always wins.
  if (lib.initialId) openBook(lib.initialId);
  else if (!S.firstRunDone) startFirstRun();
})();

function flushProgress() {
  if (!cur.book || !cur.placed) return;
  clearTimeout(progTimer);
  const b = cur.book;
  try {
    fetch('/api/book?id=' + encodeURIComponent(b.id), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        currentPage: cur.page, scrollX: getSX(), scrollY: surface.scrollTop,
        progress: readProgress(), lastRead: Date.now(),
      }),
      keepalive: true,
    });
  } catch (_) {}
}

async function reloadLibrary() {
  lib = await api.get('/api/library');
  byId.clear();
  for (const b of lib.books) byId.set(b.id, b);
  migrateStaleOverrides();
  renderRoots();
  renderCounts();
  renderGrid();
}

// Earlier builds latched pageMode/fitMode/contAxis/zoom/pageTheme per book the moment you
// touched a toolbar toggle. Those keys are global now, so any stored copy is dead weight that
// would only confuse a future reader of the data. Strip them once, quietly.
function migrateStaleOverrides() {
  let cleaned = 0;
  for (const b of lib.books) {
    if (!b.settings) continue;
    const stale = Object.keys(b.settings).filter((k) => !PER_BOOK_KEYS.has(k));
    if (!stale.length) continue;
    const patch = {};
    for (const k of stale) { delete b.settings[k]; patch[k] = null; }   // null deletes server-side
    if (!Object.keys(b.settings).length) b.settings = null;
    patchBook(b.id, { settings: patch });
    cleaned++;
  }
  if (cleaned) host.log('info', 'cleared stale per-book setting overrides on ' + cleaned + ' book(s)');
}

/* ============================ library view ============================ */

/* Two-step so the expensive part happens once instead of every frame.
 *
 * Closing: slide the panel out on the compositor, then collapse the layout gap when the
 * transition ends — the single reflow lands while the panel is already off-screen.
 * Opening: collapse the gap first (one reflow, behind the panel's own position), then slide in.
 */
let sideAnim = null;

function applySidebar(animate) {
  const side = $('side');
  const lib2 = $('library');
  clearTimeout(sideAnim);
  $('btn-side').classList.toggle('on', !!S.sideOpen);

  if (!animate) {
    side.classList.toggle('hidden', !S.sideOpen);
    lib2.classList.toggle('side-closed', !S.sideOpen);
    return;
  }

  if (S.sideOpen) {
    lib2.classList.remove('side-closed');       // reclaim layout now
    requestAnimationFrame(() => side.classList.remove('hidden'));
  } else {
    side.classList.add('hidden');               // slide out first
    sideAnim = setTimeout(() => lib2.classList.add('side-closed'), 280);
  }
}

function toggleSidebar() {
  S.sideOpen = !S.sideOpen;
  saveSettings();
  applySidebar(true);
}

function applyLibView() {
  document.querySelectorAll('#view-seg .segb').forEach((b) => b.classList.toggle('on', b.dataset.view === S.libView));
  // the tile-size slider only means something in the cover grid
  $('tile-wrap').hidden = S.libView !== 'grid';
}

function wireLibrary() {
  $('btn-side').onclick = toggleSidebar;
  $('folder-mode').onclick = () => {
    folderMode = folderMode === 'all' ? 'roots' : 'all';
    S.folderMode = folderMode;
    saveSettings();
    renderRoots();
  };
  $('home-lib').onclick = () => { $('grid').scrollIntoView({ behavior: 'smooth', block: 'start' }); };
  $('home-favall').onclick = () => {
    filter = 'favorite'; activeRoot = null;
    document.querySelectorAll('.nav-item').forEach((x) => x.classList.toggle('active', x.dataset.filter === 'favorite'));
    renderRoots(); renderGrid(); $('scroller').scrollTop = 0;
  };
  document.querySelectorAll('#view-seg .segb').forEach((b) => {
    b.onclick = () => { S.libView = b.dataset.view; saveSettings(); applyLibView(); renderGrid(); };
  });
  $('btn-addfolder').onclick = () => host.pickFolder();
  $('btn-addfolder2').onclick = () => host.pickFolder();
  $('btn-openfile').onclick = () => host.pickFile();
  $('btn-rescan').onclick = doScan;

  $('search').addEventListener('input', (e) => { query = e.target.value.trim().toLowerCase(); renderGrid(); });
  document.querySelectorAll('.nav-item').forEach((b) => {
    b.onclick = () => {
      document.querySelectorAll('.nav-item').forEach((x) => x.classList.toggle('active', x === b));
      filter = b.dataset.filter; activeRoot = null; renderRoots(); renderGrid();
    };
  });
  $('group-by').onchange = (e) => { S.groupBy = e.target.value; saveSettings(); renderGrid(); };
  $('sort-by').onchange = (e) => { S.sortBy = e.target.value; saveSettings(); renderGrid(); };
  $('sort-dir').onclick = () => {
    S.sortDesc = !S.sortDesc; saveSettings();
    $('sort-dir').textContent = S.sortDesc ? '↓' : '↑';
    renderGrid();
  };
  $('tile-size').oninput = (e) => {
    S.tileSize = +e.target.value; $('grid').style.setProperty('--tile', S.tileSize + 'px');
  };
  $('tile-size').onchange = saveSettings;
  $('btn-settings').onclick = openSettings;
}

async function doScan() {
  toast('Scanning…', 60000);
  try {
    const r = await api.post('/api/scan');
    await reloadLibrary();
    const bits = [];
    if (r.added) bits.push(r.added + ' added');
    if (r.restored) bits.push(r.restored + ' restored');
    if (r.missing) bits.push(r.missing + ' missing');
    toast(bits.length ? bits.join(', ') : 'Library up to date (' + lib.count + ' books)');
  } catch (_) { toast('Scan failed'); }
}

window.__folderAdded = async () => {
  await doScan();
  // During setup the folder list is part of the step, so it has to pick up the new counts.
  if (firstRun.active) frRenderFolders();
};
window.__externalOpen = async (path) => {
  await reloadLibrary();
  const b = lib.books.find((x) => x.path === path);
  if (b) openBook(b.id);
};

/* ---------------- folder navigation ----------------
 * Two roots over 1,957 books is not navigable. "All folders" lists every directory that actually
 * contains books, alphabetically, with counts and an A-Z strip that jumps straight to a letter —
 * which is the fast way through a library this size.
 */
let folderMode = 'roots';        // roots | all

function folderList() {
  // Every directory that directly holds a book.
  const dirs = new Set();
  for (const b of lib.books) {
    if (b.hidden) continue;
    const i = (b.path || '').lastIndexOf('\\');
    if (i > 0) dirs.add(b.path.slice(0, i));
  }
  /* Count DESCENDANTS, not just direct children. Clicking a folder shows everything beneath it
   * (underRoot matches by prefix), so a direct-children count contradicted the view — "114" in
   * the sidebar, 117 books on screen. Walk each book's ancestor chain instead. */
  const counts = new Map();
  for (const d of dirs) counts.set(d, 0);
  for (const b of lib.books) {
    if (b.hidden) continue;
    let dir = (b.path || '');
    let cut = dir.lastIndexOf('\\');
    dir = cut > 0 ? dir.slice(0, cut) : '';
    while (dir) {
      if (counts.has(dir)) counts.set(dir, counts.get(dir) + 1);
      cut = dir.lastIndexOf('\\');
      if (cut <= 2) break;                     // stop at the drive root
      dir = dir.slice(0, cut);
    }
  }
  return [...counts.entries()]
    .map(([path, n]) => ({ path, n, name: path.slice(path.lastIndexOf('\\') + 1) || path }))
    .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));
}

function renderAzStrip(folders) {
  const strip = $('az-strip');
  strip.textContent = '';
  if (folderMode !== 'all' || !folders.length) { strip.hidden = true; return; }
  strip.hidden = false;
  const letters = new Map();
  for (const f of folders) {
    const ch = (f.name[0] || '#').toUpperCase();
    const key = /[A-Z]/.test(ch) ? ch : '#';
    if (!letters.has(key)) letters.set(key, f.path);
  }
  for (const [ch, path] of letters) {
    const b = document.createElement('button');
    b.className = 'az';
    b.textContent = ch;
    b.title = 'Jump to ' + ch;
    b.onclick = () => {
      const el = $('roots').querySelector('[data-path="' + cssEscape(path) + '"]');
      if (el) el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    };
    strip.appendChild(b);
  }
}

function cssEscape(s) { return String(s).replace(/["\\]/g, '\\$&'); }

function renderRoots() {
  const box = $('roots');
  box.textContent = '';
  $('folder-mode').textContent = folderMode === 'all' ? 'Roots' : 'All';
  $('folder-mode').title = folderMode === 'all'
    ? 'Show only the folders you added'
    : 'Show every folder that contains books';

  if (folderMode === 'all') {
    const folders = folderList();
    renderAzStrip(folders);
    for (const f of folders) {
      const el = document.createElement('div');
      el.className = 'root' + (activeRoot === f.path ? ' active' : '');
      el.dataset.path = f.path;
      el.title = f.path;
      const nm = document.createElement('span');
      nm.className = 'nm';
      nm.textContent = f.name;
      const cnt = document.createElement('span');
      cnt.className = 'cnt';
      cnt.textContent = String(f.n);
      el.append(nm, cnt);
      el.onclick = () => {
        activeRoot = activeRoot === f.path ? null : f.path;
        filter = 'all';
        document.querySelectorAll('.nav-item').forEach((x) => x.classList.toggle('active', x.dataset.filter === 'all'));
        renderRoots(); renderGrid(); $('scroller').scrollTop = 0;
      };
      box.appendChild(el);
    }
    return;
  }

  renderAzStrip([]);
  for (const r of lib.roots) {
    const el = document.createElement('div');
    el.className = 'root' + (activeRoot === r.path ? ' active' : '');
    const nm = document.createElement('span');
    nm.className = 'nm';
    nm.textContent = r.path.split('\\').filter(Boolean).pop() || r.path;
    nm.title = r.path;
    const x = document.createElement('button');
    x.className = 'x'; x.textContent = '×'; x.title = 'Remove from library';
    x.onclick = async (e) => {
      e.stopPropagation();
      await api.post('/api/removeroot?path=' + encodeURIComponent(r.path));
      await reloadLibrary();
    };
    el.append(nm, x);
    el.onclick = () => {
      activeRoot = activeRoot === r.path ? null : r.path;
      filter = 'all';
      document.querySelectorAll('.nav-item').forEach((b) => b.classList.toggle('active', b.dataset.filter === 'all'));
      renderRoots(); renderGrid();
    };
    box.appendChild(el);
  }
}

function renderCounts() {
  // count the same population the grid renders, or the numbers contradict the view
  const bs = lib.books.filter((b) => !b.hidden &&
    (!activeRoot || underRoot(b, activeRoot)));
  $('cnt-all').textContent = bs.length || '';
  $('cnt-reading').textContent = bs.filter((b) => b.status === 1).length || '';
  $('cnt-unread').textContent = bs.filter((b) => b.status === 0).length || '';
  $('cnt-finished').textContent = bs.filter((b) => b.status === 2).length || '';
  $('cnt-favorite').textContent = bs.filter((b) => b.favorite).length || '';
}

// Prefix matching alone made "…\Books" also match "…\Books Archive"; the separator is required.
function underRoot(b, root) {
  if (!root) return true;
  const p = (b.path || '').toLowerCase();
  const r = root.toLowerCase().replace(/\\+$/, '');
  return p === r || p.startsWith(r + '\\');
}

function visibleBooks() {
  let out = lib.books.filter((b) => !b.hidden);
  if (activeRoot) out = out.filter((b) => underRoot(b, activeRoot));
  if (filter === 'reading') out = out.filter((b) => b.status === 1);
  else if (filter === 'unread') out = out.filter((b) => b.status === 0);
  else if (filter === 'finished') out = out.filter((b) => b.status === 2);
  else if (filter === 'favorite') out = out.filter((b) => b.favorite);
  if (query) {
    out = out.filter((b) =>
      b.title.toLowerCase().includes(query) ||
      (b.author || '').toLowerCase().includes(query) ||
      (b.series || '').toLowerCase().includes(query) ||
      b.name.toLowerCase().includes(query));
  }
  return sortBooks(out);
}

// Every comparator is total and NaN-proof: a book with a missing author, no page count or a
// NaN progress must still land somewhere deterministic rather than scrambling the order.
const COLLATE = { numeric: true, sensitivity: 'base' };
function txt(v) { return typeof v === 'string' ? v : ''; }
function num(v) { const n = Number(v); return Number.isFinite(n) ? n : -Infinity; }

function sortBooks(list) {
  const dir = S.sortDesc ? -1 : 1;
  const key = ENUMS.sortBy.indexOf(S.sortBy) >= 0 ? S.sortBy : 'name';
  const byTitle = (a, b) => txt(a.title).localeCompare(txt(b.title), undefined, COLLATE);
  list.sort((a, b) => {
    let r = 0;
    switch (key) {
      case 'name': r = byTitle(a, b); break;
      case 'author': r = txt(a.author).localeCompare(txt(b.author), undefined, COLLATE); break;
      case 'series':
        r = txt(a.series).localeCompare(txt(b.series), undefined, COLLATE);
        if (r === 0) r = num(a.seriesIndex) - num(b.seriesIndex);
        break;
      case 'progress': r = num(a.progress) - num(b.progress); break;
      case 'pages': r = num(a.pages) - num(b.pages); break;
      case 'size': r = num(a.size) - num(b.size); break;
      default: r = num(a[key]) - num(b[key]);
    }
    if (r === 0) r = byTitle(a, b);
    if (r === 0) r = txt(a.id).localeCompare(txt(b.id));   // final tiebreak: never unstable
    return r * dir;
  });
  return list;
}

function groupKey(b) {
  switch (S.groupBy) {
    case 'folder': { const p = b.path.split('\\'); p.pop(); return p.pop() || 'Root'; }
    case 'series': return b.series || 'Standalone';
    case 'author': return b.author || 'Unknown author';
    case 'type': return b.type.toUpperCase();
    case 'status': return ['Unread', 'Currently reading', 'Finished'][b.status] || 'Unread';
    default: return null;
  }
}

function renderGrid() {
  renderHome();
  const grid = $('grid');
  const books = visibleBooks();
  grid.style.setProperty('--tile', S.tileSize + 'px');
  $('lib-count').textContent = books.length
    ? books.length.toLocaleString() + (books.length === lib.books.length ? ' books' : ' of ' + lib.books.length.toLocaleString())
    : '';
  $('empty').hidden = lib.books.length > 0;
  grid.textContent = '';
  if (!books.length) return;

  const block = S.libView === 'list' ? rowList : tileGrid;
  if (S.libView === 'list') grid.appendChild(rowsHead());

  if (S.groupBy === 'none') {
    grid.appendChild(block(books));
  } else {
    const groups = new Map();
    for (const b of books) {
      const k = groupKey(b);
      if (!groups.has(k)) groups.set(k, []);
      groups.get(k).push(b);
    }
    const names = [...groups.keys()].sort((a, b) => String(a).localeCompare(String(b), undefined, { numeric: true }));
    for (const n of names) {
      const h = document.createElement('div');
      h.className = 'group-h';
      h.textContent = n + '  ·  ' + groups.get(n).length;
      grid.append(h, block(groups.get(n)));
    }
  }
  observeCovers();
}

/* ---------------- home sections ----------------
 * Continue reading (with the most recent book given real presence) and Favourites, above the
 * full library. Only shown on the default browse — the moment you search, pick a filter, pick a
 * folder or switch to list view you are looking for something specific and the shortcuts are
 * just noise in the way.
 */
function homeVisible() {
  return !query && filter === 'all' && !activeRoot && S.libView === 'grid' && S.homeOn !== false;
}

function recentBooks(limit) {
  return lib.books
    .filter((b) => !b.hidden && !b.missing && b.lastRead > 0 && b.status !== 2)
    .sort((a, b) => b.lastRead - a.lastRead)
    .slice(0, limit);
}

function favouriteBooks(limit) {
  return lib.books
    .filter((b) => !b.hidden && b.favorite)
    .sort((a, b) => (b.lastRead || b.added) - (a.lastRead || a.added))
    .slice(0, limit);
}

function renderHome() {
  const home = $('home');
  const show = homeVisible();
  home.hidden = !show;
  if (!show) return;

  const recent = recentBooks(7);
  const favs = favouriteBooks(9);
  const heroBox = $('home-hero');
  const miniBox = $('home-recent');
  const favBox = $('home-fav');
  heroBox.textContent = ''; miniBox.textContent = ''; favBox.textContent = '';

  if (recent.length) {
    heroBox.appendChild(heroCard(recent[0]));
    for (const b of recent.slice(1)) miniBox.appendChild(miniCard(b));
  } else {
    const e = document.createElement('div');
    e.id = 'home-empty';
    e.textContent = 'Open a book and it will wait for you here.';
    heroBox.appendChild(e);
  }

  if (favs.length) {
    for (const b of favs) favBox.appendChild(miniCard(b));
  } else {
    const e = document.createElement('div');
    e.id = 'home-empty';
    e.textContent = 'Tap the star on any cover to keep it here.';
    favBox.appendChild(e);
  }
}

// The hero keeps the .tile contract (dataset.id + a .art child) so the cover observer feeds it.
function heroCard(b) {
  const el = document.createElement('div');
  el.className = 'hero tile';
  el.dataset.id = b.id;
  el.title = b.path;

  const art = document.createElement('div');
  art.className = 'art';
  if (b.color) art.style.background = b.color;
  const ph = document.createElement('div');
  ph.className = 'ph';
  ph.textContent = b.title;
  art.appendChild(ph);

  const meta = document.createElement('div');
  meta.className = 'meta';
  const t = document.createElement('div');
  t.className = 't';
  t.textContent = b.title;
  const a = document.createElement('div');
  a.className = 'a';
  const pct = Number.isFinite(b.progress) ? Math.round(b.progress * 100) : 0;
  a.textContent = [b.author, pct > 0 ? pct + '% read' : null].filter(Boolean).join(' · ');
  meta.append(t, a);

  el.append(art, meta, progressRow(b));
  el.onclick = () => openBook(b.id);
  el.oncontextmenu = (e) => { e.preventDefault(); bookMenu(b); };
  return el;
}

function miniCard(b) {
  const el = document.createElement('div');
  el.className = 'tile mini';
  el.dataset.id = b.id;
  el.title = b.title + (b.author ? ' — ' + b.author : '');

  const art = document.createElement('div');
  art.className = 'art';
  if (b.color) art.style.background = b.color;
  const ph = document.createElement('div');
  ph.className = 'ph';
  ph.textContent = b.title;
  art.appendChild(ph);

  const fav = document.createElement('button');
  fav.className = 'fav-btn' + (b.favorite ? ' on' : '');
  fav.textContent = b.favorite ? '★' : '☆';
  fav.title = b.favorite ? 'Remove from favourites' : 'Add to favourites';
  fav.onclick = (e) => { e.stopPropagation(); toggleFavourite(b, fav); };
  art.appendChild(fav);

  el.appendChild(art);
  el.appendChild(progressRow(b));
  el.onclick = () => openBook(b.id);
  el.oncontextmenu = (e) => { e.preventDefault(); bookMenu(b); };
  return el;
}

function rowsHead() {
  const h = document.createElement('div');
  h.className = 'rows-head';
  for (const t of ['', 'Title', 'Author', 'Size', 'Pages', '']) {
    const s = document.createElement('span');
    s.textContent = t;
    h.appendChild(s);
  }
  return h;
}

function rowList(books) {
  const wrap = document.createElement('div');
  wrap.className = 'rows';
  for (const b of books) wrap.appendChild(rowItem(b));
  return wrap;
}

const STATUS_MARK = ['', '●', '✓'];   // unread / reading / finished

function rowItem(b) {
  const el = document.createElement('div');
  el.className = 'row-i' + (b.missing ? ' missing' : '');
  el.dataset.id = b.id;
  el.title = b.path;

  const art = document.createElement('div');
  art.className = 'art';                 // observeCovers() looks for .art
  const img = document.createElement('img');
  img.className = 'thumb-s';
  img.alt = '';
  art.appendChild(img);

  const ti = document.createElement('div');
  ti.className = 'ti';
  ti.textContent = b.series && b.seriesIndex >= 0 ? b.title : b.title;

  const au = document.createElement('div');
  au.className = 'au';
  au.textContent = b.author || (b.missing ? 'file missing' : '');

  const sz = document.createElement('div');
  sz.className = 'sz';
  sz.textContent = fmtSize(b.size);

  const pp = document.createElement('div');
  pp.className = 'pp';
  pp.textContent = b.pages > 0 ? String(b.pages) : '';

  const st = document.createElement('div');
  st.className = 'st';
  st.textContent = STATUS_MARK[b.status] || '';
  st.title = ['Unread', 'Currently reading', 'Finished'][b.status] || '';
  if (b.status === 1) st.style.color = 'var(--accent)';

  el.append(art, ti, au, sz, pp, st);
  el.onclick = () => { if (b.missing) toast('That file is no longer at ' + b.path); else openBook(b.id); };
  el.oncontextmenu = (e) => { e.preventDefault(); bookMenu(b); };
  return el;
}

function tileGrid(books) {
  const wrap = document.createElement('div');
  wrap.className = 'tiles';
  for (const b of books) wrap.appendChild(tile(b));
  return wrap;
}

function tile(b) {
  const el = document.createElement('div');
  el.className = 'tile' + (b.missing ? ' missing' : '');
  el.dataset.id = b.id;
  el.title = b.path;

  const art = document.createElement('div');
  art.className = 'art';
  if (b.color) art.style.background = b.color;
  const ph = document.createElement('div');
  ph.className = 'ph';
  ph.textContent = b.title;
  art.appendChild(ph);

  const badge = document.createElement('span');
  badge.className = 'badge';
  badge.textContent = b.type;
  art.appendChild(badge);

  // A real favourite control. Previously the star only APPEARED once a book was already a
  // favourite, and the only way to set one was a right-click into a modal — so there was no
  // discoverable way to do it at all.
  const fav = document.createElement('button');
  fav.className = 'fav-btn' + (b.favorite ? ' on' : '');
  fav.type = 'button';
  fav.textContent = b.favorite ? '★' : '☆';
  fav.title = b.favorite ? 'Remove from favourites' : 'Add to favourites';
  fav.setAttribute('aria-pressed', b.favorite ? 'true' : 'false');
  fav.onclick = (e) => { e.stopPropagation(); toggleFavourite(b, fav); };
  art.appendChild(fav);

  if (b.status === 2) {
    const d = document.createElement('div');
    // NOT `.done` — progressRow's fill <i> also uses that name, and `.tile .done` matched it as
    // a descendant, so a finished book's progress bar was being painted as a 153px-wide ellipse
    // across the top of its cover.
    d.className = 'done-badge'; d.textContent = '✓';
    d.title = 'Finished';
    art.appendChild(d);
  }

  const t = document.createElement('div');
  t.className = 't';
  t.textContent = b.title;
  const a = document.createElement('div');
  a.className = 'a';
  a.textContent = b.author || (b.missing ? 'file missing' : '');

  el.append(art, t, a);

  // progress lives BELOW the tile now, not as a strip over the artwork
  el.appendChild(progressRow(b));
  el.onclick = () => { if (b.missing) toast('That file is no longer at ' + b.path); else openBook(b.id); };
  el.oncontextmenu = (e) => { e.preventDefault(); bookMenu(b); };
  return el;
}

/* Covers load lazily as tiles scroll into view. Archives and EPUBs are decoded by the host;
 * PDFs cannot be (no rasterizer in the host process), so page 1 is rendered here with
 * PDF.js and POSTed back to be cached — a one-time cost per book. */
let coverObserver = null;
const coverQueue = [];
let coverBusy = 0;

function observeCovers() {
  if (coverObserver) coverObserver.disconnect();
  coverObserver = new IntersectionObserver((entries) => {
    for (const en of entries) {
      if (!en.isIntersecting) continue;
      coverObserver.unobserve(en.target);
      queueCover(en.target);
    }
  }, { root: $('scroller'), rootMargin: '500px' });
  document.querySelectorAll('.tile, .row-i').forEach((t) => coverObserver.observe(t));
}

function queueCover(tileEl) {
  coverQueue.push(tileEl);
  pumpCovers();
}

/* The slot must be released no matter what. A hung getDocument used to hold one of the three
 * slots forever, and three of those stalled the whole queue — which is why some thumbnails never
 * appeared however long you waited. The outer timeout guarantees release even if loadCover's own
 * guards are somehow bypassed. */
function pumpCovers() {
  while (coverBusy < 3 && coverQueue.length) {
    const t = coverQueue.shift();
    coverBusy++;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      coverBusy--;
      pumpCovers();
    };
    const bail = setTimeout(release, 45000);
    Promise.resolve()
      .then(() => loadCover(t))
      .catch(() => {})
      .finally(() => { clearTimeout(bail); release(); });
  }
}

async function loadCover(tileEl) {
  const b = byId.get(tileEl.dataset.id);
  if (!b || b.missing) return;
  const art = tileEl.querySelector('.art');
  if (!art) return;
  // list rows ship an empty <img> placeholder; grid tiles get one inserted on load
  const slot = art.querySelector('img.thumb-s');
  if (slot ? slot.getAttribute('src') : art.querySelector('img')) return;

  const show = (src) => {
    if (slot) { slot.src = src; return; }
    const img = new Image();
    img.decoding = 'async';
    img.onload = () => { art.querySelector('.ph')?.remove(); art.insertBefore(img, art.firstChild); };
    img.src = src;
  };

  const url = '/api/cover?id=' + encodeURIComponent(b.id);
  try {
    const head = await fetch(url, { method: 'GET' });
    if (head.ok) { show(url); return; }
  } catch (_) { /* fall through to rendering one */ }

  if (b.type !== 'pdf') return;
  if ((coverFails.get(b.id) || 0) >= 3) return;      // genuinely unrenderable; stop retrying

  let doc = null;
  try {
    /* disableRange matters as much here as it does for reading. This used to request the PDF with
     * range enabled while the server answers Connection: close, so for a minority of files the
     * page data was not there when render() resolved — producing a BLANK canvas that was then
     * saved to disk as the cover. 29 of 679 cached covers were solid rectangles, and because they
     * were cached they could never recover. Same config as PdfSource.open. */
    const task = pdfjsLib.getDocument({
      url: '/api/pdf?id=' + encodeURIComponent(b.id),
      isEvalSupported: false,   // a font in a PDF is never made into code (CVE-2024-4367, PDF.js before 4.2.67)
      disableRange: true, disableStream: false, disableAutoFetch: false,
    });
    task.onPassword = () => { try { task.destroy(); } catch (_) {} };
    doc = await withTimeout(30000, 'rendering a cover', task.promise);

    const page = await doc.getPage(1);
    const vp1 = page.getViewport({ scale: 1 });
    const scale = Math.min(2, 420 / vp1.width);
    const vp = page.getViewport({ scale });
    const cv = document.createElement('canvas');
    cv.width = Math.max(1, Math.floor(vp.width));
    cv.height = Math.max(1, Math.floor(vp.height));
    const ctx = cv.getContext('2d', { alpha: false });
    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, cv.width, cv.height);
    await withTimeout(25000, 'rasterising a cover', page.render({ canvasContext: ctx, viewport: vp }).promise);

    // Never cache a blank. A uniform canvas means the render produced nothing, and saving it
    // would poison this book's cover permanently.
    if (!hasDetail(cv)) {
      coverFails.set(b.id, (coverFails.get(b.id) || 0) + 1);
      host.log('warn', 'blank cover render, not caching: ' + b.name);
      return;
    }

    const color = dominantColor(cv);
    const blob = await new Promise((res) => cv.toBlob(res, 'image/png'));
    if (blob) {
      await api.postRaw(url + '&color=' + encodeURIComponent(color), blob);
      b.hasCover = true; b.color = color;
      show(URL.createObjectURL(blob));
      coverFails.delete(b.id);
    }
  } catch (e) {
    coverFails.set(b.id, (coverFails.get(b.id) || 0) + 1);
  } finally {
    if (doc) { try { doc.destroy(); } catch (_) {} }   // leaked on every error path before
  }
}

const coverFails = new Map();

/* Is there actually a page on this canvas? Sample a grid and look for variation. A solid fill
 * (however it arose) means the render failed, and the whole point is to not persist that. */
function hasDetail(canvas) {
  try {
    const w = canvas.width, h = canvas.height;
    if (w < 4 || h < 4) return false;
    const ctx = canvas.getContext('2d');
    const step = 9;
    let first = null, distinct = 0;
    for (let x = 1; x < w; x += Math.max(1, Math.floor(w / step))) {
      for (let y = 1; y < h; y += Math.max(1, Math.floor(h / step))) {
        const d = ctx.getImageData(x, y, 1, 1).data;
        const v = (d[0] << 16) | (d[1] << 8) | d[2];
        if (first === null) { first = v; continue; }
        if (Math.abs(((v >> 16) & 255) - ((first >> 16) & 255)) > 6 ||
            Math.abs(((v >> 8) & 255) - ((first >> 8) & 255)) > 6 ||
            Math.abs((v & 255) - (first & 255)) > 6) { distinct++; }
      }
    }
    return distinct >= 3;
  } catch (_) { return true; }    // can't tell: don't block a real cover
}

// Average the cover down to one colour, used as the tile background before the image lands.
// Aquile stores this per book as DominantColor; same idea.
function dominantColor(canvas) {
  try {
    const s = document.createElement('canvas');
    s.width = 16; s.height = 24;
    const c = s.getContext('2d');
    c.drawImage(canvas, 0, 0, 16, 24);
    const d = c.getImageData(0, 0, 16, 24).data;
    let r = 0, g = 0, b = 0, n = 0;
    for (let i = 0; i < d.length; i += 4) { r += d[i]; g += d[i + 1]; b += d[i + 2]; n++; }
    const h = (v) => Math.round(v / n).toString(16).padStart(2, '0');
    return '#' + h(r) + h(g) + h(b);
  } catch (_) { return '#3f4a8c'; }
}

function bookMenu(b) {
  openModalCentred(b.title, (body) => {
    const rows = [
      ['Favourite', 'checkbox', b.favorite, (v) => { b.favorite = v; patchBook(b.id, { favorite: v }); renderCounts(); renderGrid(); }],
      ['Manga / right-to-left', 'checkbox', b.isManga, (v) => { b.isManga = v; b.isMangaSet = true; patchBook(b.id, { isManga: v }); }],
    ];
    for (const [label, , val, fn] of rows) {
      const row = document.createElement('div');
      row.className = 'row';
      const l = document.createElement('label'); l.textContent = label;
      const cb = document.createElement('input'); cb.type = 'checkbox'; cb.checked = !!val;
      cb.onchange = () => fn(cb.checked);
      row.append(l, cb); body.appendChild(row);
    }

    body.appendChild(sec('Status'));
    const st = document.createElement('div'); st.className = 'row';
    const stl = document.createElement('label'); stl.textContent = 'Read status';
    const sels = document.createElement('select');
    ['Unread', 'Currently reading', 'Finished'].forEach((n, i) => {
      const o = document.createElement('option'); o.value = String(i); o.textContent = n; sels.appendChild(o);
    });
    sels.value = String(b.status);
    sels.onchange = () => { b.status = +sels.value; patchBook(b.id, { status: b.status }); renderCounts(); renderGrid(); };
    st.append(stl, sels); body.appendChild(st);

    body.appendChild(sec('Details'));
    for (const [k, label] of [['title', 'Title'], ['author', 'Author'], ['series', 'Series']]) {
      const row = document.createElement('div'); row.className = 'row';
      const l = document.createElement('label'); l.textContent = label;
      const inp = document.createElement('input'); inp.type = 'text'; inp.value = b[k] || '';
      inp.onchange = () => { b[k] = inp.value; patchBook(b.id, { [k]: inp.value }); renderGrid(); };
      row.append(l, inp); body.appendChild(row);
    }

    const info = document.createElement('div');
    info.className = 'row';
    info.innerHTML = '<label style="color:var(--fg-faint);font-size:11px">' +
      escapeHtml(b.path) + '<span class="hint">' + fmtSize(b.size) +
      (b.pages > 0 ? ' · ' + b.pages + ' pages' : '') + '</span></label>';
    body.appendChild(info);

    const acts = document.createElement('div');
    acts.className = 'row';
    const rev = document.createElement('button'); rev.className = 'ghost'; rev.textContent = 'Show in Explorer';
    rev.onclick = () => api.post('/api/reveal?id=' + encodeURIComponent(b.id));
    const rm = document.createElement('button'); rm.className = 'ghost'; rm.textContent = 'Remove from library';
    rm.onclick = async () => {
      await api.post('/api/book/forget?id=' + encodeURIComponent(b.id));
      closeModal(); await reloadLibrary();
    };
    acts.append(rev, rm); body.appendChild(acts);
  });
}

function patchBook(id, patch) {
  return api.post('/api/book?id=' + encodeURIComponent(id), patch).catch(() => {});
}

function toggleFavourite(b, btn) {
  b.favorite = !b.favorite;
  patchBook(b.id, { favorite: b.favorite });
  if (btn) {
    btn.classList.toggle('on', b.favorite);
    btn.textContent = b.favorite ? '★' : '☆';
    btn.title = b.favorite ? 'Remove from favourites' : 'Add to favourites';
    btn.setAttribute('aria-pressed', b.favorite ? 'true' : 'false');
  }
  renderCounts();
  if (filter === 'favorite' || homeVisible()) renderGrid();
  toast(b.favorite ? 'Added to favourites' : 'Removed from favourites', 1400);
}

// A slim progress row under the cover: shows how far in you are, or that it is finished.
function progressRow(b) {
  const row = document.createElement('div');
  row.className = 'prog';
  const track = document.createElement('div');
  track.className = 'prog-t';
  const fill = document.createElement('i');
  const pct = Number.isFinite(b.progress) ? Math.max(0, Math.min(1, b.progress)) : 0;
  fill.style.width = (b.status === 2 ? 100 : Math.round(pct * 100)) + '%';
  if (b.status === 2) fill.classList.add('done');
  track.appendChild(fill);
  const label = document.createElement('span');
  label.className = 'prog-l';
  if (b.status === 2) label.textContent = 'Finished';
  else if (pct > 0) label.textContent = Math.round(pct * 100) + '%';
  else label.textContent = b.pages > 0 ? b.pages + ' pages' : '';
  row.append(track, label);
  return row;
}

function sec(text) { const d = document.createElement('div'); d.className = 'sec'; d.textContent = text; return d; }
function escapeHtml(s) { return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }
function fmtSize(n) {
  if (!n) return '';
  const u = ['B', 'KB', 'MB', 'GB'];
  let i = 0, v = n;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
  return (i ? v.toFixed(1) : v) + ' ' + u[i];
}

/* ============================ page sources ============================ */

// A PDF, via PDF.js. Range-served by the host so a 200 MB book streams.
class PdfSource {
  constructor(doc) { this.doc = doc; this.count = doc.numPages; this.sizes = new Map(); }

  static async open(book) {
    // The file is on this machine, served over loopback, so ONE streamed GET beats hundreds of
    // small range round-trips. Range must stay off here: the server closes the socket after each
    // response (Connection: close), so a lazy range reader (disableAutoFetch) waits forever for
    // a stream that already ended — that is an infinite "Opening…" spinner. The server still
    // honours Range for correctness; nothing else depends on it.
    const task = pdfjsLib.getDocument({
      url: '/api/pdf?id=' + encodeURIComponent(book.id),
      isEvalSupported: false,   // a font in a PDF is never made into code (CVE-2024-4367, PDF.js before 4.2.67)
      disableRange: true,
      disableStream: false,
      disableAutoFetch: false,
    });
    // A password-protected PDF otherwise hangs on the same spinner, waiting for an answer
    // nobody is asked for.
    task.onPassword = () => {
      try { task.destroy(); } catch (_) {}
    };
    const doc = await task.promise;
    return new PdfSource(doc);
  }

  async natural(i) {
    if (this.sizes.has(i)) return this.sizes.get(i);
    const page = await this.doc.getPage(i + 1);
    const vp = page.getViewport({ scale: 1 });
    const s = { w: vp.width, h: vp.height };
    this.sizes.set(i, s);
    return s;
  }

  async render(i, el, w, h, slot) {
    const page = await this.doc.getPage(i + 1);
    if (slot.token !== cur.token || slot.gen !== slot.liveGen) return;
    const vp1 = page.getViewport({ scale: 1 });
    const scale = w / vp1.width;
    const vp = page.getViewport({ scale });

    let dpr = Math.min(window.devicePixelRatio || 1, 2);
    const budget = qualityBudget();
    if (vp.width * dpr * vp.height * dpr > budget) {
      dpr = Math.max(0.6, Math.sqrt(budget / (vp.width * vp.height)));
    }
    const cv = document.createElement('canvas');
    cv.width = Math.max(1, Math.floor(vp.width * dpr));
    cv.height = Math.max(1, Math.floor(vp.height * dpr));
    cv.style.width = '100%'; cv.style.height = '100%';
    const ctx = cv.getContext('2d', { alpha: false });
    const task = page.render({
      canvasContext: ctx, viewport: vp,
      transform: dpr !== 1 ? [dpr, 0, 0, dpr, 0, 0] : null,
    });
    slot.task = task;
    await task.promise;
    slot.task = null;
    if (slot.token !== cur.token || slot.gen !== slot.liveGen) return;

    el.querySelector('canvas')?.remove();
    el.insertBefore(cv, el.firstChild);
    el.style.setProperty('--scale-factor', String(scale));
    // A PDF may mix page sizes (a landscape map inside a portrait book). Every placeholder was
    // sized from page 0, so odd pages rendered squashed. Correct this page's own base box.
    const trueBase = fitBase({ w: vp1.width, h: vp1.height });
    if (Math.abs(trueBase.w - (+el.style.getPropertyValue('--w0') || 0)) > 1 ||
        Math.abs(trueBase.h - (+el.style.getPropertyValue('--h0') || 0)) > 1) {
      setPageBase(el, trueBase);
      invalidateOffsets();
      scheduleMeasure();
    }
    await this.textLayer(el, page, vp);
  }

  async textLayer(el, page, vp) {
    try {
      el.querySelector('.textlayer')?.remove();
      const tl = document.createElement('div');
      tl.className = 'textlayer';
      el.appendChild(tl);
      const tc = await page.getTextContent();
      const divs = [];
      const t = pdfjsLib.renderTextLayer({ textContentSource: tc, textContent: tc, container: tl, viewport: vp, textDivs: divs });
      await (t && t.promise ? t.promise : t);
    } catch (_) { /* selection is a bonus; never fail a page over it */ }
  }

  unload(i, el, slot) {
    if (slot.task) { try { slot.task.cancel(); } catch (_) {} slot.task = null; }
    el.querySelector('canvas')?.remove();
    el.querySelector('.textlayer')?.remove();
  }

  async outline() {
    try {
      const ol = await this.doc.getOutline();
      if (!ol || !ol.length) return [];
      const out = [];
      const walk = async (items, depth) => {
        for (const it of items) {
          let page = -1;
          try {
            const dest = typeof it.dest === 'string' ? await this.doc.getDestination(it.dest) : it.dest;
            if (dest && dest[0]) page = await this.doc.getPageIndex(dest[0]);
          } catch (_) {}
          out.push({ label: it.title || '', page, depth });
          if (it.items && it.items.length && depth < 5) await walk(it.items, depth + 1);
        }
      };
      await walk(ol, 0);
      return out;
    } catch (_) { return []; }
  }

  destroy() { try { this.doc.destroy(); } catch (_) {} }
}

// A comic archive. Pages are plain images served by the host, so a page "render" is an
// <img> decode we can abandon by dropping the element.
class ComicSource {
  constructor(book, meta) {
    this.book = book;
    this.count = meta.count;
    this.names = meta.pages || [];
    this.aspect = 1.5;          // corrected from the first page that lands
    this.gotAspect = false;
    this.sizes = new Map();
  }

  static async open(book) {
    const meta = await api.get('/api/comic?id=' + encodeURIComponent(book.id));
    if (meta.error) throw new Error(meta.error);
    return new ComicSource(book, meta);
  }

  url(i) { return '/api/page?id=' + encodeURIComponent(this.book.id) + '&i=' + i; }

  async natural(i) {
    if (this.sizes.has(i)) return this.sizes.get(i);
    /* Page 0's real pixel size is worth one decode up front: 'Actual size' means 1:1 with the
     * source, and a hardcoded 1000px guess made it neither 1:1 nor stable — every page jumped as
     * it loaded. One probe fixes both, and the result seeds every other placeholder. */
    if (i === 0 && !this.probed) {
      this.probed = true;
      try {
        const s = await new Promise((res, rej) => {
          const im = new Image();
          im.onload = () => res({ w: im.naturalWidth, h: im.naturalHeight });
          im.onerror = rej;
          im.src = this.url(0);
        });
        if (s.w && s.h) {
          this.sizes.set(0, s);
          this.aspect = s.h / s.w;
          this.gotAspect = true;
          return s;
        }
      } catch (_) { /* fall through to the estimate */ }
    }
    const w = this.gotAspect && this.sizes.has(0) ? this.sizes.get(0).w : 1000;
    return { w, h: Math.round(w * this.aspect) };
  }

  render(i, el, w, h, slot) {
    return new Promise((resolve) => {
      const img = new Image();
      img.decoding = 'async';
      img.alt = '';
      slot.img = img;
      img.onload = () => {
        if (slot.token !== cur.token || slot.gen !== slot.liveGen) { resolve(); return; }
        const nw = img.naturalWidth, nh = img.naturalHeight;
        if (nw && nh) {
          this.sizes.set(i, { w: nw, h: nh });
          if (!this.gotAspect) { this.aspect = nh / nw; this.gotAspect = true; }
          // correct the base height so CSS keeps deriving the right box at any zoom
          const base = fitBase({ w: nw, h: nh });
          if (Math.abs(base.h - Math.round(h / (liveZoom || 1))) > 2) {
            setPageBase(el, base);
            invalidateOffsets();
            scheduleMeasure();
          }
        }
        el.querySelector('img')?.remove();
        el.insertBefore(img, el.firstChild);
        resolve();
      };
      img.onerror = () => resolve();
      img.src = this.url(i);
    });
  }

  unload(i, el, slot) {
    if (slot.img) { slot.img.src = ''; slot.img = null; }   // abandons an in-flight decode
    el.querySelector('img')?.remove();
  }

  thumbUrl(i) { return this.url(i); }
  async outline() { return []; }
  destroy() {}
}

function qualityBudget() {
  switch (opt('quality')) {
    case 'crisp': return 24e6;
    case 'light': return 6e6;
    default: return 12e6;
  }
}

/* ============================ reader ============================ */

function wireReader() {
  $('btn-back').onclick = closeBook;
  $('btn-fav').onclick = () => { if (cur.book) { toggleFavourite(cur.book, null); updateChrome(); } };
  $('btn-zoomreset').onclick = resetZoom;
  $('btn-full').onclick = toggleFullscreen;
  $('btn-toc').onclick = togglePane;
  $('toc-close').onclick = togglePane;
  $('btn-bookmark').onclick = toggleBookmark;
  $('btn-manga').onclick = () => { setRtl(!cur.rtl); };
  $('btn-pagemode').onclick = cyclePageMode;
  $('btn-fitmode').onclick = cycleFitMode;
  $('btn-axis').onclick = () => {
    setOpt('contAxis', opt('contAxis') === 'v' ? 'h' : 'v');
    relayout(true);
    updateChrome();
  };

  document.querySelectorAll('.ptab').forEach((t) => {
    t.onclick = () => {
      document.querySelectorAll('.ptab').forEach((x) => x.classList.toggle('active', x === t));
      $('pane-toc').hidden = t.dataset.pane !== 'toc';
      $('pane-marks').hidden = t.dataset.pane !== 'marks';
      $('pane-thumbs').hidden = t.dataset.pane !== 'thumbs';
      if (t.dataset.pane === 'thumbs') renderThumbs();
      if (t.dataset.pane === 'marks') renderMarks();
    };
  });

  // Tap-to-turn, delegated from the stage so the overlay never has to intercept pointer
  // events. A click that ends a text selection, or lands on a link, is not a page turn.
  let downAt = null;
  stage.addEventListener('mousedown', (e) => { downAt = { x: e.clientX, y: e.clientY }; });
  stage.addEventListener('click', (e) => {
    const from = downAt; downAt = null;
    if (e.button !== 0) return;
    if (e.target.closest('a, button, input, .textlayer')) return;
    if (from && (Math.abs(e.clientX - from.x) > 6 || Math.abs(e.clientY - from.y) > 6)) return;  // a drag
    const sel = window.getSelection();
    if (sel && !sel.isCollapsed) return;
    const r = stage.getBoundingClientRect();
    const f = (e.clientX - r.left) / Math.max(1, r.width);
    if (f < 0.3) step(cur.rtl ? 1 : -1);
    else if (f > 0.7) step(cur.rtl ? -1 : 1);
  });

  surface.addEventListener('scroll', onScroll, { passive: true });

  // Full touchpad control, in one handler:
  //   pinch  -> Chromium reports a trackpad pinch as wheel + ctrlKey, so that IS the zoom
  //   shift  -> horizontal pan on any layout
  //   plain  -> normal pan; in cont-h a vertical two-finger scroll drives the row sideways,
  //             which is the gesture that makes horizontal reading feel right on a laptop
  surface.addEventListener('wheel', (e) => {
    if (e.ctrlKey || e.metaKey) {
      if (cur.epub) {
        // text reflows rather than scaling: step the font instead
        const dir = e.deltaY < 0 ? 1 : -1;
        setOpt('epubFontSize', Math.min(40, Math.max(11, (+opt('epubFontSize') || 17) + dir)));
        applyEpubVars();
        toast(opt('epubFontSize') + 'px', 900);
      } else {
        // Compound off liveZoom, NOT opt('zoom'): opt() only catches up 180ms after the
        // gesture ends, so using it freezes the base and every event aims at the same
        // target — the gesture moves once and then stalls.
        // Clamp first: a trackpad pinch reports deltaY of ~1-10 per event, a mouse
        // ctrl+wheel notch reports 100+. Without a clamp one notch would jump 60%.
        // /110 rather than /180 — the gesture covers useful zoom range in fewer fingers'
        // worth of travel without becoming twitchy.
        const d = Math.max(-50, Math.min(50, e.deltaY));
        setZoom(liveZoom * Math.exp(-d / 110), e.clientX, e.clientY);
      }
      e.preventDefault();
      return;
    }
    if (opt('scrollFeel') === 'off' && !e.shiftKey && cur.mode !== 'cont-h') return;

    let dx = e.deltaX, dy = e.deltaY;
    if (e.deltaMode === 1) { dx *= 16; dy *= 16; }            // some mice report lines, not pixels
    else if (e.deltaMode === 2) { dx *= surface.clientWidth; dy *= surface.clientHeight; }
    dx *= SCROLL_GAIN; dy *= SCROLL_GAIN;

    if (e.shiftKey && Math.abs(dy) > Math.abs(dx)) {          // shift: pan sideways
      smoothBy(dy, 0);
      e.preventDefault();
      return;
    }
    // In a horizontal row a vertical two-finger scroll drives the row — unless zoom has made
    // the page taller than the viewport, in which case the vertical axis belongs to the page.
    if (cur.mode === 'cont-h' && Math.abs(dy) > Math.abs(dx) && !canScrollY()) {
      smoothBy(dy, 0);
      e.preventDefault();
      return;
    }
    // Paged modes hold only the current spread, so scrolling can never reach the next page on
    // its own. Walk down the page, then flip at the edge — which is what makes the touchpad
    // able to move through a book without touching the arrow keys. Route the DOMINANT axis:
    // a horizontal swipe used to fall through and push against zero horizontal extent.
    if (cur.mode === 'paged') {
      wheelPaged(Math.abs(dx) > Math.abs(dy) ? dx : dy);
      e.preventDefault();
      return;
    }
    smoothBy(dx, dy);
    e.preventDefault();
  }, { passive: false });

  // Middle-drag / space-drag panning, for when a page is zoomed well past the viewport.
  let pan = null;
  surface.addEventListener('pointerdown', (e) => {
    if (e.button !== 1) return;                  // middle button only
    smoothStop();
    pan = { x: e.clientX, y: e.clientY, l: getSX(), t: surface.scrollTop, s: rtlActive() ? -1 : 1 };
    surface.setPointerCapture(e.pointerId);
    surface.style.cursor = 'grabbing';
    e.preventDefault();
  });
  surface.addEventListener('pointermove', (e) => {
    if (!pan) return;
    setSX(pan.l - pan.s * (e.clientX - pan.x));
    surface.scrollTop = pan.t - (e.clientY - pan.y);
  });
  const endPan = () => { if (pan) smoothSync(); pan = null; surface.style.cursor = ''; };
  surface.addEventListener('pointerup', endPan);
  surface.addEventListener('pointercancel', endPan);

  const track = $('sb-track');
  const seekAt = (clientX) => {
    const r = track.getBoundingClientRect();
    let f = (clientX - r.left) / Math.max(1, r.width);
    f = Math.min(1, Math.max(0, f));
    if (cur.rtl && cur.mode === 'cont-h') f = 1 - f;
    gotoPage(Math.round(f * (cur.count - 1)), true);
  };
  track.addEventListener('mousedown', (e) => {
    smoothStop();                         // dragging the bar must not fight the glide
    seekAt(e.clientX);
    const mv = (ev) => seekAt(ev.clientX);
    const up = () => { window.removeEventListener('mousemove', mv); window.removeEventListener('mouseup', up); };
    window.addEventListener('mousemove', mv);
    window.addEventListener('mouseup', up);
  });

  window.addEventListener('resize', () => { if (cur.book) relayout(false); });
}

async function openBook(id) {
  const b = byId.get(id);
  if (!b) return;
  cur.book = b;
  cur.placed = false;
  cur.token++;
  // Two books can be opening at once: a second is chosen while the first still loads. The first must then leave everything
  // alone, or its pages, its error or its place would land on the second.
  const opening = ++cur.opening;
  const overtaken = () => opening !== cur.opening;
  document.body.dataset.view = 'reader';
  $('loading').hidden = false;
  $('reader-error').hidden = true;
  $('loading-text').textContent = 'Opening ' + b.title + '…';
  pages.textContent = '';
  cur.pages = [];
  cur.rtl = b.isMangaSet ? b.isManga : !!S.mangaDefault;
  document.title = b.title + ' — Shepherd Reader';
  $('tb-title').textContent = b.title;
  $('tb-sub').textContent = '';
  applyTheme();
  if (opt('keepAwake')) host.keepAwake(true);

  // keep the local copy in step with the server's Unread -> InProgress promotion, so the next
  // progress save cannot send a stale status back
  if (b.status === 0) b.status = 1;
  b.lastRead = Date.now();          // so this book is at the head of Continue reading on return
  api.post('/api/book/opened?id=' + encodeURIComponent(id)).catch(() => {});
  loadAnnots(id);

  const t0 = performance.now();
  try {
    // Never spin forever. If a format backend wedges, say so instead of showing a spinner
    // with no end — that is indistinguishable from a crash to whoever is holding the laptop.
    await withTimeout(45000, 'opening this book', (async () => {
      if (b.type === 'pdf') {
        const source = await PdfSource.open(b);
        if (overtaken()) { source.destroy(); return; }
        cur.source = source;
        cur.epub = null;
        cur.count = cur.source.count;
        host.log('info', 'pdf open ok: ' + cur.count + ' pages in ' + Math.round(performance.now() - t0) + 'ms');
        await buildPages();
        if (overtaken()) return;
        const toc = await source.outline();
        if (overtaken()) return;
        cur.toc = toc;
      } else if (b.type === 'epub') {
        await openEpub(b);
        if (overtaken()) return;
        host.log('info', 'epub open ok: ' + cur.count + ' sections');
      } else {
        const source = await ComicSource.open(b);
        if (overtaken()) return;
        cur.source = source;
        cur.epub = null;
        cur.count = cur.source.count;
        host.log('info', 'comic open ok: ' + cur.count + ' pages');
        await buildPages();
        if (overtaken()) return;
        cur.toc = [];
      }
    })());
  } catch (e) {
    const msg = (e && e.message) ? e.message : 'unknown error';
    host.log('error', 'open failed [' + b.type + '] ' + b.name + ': ' + msg);
    if (overtaken()) return;
    $('loading').hidden = true;
    const err = $('reader-error');
    err.hidden = false;
    if (b.type === 'cbr' && !lib.rarAvailable) {
      err.textContent = 'Opening .cbr needs WinRAR or 7-Zip installed. PDF, EPUB and .cbz work without it.';
    } else if (/password/i.test(msg)) {
      err.textContent = 'This PDF is password protected, and Shepherd Reader cannot unlock it yet.';
    } else {
      err.textContent = 'Could not open this book: ' + msg;
    }
    updateChrome();
    return;
  }

  if (overtaken()) return;
  $('loading').hidden = true;
  if (b.pages !== cur.count) { b.pages = cur.count; patchBook(b.id, { pages: cur.count }); }
  updateChrome();
  renderToc();
  cur.placed = true;
  gotoPage(Math.min(b.currentPage || 0, Math.max(0, cur.count - 1)), true);

  // gotoPage lands on the page's leading edge; the saved offset WITHIN that page is what makes
  // it reopen exactly where you were rather than at the top of the right page. Cover stores
  // ScrollX/ScrollY for precisely this and we were persisting them without ever reading them.
  if (cur.mode !== 'paged' && (b.scrollX || b.scrollY)) {
    requestAnimationFrame(() => {
      smoothStop();
      if (cur.mode === 'cont-h') setSX(b.scrollX || 0);
      else surface.scrollTop = b.scrollY || 0;
      smoothSync();
      sweep();
    });
  }
}

function closeBook() {
  saveProgress(true);
  cur.token++;
  cur.opening++;
  if (cur.source) { cur.source.destroy(); cur.source = null; }
  cur.epub = null;
  cur.pages = [];
  pages.textContent = '';
  cur.book = null;
  host.keepAwake(false);
  document.body.dataset.view = 'library';
  document.body.classList.remove('pane-open');
  $('tocpane').hidden = true;
  document.title = 'Shepherd Reader | Library';
  $('tb-title').textContent = 'Library';
  $('tb-sub').textContent = '';
  applyTheme();
  updateChrome();
  renderCounts();
  renderGrid();
}

// Mode resolution: the four page modes collapse to three surface layouts.
function resolveMode() {
  const pm = opt('pageMode');
  if (pm === 'cont') return opt('contAxis') === 'h' ? 'cont-h' : 'cont-v';
  return 'paged';
}

function perScreen() {
  const pm = opt('pageMode');
  return (pm === 'two' || pm === 'twoCover') ? 2 : 1;
}

async function buildPages() {
  cur.mode = resolveMode();
  pages.dataset.mode = cur.mode;
  pages.dataset.rtl = cur.rtl ? '1' : '0';
  surface.dataset.rtl = cur.rtl ? '1' : '0';
  surface.dataset.mode = cur.mode;
  rtlSign = 0;                          // re-detect: the axis convention depends on direction      // #surface needs it too, for the overflow rules
  pages.textContent = '';
  cur.pages = [];

  const opening = cur.opening;
  const first = await cur.source.natural(0);
  if (opening !== cur.opening) return;
  cur.lastNatural = first;      // fallback size for pages whose real dimensions aren't known yet
  const box = fitBase(first);
  liveZoom = committedZoom = opt('zoom') || 1;
  pages.style.setProperty('--z', String(liveZoom));
  applyGestureScale(1);
  baseW = baseH = 0;
  invalidateOffsets();

  for (let i = 0; i < cur.count; i++) {
    const el = document.createElement('div');
    el.className = 'pg pending';
    el.dataset.i = String(i);
    setPageBase(el, box);
    if (opt('showPageNumber') !== 'off') {
      const n = document.createElement('span');
      n.className = 'pnum';
      n.textContent = String(i + 1);
      el.appendChild(n);
    }
    cur.pages.push({ el, state: 'idle', token: cur.token, gen: 0, liveGen: 0, task: null, img: null });
    if (cur.mode !== 'paged') pages.appendChild(el);
  }
  if (cur.mode === 'paged') renderPagedSlots();
  sweep();
}

// The stage size and fit mode are the same for every page in a sweep, so read them once and
// pass the result down. Reading layout per page inside a write loop is what caused the thrash.
/* The space actually available to a page must come from the SAME number the layout spends.
 *
 * This subtracted the inter-page gap (12px) while #pages reserves the outer edge inset
 * (--edge, 22px) — a 20px shortfall. Consequences were much larger than the number suggests:
 * fit-height/width/page never truly fit, which left ~20px of phantom vertical scroll, and every
 * "is this page taller than the viewport, i.e. am I zoomed in?" test read that slack as a zoomed
 * page. That silently killed the signature gesture (a vertical two-finger swipe driving the
 * horizontal row) and burned the first flick in every paged mode. Read the real padding.
 */
function fitContext() {
  const pad = parseFloat(getComputedStyle(pages).paddingTop) || 0;
  return {
    availW: Math.max(80, stage.clientWidth - pad * 2),
    availH: Math.max(80, stage.clientHeight - pad * 2),
    cols: cur.mode === 'paged' ? perScreen() : 1,
    fit: opt('fitMode'),
    mode: cur.mode,
  };
}

// Sub-pixel rounding means a perfectly fitted page can still report 1-3px of scroll range, so
// "does this axis actually scroll" needs a tolerance rather than an exact zero.
const FIT_SLACK = 4;
function canScrollY() { return surface.scrollHeight - surface.clientHeight > FIT_SLACK; }

/* The page's box at zoom 1. Zoom is applied by CSS via --z, never baked in here.
 *
 * Each mode now does exactly what it says. The old code silently rewrote 'width' to fit-height
 * whenever the layout was a horizontal row, so two of the four options produced an identical
 * box and the control looked broken. Fit-width in a horizontal row is a legitimate choice —
 * it just means you scroll down within a page and sideways between them.
 */
function fitBase(nat, ctx) {
  const c = ctx || fitContext();
  const perCol = (c.availW - (c.cols - 1) * 2) / c.cols;
  const ar = nat.h / nat.w;
  let w;
  switch (c.fit) {
    case 'width':  w = perCol; break;                          // fill the width, scroll vertically
    case 'height': w = c.availH / ar; break;                   // fill the height, scroll sideways
    case 'page':   w = Math.min(perCol, c.availH / ar); break;  // whole page visible, no scrolling
    case 'actual': w = nat.w; break;                           // 1:1 with the source
    default:       w = perCol;
  }
  w = Math.max(40, w);
  return { w: Math.round(w), h: Math.round(w * ar) };
}

// Absolute pixels including zoom, for the few callers that need a concrete size.
function fitBox(nat, ctx) {
  const b = fitBase(nat, ctx);
  const z = opt('zoom') || 1;
  return { w: Math.round(b.w * z), h: Math.round(b.h * z) };
}

function setPageBase(el, box) {
  el.style.setProperty('--w0', box.w);
  el.style.setProperty('--h0', box.h);
}

let measureTimer = null;
function scheduleMeasure() {
  clearTimeout(measureTimer);
  measureTimer = setTimeout(() => { if (cur.book) sweep(); }, 80);
}

/* ---- zoom ----
 * A full rebuild per zoom step would recreate hundreds of page elements and drop every
 * bitmap, which pinch-zoom makes obvious. Instead: resize the boxes (pure style writes, and
 * the canvas/img inside is width:100% so it stretches instantly), keep the point under the
 * cursor fixed, then re-render only the visible pages once the gesture settles.
 */
const ZOOM_MIN = 0.15, ZOOM_MAX = 8;
let zoomSettle = null;

// Only for genuine layout changes (window resize, fit mode, page gap) — never for zoom.
// All layout is read once up front, then only writes happen.
function resizeBoxes() {
  const n = liveCount();
  const ctx = fitContext();
  for (let i = 0; i < n; i++) {
    const slot = cur.pages[i];
    if (!slot) continue;
    const nat = (cur.source && cur.source.sizes && cur.source.sizes.get(i)) || cur.lastNatural;
    if (!nat) continue;
    setPageBase(slot.el, fitBase(nat, ctx));
  }
  invalidateOffsets();
}


let liveZoom = 1;              // the value CSS is currently showing
let zoomRect = null;           // surface rect, cached for the duration of a gesture
let zoomRaf = 0;
let pendingZoom = null;

let committedZoom = 1;         // the zoom actually baked into layout (--z on #pages)
let baseW = 0, baseH = 0;      // #pages layout size at committedZoom

function measureBase() {
  baseW = pages.scrollWidth;
  baseH = pages.scrollHeight;
}

// During a gesture #pages is only *visually* scaled, so #surface would think the content is
// still its unscaled size. The spacer is absolutely positioned, so giving it the scaled
// dimensions restores correct scroll bounds without reflowing a single page.
/* The scale origin has to match how the layout positions content on each axis.
 *
 * #pages centres its cross axis (align-items: center). On an axis with scroll room, content
 * starts at the edge and scrolling handles position, so the origin belongs at 0. On an axis
 * with NO scroll room the content is centred, and scaling about 0 drags it toward that edge —
 * which is exactly why zooming out in vertical mode pushed the page leftward. Origin per axis,
 * recomputed each frame so it stays right as zoom crosses the fits/doesn't-fit boundary.
 */
function gestureOrigin() {
  const ox = maxSX() > 2 ? '0px' : '50%';
  const oy = (surface.scrollHeight - surface.clientHeight) > 2 ? '0px' : '50%';
  return ox + ' ' + oy;
}

function applyGestureScale(k) {
  if (k === 1) {
    pages.style.transform = '';
    pages.style.transformOrigin = '';
    pages.style.willChange = '';
    spacer.hidden = true;
    return;
  }
  pages.style.transformOrigin = gestureOrigin();
  pages.style.transform = 'scale(' + k + ')';
  pages.style.willChange = 'transform';
  spacer.style.width = Math.ceil(baseW * k) + 'px';
  spacer.style.height = Math.ceil(baseH * k) + 'px';
  spacer.hidden = false;
}


// One transform write per frame, then let the compositor do it. Everything expensive —
// layout, persisting to the server, re-rasterising — is deferred until the gesture stops.
function setZoom(z, anchorX, anchorY) {
  if (!cur.book || cur.epub) return;
  z = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, z));
  if (Math.abs(z - liveZoom) < 0.0004) return;
  if (!zoomRect) {
    zoomRect = surface.getBoundingClientRect();
    // Kill any momentum first. A glide still lerping toward an old target would keep
    // writing scrollLeft between zoom frames and drag the anchor along with it.
    smoothStop();
  }
  pendingZoom = {
    z,
    ax: anchorX == null ? zoomRect.width / 2 : anchorX - zoomRect.left,
    ay: anchorY == null ? zoomRect.height / 2 : anchorY - zoomRect.top,
  };
  if (zoomRaf) return;
  zoomRaf = requestAnimationFrame(commitZoomFrame);
}

// Runs at most once per frame, no matter how fast the trackpad reports. The only layout-
// affecting writes are two scroll offsets and the spacer's size — never a page.
function commitZoomFrame() {
  zoomRaf = 0;
  const p = pendingZoom;
  pendingZoom = null;
  if (!p || !cur.book) return;
  if (!baseW) measureBase();
  const k = p.z / liveZoom;
  const cx = getSX() + p.ax;
  const cy = surface.scrollTop + p.ay;
  liveZoom = p.z;
  suppressSweep = true;                 // the scroll writes below are ours, not the user's
  applyGestureScale(p.z / committedZoom);
  // Grow the scroll extent BEFORE moving, and force the layout to flush. Without the
  // flush the browser clamps scrollLeft against the pre-gesture extent, so the anchor
  // slides toward whichever edge you are near — that is the "zoom leans right" drift.
  void surface.scrollWidth;
  // keep the point under the pointer fixed
  setSX(cx * k - p.ax);
  surface.scrollTop = cy * k - p.ay;
  smoothSync();                         // the glide must not fight the anchor
  badgeZoom(p.z);
  clearTimeout(zoomSettle);
  zoomSettle = setTimeout(settleZoom, 170);
}

/* Anchor on content, not on a scroll number. Folding the transform into real layout rounds
 * every page box independently, so the total content size shifts by a few pixels and a raw
 * scrollLeft no longer points at the same place. Remembering "page N, 43% across, 12% down"
 * survives that exactly. */
function captureAnchor() {
  const n = liveCount();
  if (!n) return null;
  // Mid-gesture #pages carries a transform, so scrollLeft/Top are in SCALED space while
  // offsetLeft/offsetWidth stay in unscaled layout space. Everything below is converted to
  // scaled space first — mixing the two is what threw the view thousands of pixels on settle.
  const g = committedZoom ? liveZoom / committedZoom : 1;
  const horiz = cur.mode === 'cont-h';
  const cxv = getSX() + surface.clientWidth / 2;
  const cyv = surface.scrollTop + surface.clientHeight / 2;
  const target = horiz ? cxv : cyv;

  let best = 0, bestD = Infinity;
  for (let i = 0; i < n; i++) {
    const el = cur.pages[i].el;
    const a = (horiz ? pageStart(el) : el.offsetTop) * g;
    const s = pageSize(el) * g;
    const d = Math.abs(a + s / 2 - target);
    if (d < bestD) { bestD = d; best = i; }
  }
  const el = cur.pages[best].el;
  const w = (el.offsetWidth || 1) * g, h = (el.offsetHeight || 1) * g;
  return {
    i: best,
    fx: (cxv - (horiz ? pageStart(el) : el.offsetLeft) * g) / w,
    fy: (cyv - el.offsetTop * g) / h,
  };
}

function restoreAnchor(a) {
  if (!a) return;
  const el = cur.pages[a.i] && cur.pages[a.i].el;
  if (!el) return;
  // by now the transform is cleared, so layout space IS visual space
  const w = el.offsetWidth || 1, h = el.offsetHeight || 1;
  const maxY = Math.max(0, surface.scrollHeight - surface.clientHeight);
  setSX(pageStart(el) + a.fx * w - surface.clientWidth / 2);
  surface.scrollTop = Math.max(0, Math.min(maxY, el.offsetTop + a.fy * h - surface.clientHeight / 2));
}

// Re-rasterise at the new scale WITHOUT unloading first. render() swaps the canvas only once
// the new one is ready, so the page never blinks back to a placeholder — dropping the bitmaps
// up front is what made the screen flash on pinch release.
function rerenderInPlace() {
  const n = liveCount();
  for (let i = 0; i < n; i++) {
    const slot = cur.pages[i];
    if (!slot || slot.state !== 'ready') continue;
    slot.state = 'idle';                 // eligible for reload, but its canvas stays on screen
  }
  sweep();
}

// Gesture over: fold the transform into layout, persist once, re-rasterise once — and hold
// position exactly while doing it.
function settleZoom() {
  zoomRect = null;
  if (!cur.book) { suppressSweep = false; return; }
  const anchor = captureAnchor();
  committedZoom = liveZoom;
  pages.style.setProperty('--z', String(liveZoom));
  applyGestureScale(1);
  void surface.scrollWidth;             // flush the new layout before measuring or scrolling
  measureBase();
  invalidateOffsets();
  restoreAnchor(anchor);
  smoothSync();
  suppressSweep = false;
  setOpt('zoom', liveZoom);
  rerenderInPlace();
}

function nudgeZoom(factor) { setZoom(liveZoom * factor, null, null); }
function resetZoom() { setZoom(1, null, null); }

// A dedicated element beats reusing toast(): no timers churning per frame.
let badgeHide = null;
function badgeZoom(z) {
  const el = $('zoom-badge');
  el.textContent = Math.round(z * 100) + '%';
  el.hidden = false;
  clearTimeout(badgeHide);
  badgeHide = setTimeout(() => { el.hidden = true; }, 900);
  updateZoomReset();
}

// A way back to 100% that does not require remembering a keyboard shortcut. Only present when
// there is something to undo.
function updateZoomReset() {
  const btn = $('btn-zoomreset');
  if (!btn) return;
  const off = !!cur.book && !cur.epub && Math.abs((liveZoom || 1) - 1) > 0.01;
  btn.hidden = !off;
  if (off) btn.textContent = Math.round(liveZoom * 100) + '%';
}

async function relayout(keepPage) {
  if (!cur.book || !cur.source) return;
  const page = cur.page;
  cur.token++;
  await buildPages();
  updateChrome();
  gotoPage(keepPage === false ? page : page, true);
}

function renderPagedSlots() {
  invalidateOffsets();
  pages.textContent = '';
  const n = perScreen();
  const pm = opt('pageMode');
  let start = cur.page;
  if (n === 2) {
    if (pm === 'twoCover') {
      // Page 0 is the cover and sits ALONE; pairs start at 1 (1|2, 3|4, ...). The old
      // arithmetic paired 0 with 1 and then showed 1 again in the next spread.
      start = cur.page === 0 ? 0 : 1 + Math.floor((cur.page - 1) / 2) * 2;
    } else {
      start = Math.floor(cur.page / 2) * 2;
    }
  }
  // the cover in twoCover mode occupies its spread alone
  const shown = (pm === 'twoCover' && start === 0) ? 1 : n;
  cur.pagedCount = shown;                 // so step()/wheelPaged advance by the real spread size
  for (let k = 0; k < shown; k++) {
    const i = start + k;
    if (i >= cur.count) {
      const blank = document.createElement('div');
      blank.className = 'pg blank';
      const b = cur.pages[start] ? cur.pages[start].el.getBoundingClientRect() : null;
      if (b) { blank.style.width = b.width + 'px'; blank.style.height = b.height + 'px'; }
      pages.appendChild(blank);
      continue;
    }
    pages.appendChild(cur.pages[i].el);
  }
  cur.pagedStart = start;
  // Keep the index consistent with what is on screen: cur.page is always the FIRST page of the
  // visible spread. Without this, stepping off the twoCover cover left cur.page one ahead of the
  // spread actually rendered, so the readout and progress disagreed with the pages.
  if (cur.page !== start) cur.page = start;
}

/* ---- the preload window: load inside it, release outside it ---- */

/* ---- weighted scrolling ----
 * A raw `scrollLeft += deltaY` per wheel tick lands the view in a new place instantly, which
 * reads as light and jittery — each tick is a jump. Instead the wheel feeds a target and the
 * view eases toward it every frame, so momentum carries and settles. Lower factor = heavier.
 */
// Retuned lighter: 0.105 was so damped that covering ground took real effort. These still
// glide and settle, but reach the target in a handful of frames rather than dozens.
const SCROLL_EASE = { heavy: 0.17, medium: 0.26, snappy: 0.40 };
// Distance multiplier per wheel tick. A trackpad reports small deltas, and mapping them 1:1
// meant a lot of finger travel for very little page.
const SCROLL_GAIN = 1.7;
const smooth = { x: 0, y: 0, active: false, raf: 0 };

// smooth.x is LOGICAL (0 = reading start), so the glide works identically in RTL.
function smoothSync() {
  smooth.x = getSX();
  smooth.y = surface.scrollTop;
}

function smoothStop() {
  if (smooth.raf) cancelAnimationFrame(smooth.raf);
  smooth.raf = 0;
  smooth.active = false;
  smoothSync();
}

function smoothBy(dx, dy) {
  if (!smooth.active) smoothSync();
  smoothTo(smooth.x + dx, smooth.y + dy);
}

function smoothTo(x, y) {
  const maxY = Math.max(0, surface.scrollHeight - surface.clientHeight);
  const cx = Math.max(0, Math.min(maxSX(), x));
  const cy = Math.max(0, Math.min(maxY, y));
  if (opt('scrollFeel') === 'off') {
    setSX(cx);
    surface.scrollTop = cy;
    smoothSync();
    return;
  }
  if (!smooth.active) smoothSync();
  smooth.x = cx;
  smooth.y = cy;
  if (!smooth.active) {
    smooth.active = true;
    smooth.raf = requestAnimationFrame(smoothTick);
  }
}

function smoothTick() {
  const ease = SCROLL_EASE[opt('scrollFeel')] || SCROLL_EASE.medium;
  const nowX = getSX();
  const dx = smooth.x - nowX;
  const dy = smooth.y - surface.scrollTop;
  // sub-pixel remainder: land exactly and stop, so we never spin a rAF forever
  if (Math.abs(dx) < 0.35 && Math.abs(dy) < 0.35) {
    setSX(smooth.x);
    surface.scrollTop = smooth.y;
    smooth.active = false;
    smooth.raf = 0;
    return;
  }
  setSX(nowX + dx * ease);
  surface.scrollTop += dy * ease;
  smooth.raf = requestAnimationFrame(smoothTick);
}

let sweepQueued = false;
let suppressSweep = false;     // set while zoom is driving scrollLeft/Top itself
function onScroll() {
  if (suppressSweep || sweepQueued) return;
  sweepQueued = true;
  requestAnimationFrame(() => { sweepQueued = false; sweep(); trackPage(); });
}

// cur.count and cur.pages are both replaced when a book opens, but not in the same tick, and a
// scroll rAF queued by the previous book can fire in between. Always walk the array, never the
// declared count.
function liveCount() { return Math.min(cur.count, cur.pages.length); }

/* ---- RTL coordinates ----
 * With `direction: rtl` the browser flips the horizontal axis, and browsers historically
 * disagree about whether scrollLeft then runs 0 -> -max or max -> 0. Rather than assume,
 * detect it once per layout and express everything internally in LOGICAL space: 0 is always
 * the first page and it always increases as you read forward, whichever way the pixels go.
 */
let rtlSign = 0;               // 0 = unknown, -1 = negative convention, +1 = positive
function rtlActive() { return cur.rtl && cur.mode === 'cont-h'; }

function detectRtlSign() {
  if (!rtlActive()) { rtlSign = 0; return; }
  const keep = surface.scrollLeft;
  surface.scrollLeft = -99999;
  rtlSign = surface.scrollLeft < 0 ? -1 : 1;
  surface.scrollLeft = keep;
}

function maxSX() { return Math.max(0, surface.scrollWidth - surface.clientWidth); }

// logical horizontal scroll offset (0 = reading start)
function getSX() {
  if (!rtlActive()) return surface.scrollLeft;
  if (rtlSign === 0) detectRtlSign();
  return rtlSign < 0 ? -surface.scrollLeft : maxSX() - surface.scrollLeft;
}

function setSX(v) {
  const clamped = Math.max(0, Math.min(maxSX(), v));
  if (!rtlActive()) { surface.scrollLeft = clamped; return; }
  if (rtlSign === 0) detectRtlSign();
  surface.scrollLeft = rtlSign < 0 ? -clamped : maxSX() - clamped;
}

// logical start offset of a page along the scroll axis
let rtlOrigin = 0;             // right edge of page 0 = the reading start in RTL
function refreshRtlOrigin() {
  if (!rtlActive() || !cur.pages.length) { rtlOrigin = 0; return; }
  const first = cur.pages[0].el;
  rtlOrigin = first.offsetLeft + first.offsetWidth;
}

function pageStart(el) {
  if (cur.mode !== 'cont-h') return el.offsetTop;
  if (!rtlActive()) return el.offsetLeft;
  return Math.max(0, rtlOrigin - (el.offsetLeft + el.offsetWidth));
}
function pageSize(el) { return cur.mode === 'cont-h' ? el.offsetWidth : el.offsetHeight; }

/* Offsets are cached and searched, not scanned. The old version read offsetLeft/offsetTop/
 * offsetWidth/offsetHeight for every page on every scroll frame — ~1,400 forced layout reads
 * per frame on a 350-page book, which is why scrolling felt heavy on its own and became
 * unusable while zooming. Now the layout is measured once per change and binary-searched. */
let offsets = null;            // starts[i] and ends[i] along the scroll axis
let offsetsAxis = null;

function invalidateOffsets() { offsets = null; }

function buildOffsets() {
  const n = liveCount();
  refreshRtlOrigin();
  const horiz = cur.mode === 'cont-h';
  const starts = new Float64Array(n);
  const ends = new Float64Array(n);
  // logical space, so the array stays ascending in index even when reading right-to-left
  for (let i = 0; i < n; i++) {
    const el = cur.pages[i].el;
    const a = pageStart(el);
    starts[i] = a;
    ends[i] = a + pageSize(el);
  }
  offsets = { starts, ends, n };
  offsetsAxis = (horiz ? 'h' : 'v') + (rtlActive() ? 'r' : '');
}

// First index still meaningfully in view. The epsilon matters: landing exactly on page N's
// leading edge leaves page N-1 ending precisely at `pos`, and counting that as visible made
// `step` re-target the same page forever.
const EDGE_EPS = 2;
function lowerBound(ends, n, pos) {
  let lo = 0, hi = n - 1, ans = n - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (ends[mid] > pos + EDGE_EPS) { ans = mid; hi = mid - 1; } else lo = mid + 1;
  }
  return ans;
}

function visibleRange() {
  const n = liveCount();
  if (!n) return [0, 0];
  if (cur.mode === 'paged') {
    const s = Math.min(cur.pagedStart || 0, n - 1);
    return [s, Math.min(n - 1, s + perScreen() - 1)];
  }
  const horiz = cur.mode === 'cont-h';
  const wantAxis = (horiz ? 'h' : 'v') + (rtlActive() ? 'r' : '');
  if (!offsets || offsets.n !== n || offsetsAxis !== wantAxis) buildOffsets();
  const start = horiz ? getSX() : surface.scrollTop;
  const size = horiz ? surface.clientWidth : surface.clientHeight;
  const lo = lowerBound(offsets.ends, n, start);
  let hi = lo;
  while (hi + 1 < n && offsets.starts[hi + 1] <= start + size) hi++;
  return [lo, hi];
}

function sweep() {
  const n = liveCount();
  if (!cur.book || !cur.source || !n) return;
  const [lo, hi] = visibleRange();
  const before = Math.max(0, +opt('preloadBefore') || 0);
  const after = Math.max(0, +opt('preloadAfter') || 0);
  const wantLo = Math.max(0, lo - before);
  const wantHi = Math.min(n - 1, hi + after);
  // a slack ring outside the window avoids thrashing on small scroll jitters
  const keepLo = Math.max(0, wantLo - 2);
  const keepHi = Math.min(n - 1, wantHi + 2);

  for (let i = 0; i < n; i++) {
    const slot = cur.pages[i];
    if (!slot) continue;
    if (i >= keepLo && i <= keepHi) continue;
    if (slot.state === 'idle') continue;
    slot.liveGen++;                       // invalidates any in-flight render for this page
    cur.source.unload(i, slot.el, slot);
    slot.el.classList.add('pending');
    slot.state = 'idle';
  }

  // load nearest-first so what you're looking at resolves before what you might reach
  const order = [];
  for (let i = wantLo; i <= wantHi; i++) order.push(i);
  const mid = (lo + hi) / 2;
  order.sort((a, b) => Math.abs(a - mid) - Math.abs(b - mid));
  for (const i of order) loadPage(i);
}

const MAX_INFLIGHT = 3;
let inflight = 0;
const pending = [];

function loadPage(i) {
  const slot = cur.pages[i];
  if (!slot || slot.state !== 'idle') return;
  slot.state = 'queued';
  pending.push(i);
  pump();
}

function pump() {
  while (inflight < MAX_INFLIGHT && pending.length) {
    const i = pending.shift();
    const slot = cur.pages[i];
    if (!slot || slot.state !== 'queued') continue;
    slot.state = 'loading';
    slot.token = cur.token;
    slot.gen = ++slot.liveGen;
    inflight++;
    const el = slot.el;
    // pages outside the DOM (paged mode) have no offsets, so fall back to the derived box
    const z = liveZoom || 1;
    const w = el.offsetWidth || Math.round((+el.style.getPropertyValue('--w0') || 600) * z);
    const h = el.offsetHeight || Math.round((+el.style.getPropertyValue('--h0') || 900) * z);
    Promise.resolve(cur.source.render(i, el, w, h, slot))
      .then(() => {
        if (slot.token === cur.token && slot.gen === slot.liveGen) {
          slot.state = 'ready';
          el.classList.remove('pending');
        } else if (slot.state === 'loading') {
          slot.state = 'idle';
        }
      })
      .catch(() => { if (slot.state === 'loading') slot.state = 'idle'; })
      .finally(() => { inflight--; pump(); });
  }
}

/* ---- navigation ---- */

function step(dir) {
  if (!cur.book) return;
  if (cur.mode === 'paged') {
    gotoPage(cur.page + dir * perScreen(), true);
    return;
  }
  // Advance by exactly ONE page. Scrolling 0.9x the viewport looks right in a vertical column
  // but at fit-height in a horizontal row a page is only a third of the viewport wide, so one
  // press skipped three or four of them.
  const horiz = cur.mode === 'cont-h';
  if (cur.mode === 'paged') { gotoPage(cur.page + dir * spreadSize(), true); return; }
  const target = Math.max(0, Math.min(liveCount() - 1, cur.page + dir));
  const el = cur.pages[target] && cur.pages[target].el;
  if (el) { glideToPage(target); return; }
  const amount = (horiz ? surface.clientWidth : surface.clientHeight) * 0.9;
  if (horiz) smoothBy(dir * amount, 0);
  else smoothBy(0, dir * amount);
}

// Glide to a page's leading edge, letting the weighted scroll carry it.
function glideToPage(i) {
  const el = cur.pages[i] && cur.pages[i].el;
  if (!el) return;
  const pad = opt('gap');
  if (cur.mode === 'cont-h') smoothTo(pageStart(el) - pad, surface.scrollTop);
  else smoothTo(getSX(), el.offsetTop - pad);
  cur.page = i;
  updateReadout();
  saveProgress(false);
  markTocCurrent();
}

/* Wheel handling for the paged modes. A page taller than the viewport is walked first; a flip
 * only happens once the edge is actually reached, and then not again until a short cooldown
 * passes — otherwise a single trackpad flick (which fires dozens of events) would tear through
 * five pages at once. */
let flipAccum = 0;
const FLIP_THRESHOLD = 110;     // px of wheel travel at the edge before the page turns

function wheelPaged(d) {
  const dir = d > 0 ? 1 : -1;
  const max = surface.scrollHeight - surface.clientHeight;
  if (max > FIT_SLACK) {
    // compare against where the glide is HEADING, not where it currently is, or a press
    // during momentum reads as 'not at the edge yet' and gets swallowed
    const at = smooth.active ? smooth.y : surface.scrollTop;
    const atEdge = dir > 0 ? at >= max - FIT_SLACK : at <= FIT_SLACK;
    if (!atEdge) { flipAccum = 0; smoothBy(0, d); return; }
  }
  /* Accumulate travel rather than gating on a wall clock. A trackpad flick fires dozens of
   * events: a timer either tore through several pages or threw away the tail of the flick and
   * capped steady scrolling at ~4 pages/s. A distance threshold makes one flick one turn while
   * still letting sustained scrolling keep turning. */
  if (flipAccum !== 0 && Math.sign(flipAccum) !== dir) flipAccum = 0;   // direction reversed
  flipAccum += d;
  if (Math.abs(flipAccum) < FLIP_THRESHOLD) return;
  flipAccum = 0;

  const from = cur.page;
  gotoPage(cur.page + dir * spreadSize(), true);
  if (cur.page === from) return;              // already at one end of the book
  // arrive at the edge you came from, so a long document reads continuously
  requestAnimationFrame(() => {
    smoothStop();
    surface.scrollTop = dir > 0 ? 0 : Math.max(0, surface.scrollHeight - surface.clientHeight);
    smoothSync();
  });
}

// How many pages the CURRENT spread holds. In twoCover the cover stands alone, so advancing by
// perScreen() from it would jump straight past page 1.
function spreadSize() {
  if (cur.mode !== 'paged') return 1;
  return cur.pagedCount || perScreen();
}

// In paged mode at fit-width a page is taller than the viewport, so PageDn/Space should walk
// down the current page and only turn when they reach the bottom — turning immediately would
// skip most of the page. Landing on a new spread starts it from the edge you arrived at.
function scrollOrStep(dir) {
  if (cur.mode === 'paged') {
    const max = surface.scrollHeight - surface.clientHeight;
    if (max > FIT_SLACK) {
      // compare against where the glide is HEADING, not where it currently is, or a press
      // during momentum reads as 'not at the edge yet' and gets swallowed
      const at = smooth.active ? smooth.y : surface.scrollTop;
      const atEdge = dir > 0 ? at >= max - FIT_SLACK : at <= FIT_SLACK;
      if (!atEdge) { smoothBy(0, dir * surface.clientHeight * 0.88); return; }
      const from = cur.page;
      gotoPage(cur.page + dir * spreadSize(), true);
      if (cur.page !== from) {
        // stop the glide before writing scrollTop, or smoothTick eases straight back to its
        // stale target and the keypress is undone
        requestAnimationFrame(() => {
          smoothStop();
          surface.scrollTop = dir > 0 ? 0 : Math.max(0, surface.scrollHeight - surface.clientHeight);
          smoothSync();
        });
      }
      return;
    }
    step(dir);
    return;
  }
  step(dir);
}

function gotoPage(i, hard) {
  if (!cur.book || !cur.count) return;
  i = Math.min(cur.count - 1, Math.max(0, i | 0));
  if (i !== cur.page) pushHistory(cur.page);
  cur.page = i;
  if (cur.mode === 'paged') {
    renderPagedSlots();
    sweep();
  } else {
    const el = cur.pages[i] && cur.pages[i].el;
    if (el) {
      smoothStop();                       // a jump, not a glide: land immediately
      if (cur.mode === 'cont-h') setSX(pageStart(el) - opt('gap'));
      else surface.scrollTop = el.offsetTop - opt('gap');
      smoothSync();
    }
    sweep();
  }
  updateReadout();
  saveProgress(false);
  if (hard) markTocCurrent();
}

/* Which page are you actually on?
 *
 * This used to be `cur.mode === 'cont-h' ? lo : lo` — a dead ternary that always took the FIRST
 * visible index. At fit-height three pages share the screen, so at maximum scroll `lo` is
 * count-3: progress capped short of 100%, and "Finished" was mathematically unreachable.
 * The page a reader means is the one under the middle of the viewport.
 */
function trackPage() {
  if (cur.mode === 'paged') return;
  const n = liveCount();
  if (!n) return;
  const [lo] = visibleRange();
  /* The page you are "on" is the one at the reading edge — the first one in view. Using the
   * centre-most page instead disagreed with explicit navigation: gliding to page 1's leading
   * edge left pages 1..3 on screen, the centre one was 2, and one arrow press reported two
   * pages. Completion no longer depends on this number (readProgress reads the scroll position),
   * so the leading edge is free to be the honest answer — except at the very end of the strip,
   * where the last page IS on screen and the readout should say so. */
  let p = lo;
  if (readProgress() >= 0.999) p = n - 1;
  if (p !== cur.page) {
    cur.page = p;
    updateReadout();
    saveProgress(false);
    markTocCurrent();
  }
}

// Fraction of the book consumed. In continuous modes this comes from the scroll position, so it
// reaches exactly 1 at the end of the strip no matter how many pages share the viewport.
function readProgress() {
  const n = liveCount();
  if (n <= 1) return cur.page > 0 ? 1 : 0;
  if (cur.mode === 'paged') return Math.min(1, cur.page / (n - 1));
  const horiz = cur.mode === 'cont-h';
  const max = horiz ? maxSX() : (surface.scrollHeight - surface.clientHeight);
  if (max <= 2) return 1;                       // whole book fits on screen
  const at = horiz ? getSX() : surface.scrollTop;
  return Math.max(0, Math.min(1, at / max));
}

let progTimer = null;
function saveProgress(now) {
  // A book still opening, or one that did not open, stands at page 1 or at the last book's page: not a place anybody read to.
  if (!cur.book || !cur.placed) return;
  const b = cur.book;
  b.currentPage = cur.page;
  b.scrollX = getSX();
  b.scrollY = surface.scrollTop;
  b.progress = readProgress();

  /* Status was the bug behind an always-empty "Currently reading". Opening a book POSTs
   * /api/book/opened, and the server promotes Unread -> InProgress. But this patch then sent
   * `status: b.status` from the CLIENT, which still held the pre-open value of 0 — so every
   * progress save immediately clobbered the promotion back to Unread. Measured: 0 books
   * reading while 12 had real progress.
   *
   * Only send status when this client is the one deciding it, and derive it from the position
   * rather than echoing a value we may not own. */
  // Keep the LOCAL copy in step, not just the server's. "Continue reading" sorts on lastRead,
  // and this only ever set it in the patch — so the in-memory book kept whatever timestamp it
  // had at load and the home row never reordered until the app was restarted.
  b.lastRead = Date.now();
  const patch = { currentPage: b.currentPage, scrollX: b.scrollX, scrollY: b.scrollY,
                  progress: b.progress, lastRead: b.lastRead };

  // A one-page PDF or single-image CBZ is 100% read the instant it opens, which used to file it
  // as Finished before the user had looked at it — and it could then never be un-finished.
  // Completion needs both the end AND a real book, or an explicit choice from the book menu.
  const atEnd = b.progress >= 0.995;
  const multiPage = cur.count > 1;
  if (atEnd && multiPage && b.status !== 2) { b.status = 2; patch.status = 2; }
  else if (!atEnd && b.status !== 1) { b.status = 1; patch.status = 1; }

  clearTimeout(progTimer);
  if (now) patchBook(b.id, patch);
  else progTimer = setTimeout(() => patchBook(b.id, patch), 700);
}

/* ---- history markers: a fading breadcrumb trail (Comics++) ---- */

function pushHistory(page) {
  if (page == null || page < 0) return;
  const max = Math.max(0, +opt('historyMarkers') || 0);
  if (!max) return;
  cur.history = cur.history.filter((h) => h.page !== page);
  cur.history.push({ page, at: Date.now() });
  while (cur.history.length > max) cur.history.shift();
  renderMarkers();
}

function renderMarkers() {
  const box = $('sb-markers');
  box.textContent = '';
  if (!cur.count) return;
  const pos = (p) => {
    let f = cur.count > 1 ? p / (cur.count - 1) : 0;
    if (cur.rtl && cur.mode === 'cont-h') f = 1 - f;
    return (f * 100) + '%';
  };
  const n = cur.history.length;
  cur.history.forEach((h, idx) => {
    const d = document.createElement('div');
    d.className = 'mk hist';
    d.style.left = pos(h.page);
    d.style.opacity = String(0.25 + 0.65 * ((idx + 1) / Math.max(1, n)));   // age -> transparency
    d.title = 'Was on page ' + (h.page + 1);
    box.appendChild(d);
  });
  for (const bm of cur.bookmarks) {
    const d = document.createElement('div');
    d.className = 'mk bm';
    d.style.left = pos(bm.page);
    d.title = bm.name || 'Bookmark, page ' + (bm.page + 1);
    box.appendChild(d);
  }
}

// Aquile lets you choose what the footer shows; same set here.
function applyFooter() {
  const mode = opt('footer') || 'pages-title-progress';
  document.body.classList.toggle('no-footer', mode === 'none');
  $('scrollbar').hidden = mode === 'none';
  $('sb-readout').hidden = mode === 'none';
  $('sb-track').style.display = (mode === 'pages') ? 'none' : '';
  if (cur.book) updateReadout();
}

function updateReadout() {
  const mode = opt('footer') || 'pages-title-progress';
  $('sb-page').textContent = String(cur.page + 1);
  $('sb-total').textContent = String(cur.count);
  let f = cur.count > 1 ? cur.page / (cur.count - 1) : 0;
  $('sb-progress').style.width = (f * 100) + '%';
  $('sb-thumb').style.left = (f * 100) + '%';
  $('tb-sub').textContent = (cur.book && mode.indexOf('title') >= 0) ? (cur.page + 1) + ' / ' + cur.count : '';
  $('btn-bookmark').classList.toggle('on', cur.bookmarks.some((b) => b.page === cur.page));
  renderMarkers();
}

/* ---- annotations ---- */

async function loadAnnots(id) {
  cur.bookmarks = [];
  cur.history = [];
  try {
    const a = await api.get('/api/annots?id=' + encodeURIComponent(id));
    cur.bookmarks = Array.isArray(a.bookmarks) ? a.bookmarks : [];
  } catch (_) {}
  renderMarkers();
}

function saveAnnots() {
  if (!cur.book) return;
  api.post('/api/annots?id=' + encodeURIComponent(cur.book.id), {
    bookmarks: cur.bookmarks, highlights: [], notes: [],
  }).catch(() => {});
}

function toggleBookmark() {
  if (!cur.book) return;
  const at = cur.bookmarks.findIndex((b) => b.page === cur.page);
  if (at >= 0) { cur.bookmarks.splice(at, 1); toast('Bookmark removed'); }
  else { cur.bookmarks.push({ page: cur.page, name: 'Page ' + (cur.page + 1), at: Date.now() }); toast('Bookmarked page ' + (cur.page + 1)); }
  cur.bookmarks.sort((a, b) => a.page - b.page);
  saveAnnots();
  updateReadout();
  renderMarks();
}

/* ---- side pane ---- */

function togglePane() {
  const p = $('tocpane');
  p.hidden = !p.hidden;
  document.body.classList.toggle('pane-open', !p.hidden);
  $('btn-toc').classList.toggle('on', !p.hidden);
  if (!p.hidden) { renderToc(); renderMarks(); }
  // the pane takes 288px off the stage, so every page box is now the wrong size
  if (cur.book) requestAnimationFrame(() => { resizeBoxes(); invalidateOffsets(); sweep(); });
}

function renderToc() {
  const box = $('pane-toc');
  box.textContent = '';
  if (!cur.toc.length) {
    box.innerHTML = '<div class="pane-empty">This book has no table of contents.</div>';
    return;
  }
  cur.toc.forEach((it, idx) => {
    const b = document.createElement('button');
    b.className = 'toc-i';
    b.style.paddingLeft = (8 + it.depth * 12) + 'px';
    b.textContent = it.label || 'Section ' + (idx + 1);
    b.dataset.page = String(it.page != null ? it.page : -1);
    b.onclick = () => {
      if (cur.epub) { gotoEpubHref(it.href); return; }
      if (it.page >= 0) gotoPage(it.page, true);
    };
    box.appendChild(b);
  });
  markTocCurrent();
}

function markTocCurrent() {
  const items = [...document.querySelectorAll('#pane-toc .toc-i')];
  if (!items.length) return;
  let best = null;
  for (const el of items) {
    const p = +el.dataset.page;
    if (p >= 0 && p <= cur.page) best = el;
  }
  items.forEach((el) => el.classList.toggle('cur', el === best));
}

function renderMarks() {
  const box = $('pane-marks');
  box.textContent = '';
  if (!cur.bookmarks.length) {
    box.innerHTML = '<div class="pane-empty">No bookmarks yet. Press <b>B</b> while reading to drop one — there is no limit.</div>';
    return;
  }
  for (const bm of cur.bookmarks) {
    const row = document.createElement('div');
    row.className = 'mk-row';
    const nm = document.createElement('span');
    nm.textContent = bm.name || 'Page ' + (bm.page + 1);
    const pn = document.createElement('span');
    pn.className = 'pg-n';
    pn.textContent = String(bm.page + 1);
    const del = document.createElement('button');
    del.className = 'del'; del.textContent = '×';
    del.onclick = (e) => {
      e.stopPropagation();
      cur.bookmarks = cur.bookmarks.filter((x) => x !== bm);
      saveAnnots(); updateReadout(); renderMarks();
    };
    row.append(nm, pn, del);
    row.onclick = () => gotoPage(bm.page, true);
    box.appendChild(row);
  }
}

function renderThumbs() {
  const box = $('pane-thumbs');
  box.textContent = '';
  if (!cur.source || cur.epub) {
    box.innerHTML = '<div class="pane-empty">Page thumbnails are available for PDFs and comics.</div>';
    return;
  }
  const wrap = document.createElement('div');
  wrap.className = 'thumbs';
  const isComic = cur.source instanceof ComicSource;
  for (let i = 0; i < cur.count; i++) {
    const t = document.createElement('div');
    t.className = 'thumb' + (i === cur.page ? ' cur' : '');
    const n = document.createElement('span');
    n.textContent = String(i + 1);
    t.appendChild(n);
    if (isComic) {
      const img = new Image();
      img.loading = 'lazy'; img.decoding = 'async';
      img.src = cur.source.thumbUrl(i);
      t.insertBefore(img, n);
    }
    t.onclick = () => gotoPage(i, true);
    wrap.appendChild(t);
  }
  box.appendChild(wrap);
}

/* ---- mode toggles ---- */

const PAGE_MODES = ['one', 'two', 'twoCover', 'cont'];
const PAGE_MODE_LABEL = { one: '1 page', two: '2 pages', twoCover: '2 + cover', cont: 'Scroll' };
const FIT_MODES = ['width', 'height', 'page', 'actual'];
const FIT_LABEL = { width: 'Fit W', height: 'Fit H', page: 'Fit page', actual: '1:1' };

function cyclePageMode() {
  const i = PAGE_MODES.indexOf(opt('pageMode'));
  setOpt('pageMode', PAGE_MODES[(i + 1) % PAGE_MODES.length]);
  relayout(true);
  updateChrome();
  toast(PAGE_MODE_LABEL[opt('pageMode')]);
}

function cycleFitMode() {
  const i = FIT_MODES.indexOf(opt('fitMode'));
  setOpt('fitMode', FIT_MODES[(i + 1) % FIT_MODES.length]);
  relayout(true);
  updateChrome();
  toast(FIT_LABEL[opt('fitMode')]);
}

function setRtl(on) {
  cur.rtl = on;
  if (cur.book) {
    cur.book.isManga = on; cur.book.isMangaSet = true;
    patchBook(cur.book.id, { isManga: on });
  }
  pages.dataset.rtl = on ? '1' : '0';
  surface.dataset.rtl = on ? '1' : '0';
  rtlSign = 0;
  invalidateOffsets();
  updateChrome();
  updateReadout();
  toast(on ? 'Right-to-left (manga)' : 'Left-to-right');
}

function updateChrome() {
  const reading = !!cur.book;
  for (const id of ['btn-back', 'btn-pagemode', 'btn-fitmode', 'btn-manga', 'btn-bookmark', 'btn-fav', 'btn-toc', 'btn-full']) {
    $(id).hidden = !reading;
  }
  // the sidebar belongs to the library; while reading it has nothing to toggle
  $('btn-side').hidden = reading;
  $('btn-axis').hidden = !reading || opt('pageMode') !== 'cont';
  if (!reading) return;
  $('btn-pagemode').textContent = PAGE_MODE_LABEL[opt('pageMode')];
  $('btn-fitmode').textContent = FIT_LABEL[opt('fitMode')];
  $('btn-axis').textContent = opt('contAxis') === 'h' ? '↔' : '↕';
  $('btn-manga').classList.toggle('on', cur.rtl);
  const fav = !!(cur.book && cur.book.favorite);
  $('btn-fav').classList.toggle('on', fav);
  $('btn-fav').textContent = fav ? '★' : '☆';
  $('btn-fav').title = fav ? 'Remove from favourites (D)' : 'Favourite this book (D)';
  $('btn-full').classList.toggle('on', isFullscreen);
  updateZoomReset();
}

/* ============================ epub ============================ */

async function openEpub(book) {
  const opening = cur.opening;
  const meta = await api.get('/api/epub?id=' + encodeURIComponent(book.id));
  if (opening !== cur.opening) return;
  if (meta.error) throw new Error(meta.error);
  cur.epub = meta;
  cur.source = null;
  cur.count = Math.max(1, meta.spine.length);
  cur.toc = (meta.toc || []).map((t) => ({ label: t.label, href: t.href, depth: t.depth, page: hrefToSpine(meta, t.href) }));
  cur.mode = 'cont-v';
  pages.dataset.mode = 'cont-v';
  pages.dataset.rtl = '0';
  surface.dataset.mode = 'cont-v';
  surface.dataset.rtl = '0';
  rtlSign = 0;
  pages.textContent = '';
  cur.pages = [];
  applyEpubVars();
  for (let i = 0; i < cur.count; i++) {
    const el = document.createElement('div');
    el.className = 'pg blank';
    el.dataset.i = String(i);
    el.style.width = 'min(100%, ' + opt('epubWidth') + 'em)';
    el.style.height = 'auto';
    cur.pages.push({ el, state: 'idle', token: cur.token, gen: 0, liveGen: 0 });
    pages.appendChild(el);
  }
  cur.source = {
    count: cur.count,
    natural: async () => ({ w: 800, h: 1000 }),
    render: (i, el, w, h, slot) => renderEpubChapter(i, el, slot),
    unload: (i, el) => { el.textContent = ''; },
    outline: async () => cur.toc,
    destroy: () => {},
  };
  sweep();
}

function applyEpubVars() {
  document.body.style.setProperty('--epub-fs', opt('epubFontSize') + 'px');
  document.body.style.setProperty('--epub-lh', String(opt('epubLineHeight')));
  document.body.style.setProperty('--epub-width', opt('epubWidth') + 'em');
}

function hrefToSpine(meta, href) {
  if (!href) return -1;
  const i = meta.spine.findIndex((s) => s.href === href);
  return i;
}

function gotoEpubHref(href) {
  const i = hrefToSpine(cur.epub, href);
  if (i >= 0) gotoPage(i, true);
}

async function renderEpubChapter(i, el, slot) {
  const ch = cur.epub.spine[i];
  if (!ch) return;
  const url = '/api/epubres?id=' + encodeURIComponent(cur.book.id) + '&href=' + encodeURIComponent(ch.href);
  const res = await fetch(url);
  if (!res.ok) return;
  const text = await res.text();
  if (slot.token !== cur.token || slot.gen !== slot.liveGen) return;

  const doc = new DOMParser().parseFromString(text, 'application/xhtml+xml');
  const host2 = document.createElement('div');
  host2.className = 'epub-doc';
  host2.appendChild(cleanChapter(doc, ch.href));
  el.textContent = '';
  el.classList.remove('pending');
  el.appendChild(host2);
  scheduleMeasure();
}

/* What a chapter may bring into the page. An EPUB is a small website, and this page is the one the engine answers, so a chapter is
 * built again out of what a book needs to be read: these tags, these attributes, and nothing that runs, sends, or dresses the app.
 * A tag that is not listed gives up its words and goes; one in EPUB_DROP goes whole. Shepherd's Library reads a chapter the same
 * way (ui/src/lib/epub.ts). The policy the engine sends with the page is the second wall: whatever slipped through runs nothing. */
const EPUB_TAGS = new Set(('a abbr address article aside b bdi bdo big blockquote br caption center cite code col colgroup dd del details dfn div dl dt em '
  + 'figcaption figure footer h1 h2 h3 h4 h5 h6 header hr i img ins kbd li main mark nav ol p pre q rp rt ruby s samp section small span strong sub '
  + 'summary sup table tbody td tfoot th thead time tr tt u ul var wbr').split(' '));
const EPUB_MATH = new Set(('math menclose merror mfrac mi mmultiscripts mn mo mover mpadded mphantom mprescripts mroot mrow ms mspace msqrt mstyle msub '
  + 'msubsup msup mtable mtd mtext mtr munder munderover none semantics').split(' '));
const EPUB_DROP = new Set(('annotation annotation-xml applet audio base button canvas dialog embed form frame frameset head iframe input link meta noscript object '
  + 'option script select style template textarea title video').split(' '));
const EPUB_ATTR = new Set(['lang', 'dir', 'title', 'alt', 'width', 'height', 'colspan', 'rowspan', 'headers', 'scope', 'span', 'start', 'reversed', 'type', 'value',
  'open', 'datetime', 'align', 'valign', 'display', 'mathvariant', 'stretchy', 'linethickness', 'columnalign', 'accent', 'fence', 'separator']);
const EPUB_STYLE = ['text-align', 'text-indent', 'text-decoration', 'font-style', 'font-weight', 'font-variant', 'vertical-align', 'direction', 'white-space'];
const MATH_NS = 'http://www.w3.org/1998/Math/MathML';
const XLINK_NS = 'http://www.w3.org/1999/xlink';

function cleanChapter(doc, chapterHref) {
  // Resources inside an EPUB are relative to the chapter file; they are asked of the host.
  const baseDir = chapterHref.includes('/') ? chapterHref.slice(0, chapterHref.lastIndexOf('/')) : '';
  const resolve = (h) => {
    if (!h || /^([a-z][a-z0-9+.-]*:|#|\/\/)/i.test(h)) return null;
    const parts = baseDir ? baseDir.split('/') : [];
    for (const seg of h.split('#')[0].split('/')) {
      if (!seg || seg === '.') continue;
      if (seg === '..') { parts.pop(); continue; }
      parts.push(seg);
    }
    return parts.join('/');
  };
  const picture = (href, alt) => {
    const v = (href || '').trim();
    const z = /^data:image\//i.test(v) ? null : resolve(v);
    const img = document.createElement('img');
    img.alt = alt || '';
    if (z) img.src = '/api/epubres?id=' + encodeURIComponent(cur.book.id) + '&href=' + encodeURIComponent(z);
    else if (/^data:image\//i.test(v)) img.src = v;
    return img;
  };
  const drawing = (svg) => {
    const alt = svg.querySelector('title') ? svg.querySelector('title').textContent.trim() : '';
    const image = svg.querySelector('image');
    // Calibre wraps a book's cover in a drawing that holds one picture; the picture is what was meant.
    if (image) return picture(image.getAttributeNS(XLINK_NS, 'href') || image.getAttribute('href'), alt);
    // Any other drawing is shown as a picture, and a drawing shown as a picture runs nothing and fetches nothing.
    const img = document.createElement('img');
    img.alt = alt;
    img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(new XMLSerializer().serializeToString(svg));
    if (!/^[\d.]+(px|pt|em)?$/.test(svg.getAttribute('width') || '')) img.style.width = '100%';
    return img;
  };
  const link = (a, v) => {
    if (/^https?:/i.test(v)) { a.href = v; a.target = '_blank'; a.rel = 'noopener noreferrer'; return; }
    const z = resolve(v);
    a.href = '#';
    a.addEventListener('click', (e) => {
      e.preventDefault();
      if (z) gotoEpubHref(z);
    });
  };
  const children = (from, to) => {
    for (const n of from.childNodes) {
      if (n.nodeType === Node.TEXT_NODE || n.nodeType === Node.CDATA_SECTION_NODE) to.appendChild(document.createTextNode(n.data));
      else if (n.nodeType === Node.ELEMENT_NODE) element(n, to);
    }
    return to;
  };
  const element = (src, to) => {
    const tag = src.localName.toLowerCase();
    if (EPUB_DROP.has(tag)) return;
    if (tag === 'svg') { to.appendChild(drawing(src)); return; }
    const math = src.namespaceURI === MATH_NS && EPUB_MATH.has(tag);
    if (!math && !EPUB_TAGS.has(tag)) { children(src, to); return; }
    if (tag === 'img') {
      const img = picture(src.getAttribute('src'), src.getAttribute('alt'));
      for (const k of ['width', 'height', 'title']) if (src.hasAttribute(k)) img.setAttribute(k, src.getAttribute(k));
      to.appendChild(img);
      return;
    }
    const el = math ? document.createElementNS(MATH_NS, tag) : document.createElement(tag);
    for (const a of src.attributes) if (EPUB_ATTR.has(a.localName.toLowerCase())) el.setAttribute(a.localName.toLowerCase(), a.value);
    if (!math && src.style) for (const k of EPUB_STYLE) { const v = src.style.getPropertyValue(k); if (v) el.style.setProperty(k, v); }
    if (tag === 'a' && src.hasAttribute('href')) link(el, src.getAttribute('href').trim());
    to.appendChild(children(src, el));
  };
  return children(doc.body || doc.documentElement, document.createDocumentFragment());
}

/* ============================ keyboard ============================ */
// Defaults follow Cover's map, which is the most complete of the three readers.

function wireKeys() {
  window.addEventListener('keydown', (e) => {
    const tag = (e.target && e.target.tagName) || '';
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
    if (!$('modal').hidden) { if (e.key === 'Escape') closeModal(); return; }

    if ((e.key === 'b' || e.key === 'B') && (e.ctrlKey || e.metaKey)) { e.preventDefault(); toggleSidebar(); return; }

    if (document.body.dataset.view === 'library') {
      if (e.key === '/' || (e.key === 'f' && e.ctrlKey)) { e.preventDefault(); $('search').focus(); }
      return;
    }

    const k = e.key;
    const ctrl = e.ctrlKey || e.metaKey;
    let handled = true;
    switch (true) {
      case k === 'Escape' && isFullscreen: toggleFullscreen(false); break;
      case k === 'Backspace' || k === 'Escape': closeBook(); break;
      case k === 'F11': toggleFullscreen(); break;
      case k === 'd' || k === 'D': if (cur.book) { toggleFavourite(cur.book, null); updateChrome(); } break;
      // ctrl variants MUST precede the plain ones: switch(true) takes the first match, so
      // `k === 'PageDown'` above would have swallowed Ctrl+PageDown and next-book never fired
      case k === 'PageDown' && ctrl: nextBook(1); break;
      case k === 'PageUp' && ctrl: nextBook(-1); break;
      case k === 'PageDown' || k === ' ': scrollOrStep(1); break;
      case k === 'PageUp': scrollOrStep(-1); break;
      case k === 'ArrowRight': step(cur.rtl ? -1 : 1); break;
      case k === 'ArrowLeft': step(cur.rtl ? 1 : -1); break;
      case k === 'ArrowDown': if (cur.mode === 'paged') scrollOrStep(1); else handled = false; break;
      case k === 'ArrowUp': if (cur.mode === 'paged') scrollOrStep(-1); else handled = false; break;
      case k === 'Home': gotoPage(0, true); break;
      case k === 'End': gotoPage(cur.count - 1, true); break;
      case k === 's' || k === 'S': step(1); break;
      case k === 'z' || k === 'Z': step(-1); break;
      case k === 'm' || k === 'M': setRtl(!cur.rtl); break;
      case k === 'p' || k === 'P': cyclePageMode(); break;
      case k === 'f' && !ctrl: cycleFitMode(); break;
      case k === 'f' && ctrl: toggleFullscreen(); break;
      case k === 'b' || k === 'B': toggleBookmark(); break;
      case k === 't' || k === 'T': togglePane(); break;
      case k === 'n' || k === 'N': cycleBrightness(); break;
      case k === '+' || k === '=': nudgeZoom(1.15); break;
      case k === '-' || k === '_': nudgeZoom(1 / 1.15); break;
      case k === '0': resetZoom(); break;
      default: handled = false;
    }
    if (handled) e.preventDefault();
  });
}

function cycleBrightness() {
  const steps = [0, 0.2, 0.4, 0.6];
  const i = steps.indexOf(+opt('brightness'));
  const v = steps[(i + 1) % steps.length];
  setOpt('brightness', v);
  $('dim').style.opacity = String(v);
  toast(v === 0 ? 'Brightness: full' : 'Dimmed ' + Math.round(v * 100) + '%');
}

// Roll from one volume of a series into the next without going back to the library.
async function nextBook(dir) {
  if (!cur.book) return;
  try {
    const r = await api.get('/api/series?id=' + encodeURIComponent(cur.book.id));
    const at = r.current;
    const to = r.books[at + dir];
    if (!to) { toast(dir > 0 ? 'Last book in this series' : 'First book in this series'); return; }
    openBook(to.id);
    toast(to.title);
  } catch (_) {}
}

/* ============================ settings modal ============================ */

// centred = a dialog (book info); otherwise a popover anchored under the toolbar, Aquile-style
function openModal(title, build, centred) {
  $('modal-title').textContent = title;
  $('modal').classList.toggle('centred', !!centred);
  const body = $('modal-body');
  body.textContent = '';
  build(body);
  $('modal').hidden = false;
}
function openModalCentred(title, build) { openModal(title, build, true); }
function closeModal() { $('modal').hidden = true; }
$('modal-close').onclick = closeModal;
$('modal').addEventListener('mousedown', (e) => { if (e.target.id === 'modal') closeModal(); });

function rowSelect(body, label, hint, value, options, onChange) {
  const row = document.createElement('div');
  row.className = 'row';
  const l = document.createElement('label');
  l.textContent = label;
  if (hint) { const h = document.createElement('span'); h.className = 'hint'; h.textContent = hint; l.appendChild(h); }
  const sel = document.createElement('select');
  for (const [v, n] of options) {
    const o = document.createElement('option'); o.value = v; o.textContent = n; sel.appendChild(o);
  }
  sel.value = String(value);
  sel.onchange = () => onChange(sel.value);
  row.append(l, sel);
  body.appendChild(row);
}

function rowRange(body, label, hint, value, min, max, stepv, onChange) {
  const row = document.createElement('div');
  row.className = 'row';
  const l = document.createElement('label');
  l.textContent = label;
  if (hint) { const h = document.createElement('span'); h.className = 'hint'; h.textContent = hint; l.appendChild(h); }
  const inp = document.createElement('input');
  inp.type = 'range'; inp.min = min; inp.max = max; inp.step = stepv; inp.value = value;
  const out = document.createElement('span');
  out.style.cssText = 'min-width:2.5em;text-align:right;color:var(--fg-faint);font-size:11px';
  out.textContent = String(value);
  inp.oninput = () => { out.textContent = inp.value; onChange(+inp.value); };
  row.append(l, inp, out);
  body.appendChild(row);
}

function rowCheck(body, label, hint, value, onChange) {
  const row = document.createElement('div');
  row.className = 'row';
  const l = document.createElement('label');
  l.textContent = label;
  if (hint) { const h = document.createElement('span'); h.className = 'hint'; h.textContent = hint; l.appendChild(h); }
  const cb = document.createElement('input');
  cb.type = 'checkbox'; cb.checked = !!value;
  cb.onchange = () => onChange(cb.checked);
  row.append(l, cb);
  body.appendChild(row);
}

function openSettings() {
  openModal('Settings', (body) => {
    // ---- page themes (Aquile's grid) ----
    body.appendChild(sec('Page themes'));
    const grid = document.createElement('div');
    grid.className = 'pt-grid';
    const active = opt('pageTheme') || 'sepia';
    for (const t of PAGE_THEMES) {
      const b = document.createElement('button');
      b.className = 'pt' + (active === t.id ? ' on' : '') + (t.id === 'custom' ? ' pt-custom' : '');
      if (t.id === 'custom') {
        for (let i = 0; i < 4; i++) b.appendChild(document.createElement('i'));
        const s = document.createElement('span');
        s.textContent = t.name;
        s.style.color = '#fff';
        s.style.textShadow = '0 1px 3px rgba(0,0,0,.7)';
        b.appendChild(s);
      } else {
        b.textContent = t.name;
        b.style.background = t.bg;
        b.style.color = t.fg;
      }
      b.onclick = () => {
        setOpt('pageTheme', t.id);
        applyPageTheme();
        syncNativeTheme();
        grid.querySelectorAll('.pt').forEach((x) => x.classList.toggle('on', x === b));
        customRow.hidden = t.id !== 'custom';
      };
      grid.appendChild(b);
    }
    body.appendChild(grid);

    const customRow = document.createElement('div');
    customRow.className = 'row';
    customRow.hidden = active !== 'custom';
    {
      const l = document.createElement('label');
      l.textContent = 'Custom colours';
      const hint = document.createElement('span');
      hint.className = 'hint';
      hint.textContent = 'Page background and text.';
      l.appendChild(hint);
      const bgI = document.createElement('input');
      bgI.type = 'color'; bgI.value = opt('customPageBg');
      const fgI = document.createElement('input');
      fgI.type = 'color'; fgI.value = opt('customPageFg');
      bgI.oninput = () => { setOpt('customPageBg', bgI.value); applyPageTheme(); };
      fgI.oninput = () => { setOpt('customPageFg', fgI.value); applyPageTheme(); };
      customRow.append(l, bgI, fgI);
    }
    body.appendChild(customRow);

    // ---- page layout (Aquile's two-icon picker) ----
    body.appendChild(sec('Page layout'));
    const pl = document.createElement('div');
    pl.className = 'pl-grid';
    // cols describes the diagram: one entry per column, value = number of bars drawn
    const layouts = [
      { id: 'cont', label: 'Scroll', cols: [6] },
      { id: 'one', label: 'Single page', cols: [3] },
      { id: 'two', label: 'Two pages', cols: [3, 3] },
      { id: 'twoCover', label: 'Two + cover', cols: [3, 3], narrow: true },
    ];
    for (const L of layouts) {
      const b = document.createElement('button');
      b.className = 'pl' + (opt('pageMode') === L.id ? ' on' : '') + (L.narrow ? ' narrow' : '');
      b.title = L.label;
      const art = document.createElement('div');
      art.className = 'art';
      for (const bars of L.cols) {
        const col = document.createElement('div');
        for (let i = 0; i < bars; i++) col.appendChild(document.createElement('u'));
        art.appendChild(col);
      }
      const cap = document.createElement('b');
      cap.textContent = L.label;
      b.append(art, cap);
      b.onclick = () => {
        setOpt('pageMode', L.id);
        pl.querySelectorAll('.pl').forEach((x) => x.classList.toggle('on', x === b));
        if (cur.book) { relayout(true); updateChrome(); }
        toast(L.label);
      };
      pl.appendChild(b);
    }
    body.appendChild(pl);

    body.appendChild(sec('Appearance'));
    rowSelect(body, 'App theme', 'The window chrome, not the page.', S.theme, [
      ['dark', 'Dark'], ['dim', 'Dim'], ['black', 'Black (OLED)'], ['light', 'Light'], ['sepia', 'Sepia'],
    ], (v) => { S.theme = v; saveSettings(); applyTheme(); });

    rowSelect(body, 'Footer layout', null, S.footer, [
      ['pages-title-progress', 'Book pages - Title - Progress'],
      ['pages-progress', 'Book pages - Progress'],
      ['pages', 'Book pages only'],
      ['none', 'Hidden'],
    ], (v) => { S.footer = v; saveSettings(); applyFooter(); });

    rowRange(body, 'Page gap', 'Space between pages.', S.gap, 0, 40, 2, (v) => { S.gap = v; saveSettings(); applyTheme(); if (cur.book) relayout(true); });

    body.appendChild(sec('Reading'));
    rowSelect(body, 'Scroll direction', 'Continuous mode only. Horizontal gives the side-to-side feel.', S.contAxis, [
      ['v', 'Vertical'], ['h', 'Horizontal'],
    ], (v) => { S.contAxis = v; saveSettings(); if (cur.book) { relayout(true); updateChrome(); } });
    rowSelect(body, 'Fit', null, S.fitMode, [
      ['width', 'Fit width'], ['height', 'Fit height'], ['page', 'Fit whole page'], ['actual', 'Actual size'],
    ], (v) => { S.fitMode = v; saveSettings(); if (cur.book) relayout(true); });
    rowSelect(body, 'Scroll feel', 'How much weight the scroll carries as it settles.', S.scrollFeel, [
      ['heavy', 'Heavy — grounded glide'], ['medium', 'Medium'], ['snappy', 'Snappy'], ['off', 'Off — raw'],
    ], (v) => { S.scrollFeel = v; saveSettings(); smoothStop(); });
    rowRange(body, 'Zoom', 'Pinch the touchpad, Ctrl+scroll, or +/− and 0 to reset.',
      Math.round((opt('zoom') || 1) * 100), 25, 400, 5,
      (v) => { if (cur.book) setZoom(v / 100, null, null); else { S.zoom = v / 100; saveSettings(); } });
    rowCheck(body, 'Manga mode by default', 'New books open right-to-left. Books you have set by hand keep their own choice.',
      S.mangaDefault, (v) => { S.mangaDefault = v; saveSettings(); });
    rowSelect(body, 'Page number', null, S.showPageNumber, [
      ['on', 'Always show'], ['fade', 'Fade out'], ['off', 'Hidden'],
    ], (v) => { S.showPageNumber = v; saveSettings(); if (cur.book) relayout(true); });
    rowCheck(body, 'Keep screen awake while reading', null, S.keepAwake, (v) => { S.keepAwake = v; saveSettings(); host.keepAwake(v && !!cur.book); });

    body.appendChild(sec('Performance'));
    rowSelect(body, 'Render quality', 'Crisper pages cost more memory and time.', S.quality, [
      ['crisp', 'Crisp — original size'], ['balanced', 'Balanced'], ['light', 'Light — uses least'],
    ], (v) => { S.quality = v; saveSettings(); if (cur.book) relayout(true); });
    rowRange(body, 'Preload before', 'Pages kept ready behind you.', S.preloadBefore, 0, 12, 1, (v) => { S.preloadBefore = v; saveSettings(); sweep(); });
    rowRange(body, 'Preload after', 'Pages kept ready ahead of you. Higher is smoother but heavier.', S.preloadAfter, 0, 24, 1, (v) => { S.preloadAfter = v; saveSettings(); sweep(); });
    rowRange(body, 'History markers', 'Gold breadcrumbs on the scrollbar showing where you have been.', S.historyMarkers, 0, 40, 1, (v) => { S.historyMarkers = v; saveSettings(); renderMarkers(); });

    body.appendChild(sec('EPUB'));
    rowRange(body, 'Font size', null, S.epubFontSize, 12, 28, 1, (v) => { S.epubFontSize = v; saveSettings(); applyEpubVars(); });
    rowRange(body, 'Line height', null, S.epubLineHeight, 1.2, 2.2, 0.05, (v) => { S.epubLineHeight = v; saveSettings(); applyEpubVars(); });
    rowRange(body, 'Reading width', 'Measured in characters.', S.epubWidth, 28, 80, 2, (v) => { S.epubWidth = v; saveSettings(); applyEpubVars(); });

    body.appendChild(sec('Keyboard'));
    const km = document.createElement('div');
    km.className = 'keymap';
    const keys = [
      ['Next / previous page', 'PageDn / PageUp'], ['Read forward / back', 'S / Z'],
      ['First / last page', 'Home / End'], ['Next / previous book', 'Ctrl+PageDn / Ctrl+PageUp'],
      ['Toggle manga (RTL)', 'M'], ['Cycle page mode', 'P'], ['Cycle fit mode', 'F'],
      ['Bookmark this page', 'B'], ['Contents pane', 'T'], ['Dim / brightness', 'N'],
      ['Zoom in / out / reset', '+ / − / 0'], ['Fullscreen', 'Ctrl+F'], ['Back to library', 'Backspace'],
    ];
    for (const [a, b] of keys) {
      const l = document.createElement('div'); l.textContent = a;
      const r = document.createElement('div');
      const kb = document.createElement('kbd'); kb.textContent = b;
      r.appendChild(kb);
      km.append(l, r);
    }
    body.appendChild(km);

    if (!lib.rarAvailable) {
      body.appendChild(sec('Note'));
      const n = document.createElement('div');
      n.className = 'row';
      n.innerHTML = '<label style="color:var(--fg-dim)">.cbr support needs WinRAR or 7-Zip' +
        '<span class="hint">CBZ, PDF and EPUB work without either.</span></label>';
      body.appendChild(n);
    }
  });
}

/* ============================ first run ============================
 * A fresh profile used to land on the bare "No books yet" panel, which explains nothing and left
 * every reading default undiscovered. This walks the three choices that actually change how the
 * app feels — interface theme, where the books live, and the reading surface — and writes them
 * straight into settings. Gated on S.firstRunDone, so it runs exactly once.
 *
 * Each step applies its choice immediately rather than batching at the end: the window itself is
 * the preview, which is both better to use and one less piece of state to keep in sync.
 */
const FR_UI_THEMES = [
  { id: 'dark', name: 'Dark' },
  { id: 'dim', name: 'Dim' },
  { id: 'black', name: 'Black' },
  { id: 'light', name: 'Light' },
  { id: 'sepia', name: 'Sepia' },
];

const FR_STEPS = ['welcome', 'theme', 'folders', 'reading', 'done'];
const firstRun = { active: false, step: 0, busy: false };

function startFirstRun() {
  firstRun.active = true;
  firstRun.step = 0;
  document.body.classList.add('firstrun');
  $('firstrun').hidden = false;
  $('fr-back').onclick = () => frGo(firstRun.step - 1);
  $('fr-next').onclick = () => frGo(firstRun.step + 1);
  $('fr-skip').onclick = () => frFinish();
  frRender();
}

function frGo(i) {
  if (firstRun.busy) return;
  if (i < 0) return;
  if (i >= FR_STEPS.length) { frFinish(); return; }
  firstRun.step = i;
  frRender();
}

async function frFinish() {
  if (firstRun.busy) return;
  firstRun.active = false;
  S.firstRunDone = true;
  // Written directly rather than through the debounce: the very next thing a user may do is
  // close the window, and a first run that replays itself would be worse than any other bug here.
  try { await api.post('/api/settings', S); } catch (_) { saveSettings(); }
  $('firstrun').hidden = true;
  document.body.classList.remove('firstrun');
  renderGrid();
  renderHome();
}

function frRender() {
  const step = FR_STEPS[firstRun.step];
  const dots = $('fr-steps');
  dots.textContent = '';
  FR_STEPS.forEach((_, i) => {
    const d = document.createElement('i');
    if (i === firstRun.step) d.className = 'on';
    else if (i < firstRun.step) d.className = 'past';
    dots.appendChild(d);
  });

  $('fr-back').hidden = firstRun.step === 0;
  $('fr-skip').hidden = step === 'done';
  $('fr-next').textContent = step === 'done' ? 'Open my library' : 'Continue';

  const b = $('fr-body');
  b.textContent = '';
  // Re-trigger the step transition; without this the animation only plays on first paint.
  b.style.animation = 'none'; void b.offsetWidth; b.style.animation = '';

  if (step === 'welcome') frStepWelcome(b);
  else if (step === 'theme') frStepTheme(b);
  else if (step === 'folders') frStepFolders(b);
  else if (step === 'reading') frStepReading(b);
  else frStepDone(b);
}

function frHead(parent, title, para) {
  const h = document.createElement('h2'); h.className = 'fr-h'; h.textContent = title;
  const p = document.createElement('p'); p.className = 'fr-p'; p.textContent = para;
  parent.append(h, p);
}

function frStepWelcome(b) {
  const badge = document.createElement('div');
  badge.className = 'fr-badge';
  const img = document.createElement('img');
  img.src = '/icon.png'; img.alt = '';
  badge.appendChild(img);
  b.appendChild(badge);
  frHead(b, 'Welcome to Shepherd Reader',
    'A reader for books and comics — PDF, EPUB, CBZ and CBR, with no limit on how many. ' +
    'Three quick choices and you are reading.');
}

function frStepTheme(b) {
  frHead(b, 'Choose your interface',
    'This is the app around your books. Pick one to see it applied straight away — you can change it any time in Settings.');
  const grid = document.createElement('div');
  grid.className = 'fr-grid';
  for (const t of FR_UI_THEMES) {
    const o = document.createElement('button');
    o.type = 'button';
    o.className = 'fr-opt' + (S.theme === t.id ? ' on' : '');
    o.setAttribute('aria-pressed', S.theme === t.id ? 'true' : 'false');
    const sw = document.createElement('div');
    sw.className = 'fr-sw'; sw.dataset.t = t.id; sw.textContent = 'Aa';
    const nm = document.createElement('b'); nm.textContent = t.name;
    o.append(sw, nm);
    o.onclick = () => {
      S.theme = t.id; saveSettings(); applyTheme();
      grid.querySelectorAll('.fr-opt').forEach((x) => {
        x.classList.toggle('on', x === o);
        x.setAttribute('aria-pressed', x === o ? 'true' : 'false');
      });
    };
    grid.appendChild(o);
  }
  b.appendChild(grid);
}

function frStepFolders(b) {
  frHead(b, 'Where are your books?',
    'Point Shepherd Reader at the folders that hold them. Sub-folders are included, and nothing is ever moved or modified.');

  const drop = document.createElement('div');
  drop.className = 'fr-drop';
  const hint = document.createElement('div');
  hint.style.color = 'var(--fg-dim)';
  hint.style.fontSize = '12.5px';
  hint.textContent = 'PDF, EPUB, CBZ and CBR';
  const pick = document.createElement('button');
  pick.className = 'primary'; pick.type = 'button'; pick.textContent = 'Choose folder';
  pick.onclick = () => host.pickFolder();
  drop.append(hint, pick);
  b.appendChild(drop);

  const list = document.createElement('div');
  list.className = 'fr-folders';
  list.id = 'fr-folders';
  b.appendChild(list);
  frRenderFolders();

  const note = document.createElement('p');
  note.className = 'fr-note';
  note.textContent = 'You can add more folders later from the sidebar.';
  b.appendChild(note);
}

function frRenderFolders() {
  const list = $('fr-folders');
  if (!list) return;
  list.textContent = '';
  for (const r of (lib.roots || [])) {
    const row = document.createElement('div');
    row.className = 'fr-folder';
    const p = document.createElement('span');
    p.className = 'p'; p.textContent = r.path; p.title = r.path;
    const n = document.createElement('span');
    n.className = 'n';
    const c = countInRoot(r.path);
    n.textContent = c === 1 ? '1 book' : c.toLocaleString() + ' books';
    row.append(p, n);
    list.appendChild(row);
  }
}

function countInRoot(path) {
  const pre = String(path || '').toLowerCase();
  let n = 0;
  for (const bk of lib.books) {
    if (bk.hidden || bk.missing) continue;
    if (String(bk.path || '').toLowerCase().startsWith(pre)) n++;
  }
  return n;
}

function frStepReading(b) {
  frHead(b, 'Pick a reading surface',
    'The paper your pages sit on. Sepia is an easy default for long sessions; Night suits a dark room.');
  const grid = document.createElement('div');
  grid.className = 'fr-grid';
  for (const t of PAGE_THEMES) {
    if (t.id === 'custom') continue;    // needs two colour pickers; belongs in Settings, not here
    const o = document.createElement('button');
    o.type = 'button';
    o.className = 'fr-opt' + (S.pageTheme === t.id ? ' on' : '');
    o.setAttribute('aria-pressed', S.pageTheme === t.id ? 'true' : 'false');
    const sw = document.createElement('div');
    sw.className = 'fr-sw';
    // Straight from PAGE_THEMES, so these previews cannot drift from the real surfaces.
    sw.style.background = t.bg; sw.style.color = t.fg;
    sw.textContent = 'Aa';
    const nm = document.createElement('b'); nm.textContent = t.name;
    o.append(sw, nm);
    o.onclick = () => {
      S.pageTheme = t.id; saveSettings(); applyPageTheme();
      grid.querySelectorAll('.fr-opt').forEach((x) => {
        x.classList.toggle('on', x === o);
        x.setAttribute('aria-pressed', x === o ? 'true' : 'false');
      });
    };
    grid.appendChild(o);
  }
  b.appendChild(grid);
  const note = document.createElement('p');
  note.className = 'fr-note';
  note.textContent = 'Books open in sideways continuous scroll, fitted to the window height. Press P or F to change either.';
  b.appendChild(note);
}

function frStepDone(b) {
  const books = (lib.books || []).filter((x) => !x.hidden && !x.missing).length;
  const roots = (lib.roots || []).length;
  frHead(b, books ? 'Your library is ready' : 'You are all set',
    books
      ? 'Covers fill in as you browse. Everything below is yours to read.'
      : 'No folders added yet — use Add folder in the sidebar whenever you are ready.');
  if (books) {
    const tally = document.createElement('div');
    tally.className = 'fr-tally';
    for (const [v, l] of [[books.toLocaleString(), books === 1 ? 'book' : 'books'],
                          [String(roots), roots === 1 ? 'folder' : 'folders']]) {
      const d = document.createElement('div');
      const n = document.createElement('b'); n.textContent = v;
      const s = document.createElement('span'); s.textContent = l;
      d.append(n, s); tally.appendChild(d);
    }
    b.appendChild(tally);
  }
}
