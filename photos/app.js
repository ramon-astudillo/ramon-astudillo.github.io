// Photo app: browse, search and label the archive. Labels only: nothing
// here moves, edits or deletes a photo (see dropbox.js). Spec: pomot task
// "Add web app" (ImageRepo), decisions of 2026-11-27.

const Backend = new URLSearchParams(location.search).has("mock") ? MockBackend : DropboxBackend;

// The same number in index.html, config.js and here: a mix (files of two
// versions from the caches) breaks the page, so it is replaced, once.
const SHELL_URLS = ["./", "./index.html", "./config.js", "./dropbox.js", "./app.js", "./sw.js", "./manifest.json"];
const APP_JS_VERSION = "127";

// Only this app's service worker and caches (Shared TODO lives on the same site).
const OWN_SCOPE = new URL("./", location.href).href;
async function dropOwnCaches() {
  if ("serviceWorker" in navigator) {
    for (const reg of await navigator.serviceWorker.getRegistrations()) {
      if (reg.scope === OWN_SCOPE) await reg.unregister();
    }
  }
  if ("caches" in window) {
    for (const k of await caches.keys()) if (k.startsWith("photos-")) await caches.delete(k);
  }
}
// Fresh copies past the browser's and GitHub's caches, then a reload by a new
// address (so the page itself is not the cached one either).
async function reloadFresh() {
  const bust = "_=" + Date.now();
  await Promise.all(SHELL_URLS.map((u) => fetch(u, { cache: "reload" }).catch(() => {})));
  const mock = new URLSearchParams(location.search).has("mock");
  location.replace("./?" + (mock ? "mock&" : "") + bust);
}
const MIXED = document.documentElement.dataset.v !== CONFIG.APP_VERSION || APP_JS_VERSION !== CONFIG.APP_VERSION;
if (new URLSearchParams(location.search).has("_")) {
  history.replaceState(null, "", location.pathname + (new URLSearchParams(location.search).has("mock") ? "?mock" : ""));
}

const $ = (sel, root) => (root || document).querySelector(sel);
const $$ = (sel, root) => Array.from((root || document).querySelectorAll(sel));
const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g,
  (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);

function lsGet(key) {
  try { return localStorage.getItem(key); } catch (e) { return null; }
}
function lsSet(key, value) {
  try { localStorage.setItem(key, value); } catch (e) { /* private mode: keep going */ }
}

// -- small IndexedDB key/value store (index + thumbnails) ----------------------

const Store = (() => {
  let dbp = null;
  function db() {
    if (!dbp) {
      dbp = new Promise((resolve, reject) => {
        const req = indexedDB.open("photos", 1);
        req.onupgradeneeded = () => {
          req.result.createObjectStore("kv");
          req.result.createObjectStore("thumbs");
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
    }
    return dbp;
  }
  async function op(store, mode, fn) {
    const d = await db();
    return new Promise((resolve, reject) => {
      const tx = d.transaction(store, mode);
      const req = fn(tx.objectStore(store));
      tx.oncomplete = () => resolve(req && req.result);
      tx.onerror = () => reject(tx.error);
    });
  }
  return {
    get: (store, key) => op(store, "readonly", (s) => s.get(key)).catch(() => undefined),
    put: (store, key, value) => op(store, "readwrite", (s) => s.put(value, key)).catch(() => undefined),
  };
})();

// -- the index -----------------------------------------------------------------

const Index = {
  rows: [],
  byHash: new Map(),
  built: "",

  async load(onStatus) {
    let rev = null;
    try {
      rev = await Backend.indexRev();
    } catch (e) {
      onStatus("Offline: using the saved photo list");
    }
    const cached = await Store.get("kv", "index");
    let bytes;
    if (cached && (rev === null || cached.rev === rev)) {
      bytes = cached.bytes;
    } else {
      onStatus("Downloading the photo list…");
      bytes = await Backend.indexBytes();
      await Store.put("kv", "index", { rev, bytes });
    }
    const text = await new Response(new Blob([bytes]).stream()
      .pipeThrough(new DecompressionStream("gzip"))).text();
    const data = JSON.parse(text);
    const col = {};
    data.cols.forEach((c, i) => (col[c] = i));
    this.built = data.built;
    this.evidence = "ex" in col;
    this.rows = data.rows.map((r) => {
      const p = r[col.p];
      const d = r[col.d];
      return {
        p, h: r[col.h], s: r[col.s], d, ds: r[col.ds], k: r[col.k],
        pat: r[col.pat], dev: r[col.dev], al: r[col.al],
        // The evidence behind d (imgrepo/app_index.py); "" in older lists.
        ex: r[col.ex] || "", exs: r[col.exs] || "", exr: r[col.exr] || "", cam: r[col.cam] || "",
        nd: r[col.nd] || "", cm: r[col.cm] || "", op: r[col.op] || "", osrc: r[col.osrc] || "",
        name: p.slice(p.lastIndexOf("/") + 1),
        folder: p.slice(0, p.lastIndexOf("/")),
      };
    });
    this.byHash = new Map(this.rows.map((r) => [r.h, r]));
    // The dHash as two 32-bit halves, for Sim; absent in lists built before v56.
    this.hasFp = "fp" in col;
    this.fpHi = new Uint32Array(this.rows.length);
    this.fpLo = new Uint32Array(this.rows.length);
    data.rows.forEach((r, i) => {
      const fp = this.hasFp ? r[col.fp] : "";
      if (fp && fp.length === 16) {
        this.fpHi[i] = parseInt(fp.slice(0, 8), 16);
        this.fpLo[i] = parseInt(fp.slice(8), 16);
        this.rows[i].fi = i;
      } else {
        this.rows[i].fi = -1;
      }
    });
  },
};

// -- photos added from a phone (D35) -------------------------------------------
//
// Uploaded with the labels token into its own app folder; the nightly job
// (imgrepo/uploads.py) files them into the library: the month of their hand
// date, else their camera or file-name date, else unknown_date. Until then they
// are rows of the photo list like any other (up: true), so they can be labelled
// at once; labels are keyed by content hash and follow the file when it moves.
const VIDEO_EXT = /\.(mp4|mov|m4v|3gp|avi|mkv)$/i;
const Uploads = {
  rows: [],

  async load() {
    const entries = await Backend.listWaiting();
    const old = new Set(this.rows);
    Index.rows = Index.rows.filter((r) => !old.has(r));
    this.rows = entries.filter((e) => !Index.byHash.has(e.content_hash) || old.has(Index.byHash.get(e.content_hash)))
      .map((e) => this.row(e));
    old.forEach((r) => { if (Index.byHash.get(r.h) === r) Index.byHash.delete(r.h); });
    this.rows.forEach((r) => { Index.rows.push(r); Index.byHash.set(r.h, r); });
  },

  row(e) {
    const p = e.path_display;
    return { p, h: e.content_hash, s: e.size, d: "", ds: "", k: VIDEO_EXT.test(e.name) ? "video" : "photo",
      pat: "", dev: "", al: "", ex: "", exs: "", exr: "", cam: "", nd: "", cm: (e.client_modified || "").slice(0, 10),
      op: "", osrc: "", name: e.name, folder: p.slice(0, p.lastIndexOf("/")), fi: -1, up: true };
  },

  // Files picked on the phone, one at a time; each becomes a waiting row at once.
  async add(files, onStatus) {
    const done = [];
    for (let i = 0; i < files.length; i++) {
      const f = files[i];
      const what = (files.length > 1 ? (i + 1) + "/" + files.length + " " : "") + f.name;
      onStatus("Uploading " + what + "…");
      const md = await Backend.upload(f, (x) => onStatus("Uploading " + what + " (" + Math.round(x * 100) + "%)…"));
      const known = Index.byHash.get(md.content_hash);
      if (known && !known.up) {
        onStatus(f.name + " is already in the library (" + known.p + "); tonight it is parked as a copy.");
        done.push(known);
        continue;
      }
      if (known) { done.push(known); continue; }
      const r = this.row({ ...md, name: md.name || md.path_display.split("/").pop() });
      this.rows.push(r);
      Index.rows.push(r);
      Index.byHash.set(r.h, r);
      done.push(r);
    }
    return done;
  },
};

// -- similarity: the 64-bit dHash of each photo's thumbnail (D10) ----------------
//
// Bits that differ between two hashes. Measured on the library (2026-12-02):
// up to 4 is the same picture (copies, edits); 5-14 the same moment (bursts,
// retakes). A wider band (15-20, "same kind of scene") was tried and dropped:
// a search returns every photo in it, and at 50k photos ~1% of all photos
// fall there by chance (~500 per search). D18.
const SIM_BANDS = { copy: [0, 4, "copies"], moment: [5, 14, "same moment"] };
// Variety: random results where no two shown photos are this close (or closer).
const VARIETY = { copy: 4, moment: 14 };

function popcount32(x) {
  x -= (x >>> 1) & 0x55555555;
  x = (x & 0x33333333) + ((x >>> 2) & 0x33333333);
  return (((x + (x >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
}
const Sim = {
  // Rows carry fi: their place in hi/lo, or -1 with no hash.
  dist(a, b) {
    if (a.fi < 0 || b.fi < 0) return 99;
    return popcount32(Index.fpHi[a.fi] ^ Index.fpHi[b.fi]) + popcount32(Index.fpLo[a.fi] ^ Index.fpLo[b.fi]);
  },
  // Photos in a band from this one, and the photo itself (so the whole set can go in the bag).
  band(row, key) {
    const [lo, hi] = SIM_BANDS[key] || SIM_BANDS.moment; // an old saved search may name a band that is gone
    const out = new Set();
    if (!row) return out;
    out.add(row.h);
    if (row.fi < 0) return out;
    for (const r of Index.rows) {
      if (r === row || r.fi < 0) continue;
      const d = this.dist(row, r);
      if (d >= lo && d <= hi) out.add(r.h);
    }
    return out;
  },
  counts(row) {
    const n = { copy: 0, moment: 0 };
    if (!row || row.fi < 0) return n;
    for (const r of Index.rows) {
      if (r === row || r.fi < 0) continue;
      const d = this.dist(row, r);
      for (const k in SIM_BANDS) if (d >= SIM_BANDS[k][0] && d <= SIM_BANDS[k][1]) n[k]++;
    }
    return n;
  },
  // Up to n of rows, in random order, none within t bits of one already taken.
  varied(rows, n, t) {
    const out = [];
    for (const r of sample(rows, rows.length)) {
      if (out.length >= n) break;
      if (r.fi < 0 || out.every((o) => this.dist(o, r) > t)) out.push(r);
    }
    return out;
  },
};

// -- events: a label given by hand (like an album), to one photo or the whole bag ---
//
// D22 first tried cutting the photo days into events automatically (time gaps +
// CLIP); the user found it did not work (2026-12-04) and it was removed in v72.
// An event is now only what a person says: op "event" {event, on}. "One per
// event" sampling uses these labels; photos in no event each count alone.
const Events = {
  varied(rows, n) {
    const out = [], used = new Set();
    for (const r of sample(rows, rows.length)) {
      if (out.length >= n) break;
      const s = Labels.get(r.h);
      const id = s && s.event;
      if (id && used.has(id)) continue;
      if (id) used.add(id);
      out.push(r);
    }
    return out;
  },
};

// An event's span: its photos' dates (a day with no time spans the whole day; one known
// only to the month or year is not counted). Events may overlap in time, and photos of
// other events or of none may sit inside a span (D31; until v89 events could not overlap).
// A photo marked 🕓? (date looks wrong) is in its event but does not count: its date
// says nothing about when the event was (D27). keep(r): count it even if marked 🕓?.
Events.span = function (rows, dOf, keep) {
  let lo = "", hi = "";
  for (const r of rows) {
    if ((Labels.get(r.h) || EMPTY_LABELS).baddate && !(keep && keep(r))) continue;
    if (dateBound(Labels.get(r.h))) continue; // "after 2006" says nothing about the day
    const d = (dOf || dateOf)(r);
    if (!d || d.length < 10) continue;
    const a = d.length === 10 ? d + " 00:00" : d.slice(0, 16), b = d.length === 10 ? d + " 23:59" : d.slice(0, 16);
    if (!lo || a < lo) lo = a;
    if (!hi || b > hi) hi = b;
  }
  return lo ? [lo, hi] : null;
};
Events.members = function () {
  const m = new Map();
  for (const r of Index.rows) {
    const s = Labels.get(r.h);
    if (!s || !s.event || s.del) continue;
    if (!m.has(s.event)) m.set(s.event, []);
    m.get(s.event).push(r);
  }
  return m;
};
// Random results with variety: none alike (dHash bits), or one per event.
function varied(rows, n, variety) {
  if (variety === "event") return Events.varied(rows, n);
  return VARIETY[variety] ? Sim.varied(rows, n, VARIETY[variety]) : sample(rows, n);
}

// -- semantic search: CLIP vectors made on Pluto (imgrepo/clip.py, D19) ----------
//
// Every photo has a 512-number vector (int8 rows of app_clip.bin, in the order of
// meta.hashes); a text or another photo is turned into a vector of the same kind
// and photos are ranked by the dot product, best first. Ready-made concepts come
// with the file; typed text is encoded on the phone by the text half of the same
// model (transformers.js), downloaded once and kept by the browser.
// Photos marked to delete and duplicate copies have no vector (Pluto leaves them out).
// How close by meaning, set on the results: the top p% of all photos with a vector
// against the query (a percentile of the whole library, so other filters do not move it).
const CLOSENESS = [["0.05", "Closest 0.05%"], ["0.1", "Closest 0.1%"], ["0.25", "Closest 0.25%"], ["0.5", "Closest 0.5%"],
  ["1", "Closest 1%"], ["2", "Closest 2%"], ["5", "Closest 5%"], ["10", "Closest 10%"], ["25", "Closest 25%"]];
// Around a day (Search from this photo): From/To become the day ± days, a plain date range.
const AROUND = [[0, "same day"], [1, "1 day"], [3, "3 days"], [7, "1 week"], [14, "2 weeks"], [30, "1 month"], [90, "3 months"], [365, "1 year"]];
const CLIP_NEAR = 200; // "same subject": this many nearest photos
const Clip = {
  ready: false,
  rows: null, // hash -> row number
  vec: null, // Int8Array, rows x dim
  dim: 512,
  concepts: [], // [{text, v: Float32Array (unit)}]
  texts: new Map(), // typed text -> Float32Array (unit), or a Promise while encoding
  model: null, // Promise of {tok, net}

  loading: false,
  async load() {
    this.loading = true;
    try { await this.read(); } finally { this.loading = false; }
  },
  async read() {
    let rev = null;
    try {
      rev = await Backend.clipRev();
    } catch (e) { /* offline: the saved copy */ }
    const cached = await Store.get("kv", "clip");
    let meta, bin;
    if (cached && (rev === null || cached.rev === rev)) {
      ({ meta, bin } = cached);
    } else if (rev === null) {
      return;
    } else {
      [meta, bin] = await Promise.all([Backend.clipBytes("meta"), Backend.clipBytes("bin")]);
      await Store.put("kv", "clip", { rev, meta, bin });
    }
    const m = JSON.parse(await new Response(new Blob([meta]).stream().pipeThrough(new DecompressionStream("gzip"))).text());
    this.dim = m.dim || 512;
    this.vec = new Int8Array(bin);
    if (this.vec.length !== m.hashes.length * this.dim) throw new Error("CLIP files do not match (" + this.vec.length + " numbers for " + m.hashes.length + " photos)");
    this.rows = new Map(m.hashes.map((h, i) => [h, i]));
    this.concepts = (m.concepts || []).map((c) => ({ text: c.text, v: this.unit(Float32Array.from(c.q)) }));
    this.model_name = m.model || "";
    this.ready = true;
  },

  unit(v) {
    let n = 0;
    for (let i = 0; i < v.length; i++) n += v[i] * v[i];
    n = Math.sqrt(n) || 1;
    for (let i = 0; i < v.length; i++) v[i] /= n;
    return v;
  },
  has(h) { return this.ready && this.rows.has(h); },
  // A photo's vector (unit); a photo left out (a copy) borrows the vector of a
  // photo within copy distance (dHash) that has one.
  photoVec(h) {
    if (!this.ready) return null;
    let i = this.rows.get(h);
    if (i === undefined) {
      const row = Index.byHash.get(h);
      if (!row || row.fi < 0) return null;
      for (const r of Index.rows) {
        if (r.fi >= 0 && this.rows.has(r.h) && Sim.dist(row, r) <= SIM_BANDS.copy[1]) { i = this.rows.get(r.h); break; }
      }
      if (i === undefined) return null;
    }
    return this.unit(Float32Array.from(this.vec.subarray(i * this.dim, (i + 1) * this.dim)));
  },
  // Score of every photo with a vector against q (unit): Float32Array by row.
  scores(q) {
    const n = this.rows.size, d = this.dim, v = this.vec, out = new Float32Array(n);
    for (let i = 0, o = 0; i < n; i++, o += d) {
      let s = 0;
      for (let k = 0; k < d; k++) s += v[o + k] * q[k];
      out[i] = s;
    }
    return out;
  },
  // The photos nearest to this one (itself first): a set of hashes.
  near(h, n) {
    const q = this.photoVec(h);
    const out = new Set([h]);
    if (!q) return out;
    const sc = this.scores(q);
    const order = Array.from(this.rows.keys()).map((x, i) => [x, sc[i]]).sort((a, b) => b[1] - a[1]);
    for (const [x] of order.slice(0, n)) out.add(x);
    return out;
  },
  concept(text) {
    const c = this.concepts.find((x) => x.text === text);
    return c ? c.v : null;
  },

  // The text model, loaded on first use. The first time it downloads (about
  // 130 MB) and says so; the browser keeps the files (transformers.js cache).
  loadModel(note) {
    if (!this.model) {
      this.model = (async () => {
        const which = CONFIG.CLIP_TEXT_MODEL + "/" + CONFIG.CLIP_TEXT_FILE;
        const first = lsGet("photos_clip_model") !== which;
        note(first ? "Downloading the search model (about 130 MB, only this once)…" : "Loading the search model…");
        if (first && navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});
        const T = await import(CONFIG.TRANSFORMERS_JS);
        T.env.allowLocalModels = false;
        const got = new Map();
        const progress = (p) => {
          if (p.status !== "progress" || !p.total) return;
          got.set(p.file, [p.loaded, p.total]);
          let a = 0, b = 0;
          for (const [x, y] of got.values()) { a += x; b += y; }
          if (b > 2e6) note((first ? "Downloading the search model (only this once): " : "Loading the search model: ") +
            Math.round(a / 1e6) + " of " + Math.round(b / 1e6) + " MB");
        };
        const tok = await T.AutoTokenizer.from_pretrained(CONFIG.CLIP_TEXT_MODEL, { progress_callback: progress });
        const net = await T.CLIPTextModelWithProjection.from_pretrained(CONFIG.CLIP_TEXT_MODEL,
          { quantized: false, model_file_name: CONFIG.CLIP_TEXT_FILE, progress_callback: progress });
        lsSet("photos_clip_model", which);
        return { tok, net };
      })();
      this.model.catch(() => (this.model = null)); // try again next time
    }
    return this.model;
  },
  // Typed text -> vector, as Pluto makes the concepts: the mean of "a photo of X" and "X".
  async encode(text, note) {
    const { tok, net } = await this.loadModel(note);
    note("Searching…");
    const inp = tok(["a photo of " + text, text], { padding: true, truncation: true });
    const { text_embeds: e } = await net(inp);
    const d = e.dims[1], a = e.data, v = new Float32Array(d);
    for (let r = 0; r < 2; r++) {
      const row = this.unit(Float32Array.from(a.subarray(r * d, (r + 1) * d)));
      for (let k = 0; k < d; k++) v[k] += row[k];
    }
    return this.unit(v);
  },
  // The search's query vector: concepts, typed text and "same subject" photos
  // summed. null: no semantic part. {wait: Promise}: text still being encoded.
  query(f, note) {
    const parts = [];
    if (f.con) { const v = this.concept(f.con); if (v) parts.push(v); }
    if (f.q) {
      const t = f.q.trim().toLowerCase();
      const v = this.texts.get(t);
      if (v instanceof Float32Array) parts.push(v);
      else if (v) return { wait: v };
      else {
        const p = this.encode(t, note).then((x) => { this.texts.set(t, x); return x; }, (e) => { this.texts.delete(t); throw e; });
        this.texts.set(t, p);
        return { wait: p };
      }
    }
    for (const s of [].concat(f.sim || [])) {
      const [h, band] = s.split(":");
      if (band === "subject") { const v = this.photoVec(h); if (v) parts.push(v); }
    }
    if (!parts.length) return null;
    const q = new Float32Array(this.dim);
    for (const p of parts) for (let k = 0; k < this.dim; k++) q[k] += p[k];
    return this.unit(q);
  },
};

// -- labels: append-only event logs, one per phone ------------------------------

// The album filter's value for "in no album".
const NO_ALBUM = "(no album)";

// The labels of a photo nobody has labelled.
const EMPTY_LABELS = Object.freeze({ rot: 0, fav: false, del: false, baddate: false, dateTo: "", approx: false, rel: "", tags: new Set(), albums: new Set(), event: "", people: new Set(), spots: new Map(), faces: new Map(), unknown: new Set(), date: "", place: null, move: "", dup: "", seq: null });

// The bag: photos picked for one batch change, kept on this phone only.
// Bag buttons for a flag: [text to set, text to clear, word for the toast].
const BAG_FLAGS = {
  fav: ["♥ Like all", "♡ Unlike all", "liked"],
  baddate: ["🕓? Date wrong on all", "🕓 Clear date wrong on all", "flagged date wrong on"],
};

const Bag = {
  hashes: [],
  load() {
    try {
      this.hashes = JSON.parse(lsGet("photos_bag") || "[]");
    } catch (e) {
      this.hashes = [];
    }
    this.set = new Set(this.hashes);
  },
  save() {
    this.hashes = Array.from(this.set);
    lsSet("photos_bag", JSON.stringify(this.hashes));
    UI.bagBadge();
  },
  has(h) {
    return this.set.has(h);
  },
  add(rows) {
    const n = this.set.size;
    rows.forEach((r) => this.set.add(r.h));
    this.save();
    return this.set.size - n;
  },
  remove(rows) {
    rows.forEach((r) => this.set.delete(r.h));
    this.save();
  },
  clear() {
    this.set.clear();
    this.save();
  },
  // Photos still in the photo list, oldest first.
  rows() {
    const rows = this.hashes.map((h) => Index.byHash.get(h))
      .filter((r) => r && !(Labels.get(r.h) || {}).del);
    sortRows(rows, "old");
    return rows;
  },
  // What the bag shows (photos marked to delete are kept but not counted).
  count() {
    return this.rows().length;
  },
  hidden() {
    return this.set.size - this.count();
  },
};

const Labels = {
  device: null,
  user: null,
  own: [],          // this phone's events (also in localStorage)
  others: {},       // file name -> events
  reviews: new Map(), // claim id -> its latest review event (the Copies screen)
  ptags: new Map(), // person name (as written) -> its regular tags (op ptag, D39)
  state: new Map(), // content hash -> { fav, del, tags:Set, date, place, move, last }
  dirty: false,
  saving: null,
  lastSync: null,
  syncError: null,

  init() {
    this.device = lsGet("photos_device");
    if (!this.device) {
      this.device = Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
      lsSet("photos_device", this.device);
    }
    this.user = lsGet("photos_user");
    this.own = JSON.parse(lsGet("photos_events") || "[]");
    this.dirty = lsGet("photos_dirty") === "1";
    this.replay();
  },

  file() {
    return this.device + ".jsonl";
  },

  parse(text) {
    return text.split("\n").filter((l) => l.trim()).map((l) => JSON.parse(l));
  },

  // The other phones' logs as last read, kept on this phone with each file's
  // Dropbox revision: a start-up shows them at once, and a sync downloads only
  // the logs that changed since (they are several MB in all).
  revs: {},
  async loadCache() {
    const c = await Store.get("kv", "labelfiles");
    if (!c) return false;
    this.revs = c.revs || {};
    this.others = c.others || {};
    this.replay();
    return true;
  },

  // Reads the phones' logs that changed (all at once). Our own file is merged by
  // event id, so a phone whose storage was cleared gets its history back.
  async pull() {
    const files = await Backend.listEventFiles();
    const changed = files.filter((f) => !f.rev || this.revs[f.name] !== f.rev);
    const texts = await Promise.all(changed.map((f) => Backend.readEvents(f.name)));
    let othersChanged = false;
    changed.forEach((f, i) => {
      const events = this.parse(texts[i]);
      if (f.name === this.file()) {
        const have = new Set(this.own.map((e) => e.id));
        const missing = events.filter((e) => !have.has(e.id));
        if (missing.length) {
          this.own = this.own.concat(missing).sort(byTime);
          this.persistLocal();
        }
      } else {
        this.others[f.name] = events;
        othersChanged = true;
      }
      if (f.rev) this.revs[f.name] = f.rev;
    });
    // A log gone from Dropbox goes here too.
    const names = new Set(files.map((f) => f.name));
    for (const k of Object.keys(this.others)) if (!names.has(k)) { delete this.others[k]; delete this.revs[k]; othersChanged = true; }
    if (changed.length || othersChanged) await Store.put("kv", "labelfiles", { revs: this.revs, others: this.others });
    this.lastSync = new Date();
    if (changed.length || othersChanged) this.replay();
  },

  // Saving has failed for over a minute (a passing drop does not count).
  stuck() {
    return !!(this.syncError && this.failSince && Date.now() - this.failSince > 60000);
  },

  async push() {
    if (!this.dirty) return;
    if (this.saving) return this.saving;
    this.saving = (async () => {
      try {
        await Backend.writeEvents(this.file(), this.own.map((e) => JSON.stringify(e)).join("\n") + "\n");
        this.dirty = false;
        lsSet("photos_dirty", "0");
        this.syncError = null;
        this.lastSync = new Date();
        this.failures = 0;
        this.failSince = 0;
      } catch (e) {
        // Usually the phone between networks: kept here, tried again soon
        // (15 s, 30 s, 1 min… up to 5 min); the ⚠ only once it has failed for a minute.
        this.failures = (this.failures || 0) + 1;
        if (!this.failSince) {
          this.failSince = Date.now();
          setTimeout(() => UI.syncBadge(), 61000);
        }
        this.syncError = friendlyError(e);
        clearTimeout(this.retry);
        this.retry = setTimeout(() => syncNow(false), Math.min(300000, 15000 * 2 ** (this.failures - 1)));
      } finally {
        this.saving = null;
        UI.syncBadge();
      }
    })();
    return this.saving;
  },

  persistLocal() {
    lsSet("photos_events", JSON.stringify(this.own));
  },

  event(row, op, fields) {
    return Object.assign({
      id: this.device + "-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 8),
      t: new Date().toISOString(),
      by: this.user || "?",
      h: row.h,
      p: row.p,
      op,
    }, fields);
  },

  add(row, op, fields) {
    this.addMany([row], op, fields);
  },

  // One label change on many photos: one event each, stored and sent once.
  addMany(rows, op, fields) {
    this.addEach(rows.map((row) => [row, op, fields]));
  },
  // Many label changes, each its own [row, op, fields] (an Undo putting back
  // what each photo had): stored and sent once.
  addEach(list) {
    if (!list.length) return;
    list.forEach(([row, op, fields]) => {
      const e = this.event(row, op, fields);
      this.own.push(e);
      this.applyOne(e);
    });
    this.persistLocal();
    this.dirty = true;
    lsSet("photos_dirty", "1");
    UI.syncBadge();
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.push(), 1500);
  },

  replay() {
    this.state = new Map();
    this.reviews = new Map();
    this.ptags = new Map();
    let all = this.own;
    for (const k in this.others) all = all.concat(this.others[k]);
    all.sort(byTime).forEach((e) => this.applyOne(e));
  },

  get(h) {
    return this.state.get(h) || null;
  },

  // Last write wins, per photo and per kind of label (per tag for tags).
  applyOne(e) {
    this.applied = (this.applied || 0) + 1; // a change counter, for caches built from labels
    // A review answers a machine claim; it belongs to the claim, not to a photo.
    if (e.op === "review") {
      this.reviews.set(e.ref, e);
      return;
    }
    // A regular tag on a person, not on a photo (D39): every photo of them has it in Search.
    if (e.op === "ptag") {
      if (!this.ptags.has(e.name)) this.ptags.set(e.name, new Set());
      const ts = this.ptags.get(e.name);
      if (e.on) ts.add(e.tag); else ts.delete(e.tag);
      return;
    }
    let s = this.state.get(e.h);
    if (!s) {
      s = { rot: 0, fav: false, del: false, baddate: false, dateTo: "", approx: false, rel: "", tags: new Set(), albums: new Set(), event: "", people: new Set(), spots: new Map(), faces: new Map(), unknown: new Set(), date: "", place: null, move: "", dup: "", seq: null, last: null };
      this.state.set(e.h, s);
    }
    if (e.op === "fav") s.fav = !!e.on;
    else if (e.op === "del") s.del = !!e.on;
    // "The date looks wrong": a flag to come back to; a date set by hand clears it.
    else if (e.op === "baddate") s.baddate = !!e.on;
    else if (e.op === "tag") e.on ? s.tags.add(e.tag) : s.tags.delete(e.tag);
    // An album is a tag of its own kind: same rules, kept apart from tags.
    else if (e.op === "album") e.on ? s.albums.add(e.album) : s.albums.delete(e.album);
    // A photo is in one event at most (adding it to one takes it out of the other).
    else if (e.op === "event") { if (e.on) s.event = e.event; else if (s.event === e.event) s.event = ""; }
    // A person in the photo, tagged by hand: the whole photo, no face box. Kept
    // apart from the names given to face groups (People), which say which face.
    // x, y (0-1, from the top left): where the person is, when tapped on the photo.
    else if (e.op === "person") {
      if (e.on) s.people.add(e.name); else s.people.delete(e.name);
      if (e.on && e.x != null) s.spots.set(e.name, { x: e.x, y: e.y }); else s.spots.delete(e.name);
    }
    // A name for one face found in the photo (n = its number in the face file),
    // over whatever its group was answered: the face job's seed for the next run.
    // unknown: a real face of someone not known (D37): no name, out of its group.
    else if (e.op === "face") {
      s.faces.delete(e.n);
      s.unknown.delete(e.n);
      if (e.on && e.unknown) s.unknown.add(e.n);
      else if (e.on && e.name) s.faces.set(e.n, e.name);
    }
    // A date given by a person: as much as they know. d is YYYY, YYYY-MM, YYYY-MM-DD (or with a
    // time); "to" ends a range ("between d and to"); approx: "about"; rel "after" / "before":
    // only a bound, later than all of d or earlier than all of it (D43). Each date event replaces the last.
    else if (e.op === "date") {
      s.date = e.d || "";
      s.rel = (e.d && (e.rel === "after" || e.rel === "before") && e.rel) || "";
      s.dateTo = (e.d && !s.rel && e.to) || "";
      s.approx = !!(e.d && e.approx);
    }
    // A place in parts, each optional (D43): country, city, addr (address or a named spot),
    // lat/lon. Older events have only the text "A > B > C".
    else if (e.op === "place") s.place = placeOf(e);
    else if (e.op === "move") s.move = e.to || "";
    // "This is a copy of the photo `of`" (set when a duplicate group is approved).
    else if (e.op === "dup") s.dup = e.on ? e.of : "";
    // How to turn the photo to show it upright: 0, 90, 180 or 270 degrees clockwise (D36).
    else if (e.op === "rot") s.rot = (((e.deg | 0) % 360) + 360) % 360;
    // Its place on a timeline (D38): line id and position (same position = same group); line "" = none.
    else if (e.op === "seq") s.seq = e.line ? { line: e.line, pos: +e.pos || 0 } : null;
    s.last = e;
  },

  // Most used first, so the suggestions for a typed start lead with the common ones.
  allTags() {
    const n = new Map();
    for (const s of this.state.values()) for (const t of s.tags) n.set(t, (n.get(t) || 0) + 1);
    for (const ts of this.ptags.values()) for (const t of ts) if (!n.has(t)) n.set(t, 0);
    return Array.from(n.keys()).sort((a, b) => n.get(b) - n.get(a) || a.localeCompare(b));
  },

  // A person's own tags, over every name merged into theirs.
  personTags(name) {
    const out = new Set(), k = People.canon(name);
    for (const [n, ts] of this.ptags) if (People.canon(n) === k) for (const t of ts) out.add(t);
    return out;
  },
  // Each tag -> the photos that have it: tagged themselves, or showing a person
  // with that tag. Kept until a label or the face file changes.
  tagPhotos() {
    const key = this.applied + ":" + People.list.length;
    if (this._tp && this._tpKey === key) return this._tp;
    const m = new Map();
    const get = (t) => { if (!m.has(t)) m.set(t, new Set()); return m.get(t); };
    for (const [h, s] of this.state) for (const t of s.tags) get(t).add(h);
    if (this.ptags.size) {
      for (const [name, p] of People.everyone()) {
        for (const t of this.personTags(name)) { const set = get(t); for (const h of p.photos) set.add(h); }
      }
    }
    this._tp = m;
    this._tpKey = key;
    return m;
  },

  allAlbums() {
    const n = new Set();
    for (const s of this.state.values()) for (const t of s.albums) n.add(t);
    return Array.from(n).sort();
  },

  // Events by photo count, most first: [[name, count]].
  allEvents() {
    const n = new Map();
    for (const s of this.state.values()) {
      if (s.del) continue;
      if (s.event) n.set(s.event, (n.get(s.event) || 0) + 1);
    }
    return Array.from(n).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  },

  allPlaces() {
    const n = new Set();
    for (const s of this.state.values()) {
      if (!s.place) continue;
      // "A > B > C" offers "A" and "A > B" too.
      const parts = [s.place.country, s.place.city, s.place.addr].filter(Boolean);
      for (let i = 1; i <= parts.length; i++) n.add(parts.slice(0, i).join(" > "));
    }
    return Array.from(n).sort();
  },
  // Every country, city or address given so far (for the place form's suggestions).
  placeParts(k) {
    const n = new Set();
    for (const s of this.state.values()) if (s.place && s.place[k]) n.add(s.place[k]);
    return Array.from(n).sort();
  },
};

function byTime(a, b) {
  return a.t < b.t ? -1 : a.t > b.t ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

// What the folder says: ["2014", "07"], ["2014", null], or null (undated).
function folderDate(p) {
  const m = p.match(/^\/Pictures\/((?:19|20)\d\d)(?:\/(0[1-9]|1[0-2]))?(?:\/|$)/i);
  return m ? [m[1], m[2] || null] : null;
}
// A date agrees with the folder: same year, and same month when the folder has one.
const agrees = (date, fd) => !!(date && fd && date.slice(0, 4) === fd[0] && (!fd[1] || date.slice(5, 7) === fd[1]));

// Why a photo shows the date it shows, in the order the index decided it
// (imgrepo/app_index.py pick_date): the folder's year is trusted; a camera
// date, else a file-name date, adds month/day/time only when it agrees.
function dateWhy(r, s) {
  const out = [];
  if (s && s.date) out.push("Set by hand to " + dateText(s) + ": it overrides everything below.");
  if (r.up) {
    out.push("Added by hand, waiting to be filed: tonight it goes into the library under " +
      (s && s.date && /^\d{4}-\d\d/.test(s.date) && !s.dateTo && !s.rel ? s.date.slice(0, 7).replace("-", "/") + " (its date set by hand)" :
        "its camera or file-name date, else in unknown_date") + ".");
    return out;
  }
  const fd = folderDate(r.p);
  if (!fd) {
    out.push(r.al ? "It is in the undated folder “" + r.al + "”, so it has no date." : "It is not in a dated folder.");
  } else {
    out.push("Filed under " + fd.filter(Boolean).join("/") + ". The folder is trusted most; a camera or file-name date only adds the day and time when it agrees with it.");
    if (!Index.evidence) {
      out.push("Used: " + ({ exif: "the camera date", video: "the video's own date", name: "the date in the file name", folder: "the folder only" }[r.ds] || r.ds) +
        ". The full evidence comes with the next nightly photo list.");
    } else if (r.ds === "exif" || r.ds === "video") {
      out.push((r.ds === "video" ? "The video's own date " : "The camera date ") + r.ex + " agrees, so it is used.");
    } else {
      if (!r.ex) out.push("There is no camera date" + (r.exs === "exif_nodate" ? " (the file has camera data but no date)" : "") + ".");
      else if (r.exs === "suspicious") out.push("The camera date " + r.ex + " is not trusted: " + r.exr + ".");
      else if (!agrees(r.ex, fd)) out.push("The camera date " + r.ex + " does not agree with the folder.");
      if (r.ds === "name") out.push("The date in the file name, " + r.nd + ", agrees, so it is used.");
      else {
        out.push(r.nd ? "The date in the file name, " + r.nd + ", does not agree with the folder." : "The file name has no date.");
        out.push("So only the folder's " + (fd[1] ? "month" : "year") + " is known.");
      }
    }
  }
  if (r.op) out.push("Before it was filed it was at " + r.op + (r.osrc ? " (its folder was chosen from: " + r.osrc + ")" : "") + ".");
  return out;
}

// A hand date as people read it: "about 2006-06", "2006 – 2007", "after 2006".
function dateText(s) {
  if (!s || !s.date) return "";
  return (s.approx ? "about " : "") + (s.rel ? s.rel + " " : "") + s.date + (s.dateTo ? " – " + s.dateTo : "");
}
// A hand date that is only a bound ("after 2006", "before 2006-05"): no day, month or year of its own (D43).
function dateBound(s) {
  return !!(s && s.date && s.rel);
}
// The date event that puts back what s has now (for Undo).
function dateFields(s) {
  return s && s.date ? Object.assign({ d: s.date }, s.dateTo ? { to: s.dateTo } : {}, s.rel ? { rel: s.rel } : {}, s.approx ? { approx: true } : {}) : { d: "" };
}
function dayShift(d, n) {
  const t = new Date(d + "T12:00:00Z");
  t.setUTCDate(t.getUTCDate() + n);
  return t.toISOString().slice(0, 10);
}

// A place as one line, "Country > City > Address", with what is known (else its coordinates).
function placeText(p) {
  if (!p) return "";
  return [p.country, p.city, p.addr].filter(Boolean).join(" > ") || (p.lat != null ? p.lat + ", " + p.lon : "");
}
// A place from a place event: its parts, or older events' text "A > B > C" (or "A, B"); null if empty.
// .place is the one-line text (what search, Stats and the map group by).
function placeOf(e) {
  let country = e.country || "", city = e.city || "", addr = e.addr || "";
  // (a place of coordinates only has them as its text: that is no name)
  if (!country && !city && !addr && e.place && !(e.lat != null && e.place === e.lat + ", " + e.lon)) {
    const parts = e.place.split(e.place.includes(">") ? ">" : ",").map((x) => x.trim()).filter(Boolean);
    if (parts.length === 1) addr = parts[0];
    else [country, city, addr] = [parts[0], parts[1], parts.slice(2).join(" > ")];
  }
  const p = { country, city, addr, lat: e.lat != null && e.lat !== "" ? +e.lat : null, lon: e.lon != null && e.lon !== "" ? +e.lon : null };
  if (p.lat == null) p.lon = null;
  if (!country && !city && !addr && p.lat == null) return null;
  p.place = placeText(p);
  return p;
}
// The place event's fields for a place (the one-line text too, for older readers); clears with null.
function placeFields(p) {
  if (!p) return { place: "" };
  const o = { place: placeText(p) };
  ["country", "city", "addr"].forEach((k) => { if (p[k]) o[k] = p[k]; });
  if (p.lat != null) { o.lat = p.lat; o.lon = p.lon; }
  return o;
}
const DATE_OK = /^(18|19|20)\d\d(-(0[1-9]|1[0-2])(-(0[1-9]|[12]\d|3[01]))?)?$/;

// The typed date form (Details, the bag): on / between / after / before, and about.
const DateInput = {
  html(cur) {
    const k = cur.rel || (cur.to ? "range" : "");
    return '<div class="row"><select name="rel">' +
      [["", "On / in"], ["range", "Between"], ["after", "After (later than)"], ["before", "Before (earlier than)"]]
        .map(([v, t]) => '<option value="' + v + '"' + (v === k ? " selected" : "") + ">" + t + "</option>").join("") + "</select>" +
      '<input name="v" placeholder="YYYY, YYYY-MM or YYYY-MM-DD" inputmode="numeric" value="' + esc(cur.d || "") + '"></div>' +
      '<label class="small di-to"' + (k === "range" ? "" : " hidden") + '>and <input name="to" placeholder="YYYY, YYYY-MM or YYYY-MM-DD" inputmode="numeric" value="' + esc(cur.to || "") + '"></label>' +
      '<label class="small"><input type="checkbox" name="approx" style="width:auto"' + (cur.approx ? " checked" : "") + "> About (not sure)</label>" +
      '<p class="muted small">Give only what you know (a year is fine). After / Before: later or earlier than all of it. Shown instead of the photo\'s own date; the photo is not changed.</p>';
  },
  wire(f) {
    f.rel.onchange = () => ($(".di-to", f).hidden = f.rel.value !== "range");
  },
  // The date event's fields, or what is wrong.
  read(f) {
    const v = f.v.value.trim(), k = f.rel.value, to = f.to.value.trim();
    if (!DATE_OK.test(v)) return "Use YYYY, YYYY-MM or YYYY-MM-DD";
    const o = { d: v };
    if (k === "range") {
      if (!DATE_OK.test(to)) return "Between needs a second date (YYYY, YYYY-MM or YYYY-MM-DD)";
      if (to < v.slice(0, to.length)) return "The second date comes before the first";
      o.to = to;
    } else if (k) o.rel = k;
    if (f.approx.checked) o.approx = true;
    return o;
  },
};

// The place form (Details, the bag): every part optional.
const PlaceInput = {
  html(p) {
    p = p || {};
    return '<input name="country" list="dl-countries" placeholder="Country" autocomplete="off" value="' + esc(p.country || "") + '">' +
      '<input name="city" list="dl-cities" placeholder="City or town" autocomplete="off" value="' + esc(p.city || "") + '">' +
      '<input name="addr" list="dl-addrs" placeholder="Address or place (a street, a beach, a house)" autocomplete="off" value="' + esc(p.addr || "") + '">' +
      '<input name="coords" placeholder="Coordinates: 38.71, -9.13" value="' + esc(p.lat != null ? p.lat + ", " + p.lon : "") + '">' +
      '<p class="muted small">Fill in only what you know: a country alone is fine. Coordinates put it on the map.</p>';
  },
  // A place, null when every box is empty, or what is wrong.
  read(f) {
    const o = { country: f.country.value.trim(), city: f.city.value.trim(), addr: f.addr.value.trim(), lat: null, lon: null };
    const c = f.coords.value.trim();
    if (c) {
      const m = c.match(/^\s*(-?\d+(?:\.\d+)?)\s*[, ]\s*(-?\d+(?:\.\d+)?)\s*$/);
      if (!m) return "Coordinates as: latitude, longitude";
      o.lat = parseFloat(m[1]);
      o.lon = parseFloat(m[2]);
      if (Math.abs(o.lat) > 90 || Math.abs(o.lon) > 180) return "Latitude is −90 to 90, longitude −180 to 180";
    }
    return o.country || o.city || o.addr || o.lat != null ? o : null;
  },
};

// The date a photo is shown under: a person's date beats the index's (for a range, its start).
function dateOf(row) {
  const s = Labels.get(row.h);
  return (s && s.date) || row.d;
}

// -- search --------------------------------------------------------------------

// The search fields beyond dates and place, added one at a time ("+ Add
// filter"). key = the filter's name in the search; multi: can be added more
// than once (all must hold); text: typed; flag: no value; neg: the row's ≠
// button flips it to "not" (photos that match it are left out).
const FIELDS = [
  { key: "tags", name: "Tag", neg: true, multi: true },
  // Named in the People task (several: all of them in the photo).
  { key: "people", name: "Person", neg: true, multi: true },
  { key: "label", name: "Label", neg: true },
  { key: "album", name: "Folder", neg: true },
  { key: "kind", name: "Type" },
  { key: "ev", name: "Date evidence", neg: true },
  { key: "undated", name: "Date unknown", flag: true },
  { key: "pat", name: "Name pattern", neg: true },
  { key: "dev", name: "Device", neg: true },
  { key: "regex", name: "File name", neg: true, text: "Regex, e.g. ^/Pictures/2014/0[78]" },
  // Similar to a photo: "<hash>:<band>", set from a photo (Search from this photo).
  { key: "sim", name: "Similar to", photo: true },
  // The same day in any year (from a photo: "this day every year").
  { key: "md", name: "Day of the year", text: "MM-DD, e.g. 09-13" },
  // An event given by hand (Details, or the bag).
  { key: "event", name: "Event", neg: true },
  // From the face boxes: how big the largest face is (see People.faceSize).
  { key: "fg", name: "Faces", neg: true },
  // Semantic (CLIP, offered once the vectors are on the phone): a ready-made
  // concept, or words typed and encoded on the phone. Results best match first.
  { key: "con", name: "Shows", clip: true },
  { key: "q", name: "Describe", text: "Words, e.g. street musicians", clip: true },
];
const FIELD = new Map(FIELDS.map((x) => [x.key, x]));

// Label filter values: test on a photo's labels (s, may be undefined).
const LABEL_TEST = {
  fav: (s) => !!(s && s.fav),
  del: (s) => !!(s && s.del),
  baddate: (s) => !!(s && s.baddate),
  date: (s) => !!(s && s.date),
  place: (s) => !!(s && s.place),
  tagged: (s) => !!(s && s.tags.size),
  none: (s) => !(s && (s.fav || s.del || s.baddate || s.tags.size || s.event || s.people.size || s.date || s.place || s.move)),
};

// Date evidence filter values: test on an index row.
const EV_TEST = {
  conflict: (r) => {
    const fd = folderDate(r.p);
    return !!(fd && ((r.ex && !agrees(r.ex, fd)) || (r.nd && !agrees(r.nd, fd))));
  },
  distrusted: (r) => r.exs === "suspicious",
  folderonly: (r) => r.ds === "folder",
};

const Search = {
  extra: [], // the added filters: {key, value}
  // The photos a filter row's list is counted over: those matching every
  // other part of the search (skip = that row's index in extra; -1 = none
  // skipped, for "+ Add filter"). The Label row also counts 🗑 photos.
  base(skip) {
    const f = this.filters(skip);
    if (skip >= 0 && this.extra[skip].key === "label") f.showdel = true;
    if (f.regex && !validRegex(f.regex)) return Index.rows;
    return this.match(f);
  },

  // [value, text] choices for a field, counted over rows (default: all
  // photos); values no photo in rows has are left out.
  choices(key, rows) {
    rows = rows || Index.rows;
    const tally = (get) => {
      const n = new Map();
      for (const r of rows) for (const v of get(r)) if (v) n.set(v, (n.get(v) || 0) + 1);
      return n;
    };
    const most = (n) => Array.from(n).sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0])));
    const counted = (pairs, pre) => pairs.map(([v, n]) => [v, (pre || "") + v + " (" + n.toLocaleString() + ")"]);
    // Fixed values [value, text, test(row)]: those with photos, with their counts.
    const fixed = (list) => list.map(([v, t, test]) => [v, t, rows.reduce((c, r) => c + (test(r) ? 1 : 0), 0)])
      .filter(([, , n]) => n).map(([v, t, n]) => [v, t + " (" + n.toLocaleString() + ")"]);
    const lab = (r) => Labels.get(r.h);
    if (key === "lab") {
      const n = tally((r) => { const s = lab(r); return s && s.albums.size ? s.albums : [NO_ALBUM]; });
      const none = n.get(NO_ALBUM);
      n.delete(NO_ALBUM);
      return (none ? [[NO_ALBUM, "No album (" + none.toLocaleString() + ")"]] : [])
        .concat(counted(Array.from(n).sort((a, b) => a[0].localeCompare(b[0]))));
    }
    if (key === "tags") {
      const tp = Labels.tagPhotos(), all = rows === Index.rows, here = all ? null : new Set(rows.map((r) => r.h));
      const n = new Map();
      for (const [t, set] of tp) {
        let c = 0;
        for (const h of set) if (all ? Index.byHash.has(h) : here.has(h)) c++;
        if (c) n.set(t, c);
      }
      return counted(most(n));
    }
    // Most photos first.
    if (key === "people") {
      const all = rows === Index.rows, here = all ? null : new Set(rows.map((r) => r.h));
      const inRows = (set) => { if (all) return set.size; let c = 0; for (const h of set) if (here.has(h)) c++; return c; };
      return counted(most(new Map(People.names().map((n) => [n, inRows(People.photosOf(n))]).filter(([, c]) => c))));
    }
    if (key === "label") {
      // 🗑 photos count only for 🗑 (the search hides them otherwise).
      const t = (v) => (r) => { const s = lab(r); return (v === "del" || !(s && s.del)) && LABEL_TEST[v](s); };
      return fixed([["fav", "♥ Favourites"], ["del", "🗑 Marked to delete"], ["baddate", "🕓? Date looks wrong"],
        ["date", "Date set by hand"], ["place", "With a place"], ["tagged", "Tagged"], ["none", "No labels"]]
        .map(([v, tx]) => [v, tx, t(v)]));
    }
    if (key === "album") return fixed([["dated", "Dated folders only", (r) => !r.al]]).concat(counted(most(tally((r) => [r.al])), "Undated folder: "));
    if (key === "kind") return fixed([["photo", "Photos", (r) => r.k === "photo"], ["video", "Videos", (r) => r.k === "video"]]);
    if (key === "ev") return fixed([["conflict", "Camera or name date disagrees with folder", EV_TEST.conflict],
      ["distrusted", "Camera date not trusted", EV_TEST.distrusted], ["folderonly", "Date from the folder only", EV_TEST.folderonly]]);
    // Each similar-to filter offers its photo in the three bands.
    if (key === "sim") return this.extra.filter((x) => x.key === "sim").flatMap((x) => {
      const h = x.value.split(":")[0], r = Index.byHash.get(h);
      return Object.keys(SIM_BANDS).map((k) => [h + ":" + k, (r ? r.name : h.slice(0, 8)) + " · " + SIM_BANDS[k][2] + " (" + SIM_BANDS[k][0] + "–" + SIM_BANDS[k][1] + " bits)"])
        .concat(Clip.ready ? [[h + ":subject", (r ? r.name : h.slice(0, 8)) + " · same subject (by meaning)"]] : []);
    });
    if (key === "con") return Clip.concepts.map((c) => [c.text, c.text]);
    if (key === "event") return counted(most(tally((r) => { const s = lab(r); return s && !s.del ? [s.event] : []; })));
    if (key === "fg") {
      const fs = People.faceSize(), size = (r) => fs.get(r.h) || 0;
      return fixed([["close", "Close-up", (r) => size(r) >= FACE_CLOSE], ["fore", "Person in the foreground", (r) => size(r) >= FACE_FORE],
        ["any", "Any face found", (r) => size(r) > 0], ["none", "No face found", (r) => !size(r)]]);
    }
    if (key === "pat") return counted(most(tally((r) => [r.pat])));
    if (key === "dev") return counted(most(tally((r) => [r.dev])));
    return [];
  },

  // The search as an object; skip = index of an added filter to leave out.
  filters(skip) {
    const form = $("#filters");
    // Typed dates: shown back in full (2024 -> 2024-01-01); one that cannot be read is marked and left out.
    const from = isoBound(form.from.value, false), to = isoBound(form.to.value, true);
    form.from.classList.toggle("bad", from === null);
    form.to.classList.toggle("bad", to === null);
    if (from) form.from.value = from;
    if (to) form.to.value = to;
    const f = { from: from || "", to: to || "", place: form.place.value.trim(),
      sort: $("#sort").value, random: $("#random").checked, variety: $("#variety").value, close: $("#closeness").value || "1" };
    this.extra.forEach((x, i) => {
      if (i === skip) return;
      const fd = FIELD.get(x.key);
      if (x.not) (f.not = f.not || []).push([x.key, x.value]);
      else if (fd.multi) (f[x.key] = f[x.key] || []).push(x.value);
      else f[x.key] = fd.flag ? true : x.value;
    });
    // 🗑 photos only show when asked for with Label: 🗑.
    f.showdel = f.label === "del";
    return f;
  },

  // Value control for a field: a list or a text box. onPick(value).
  valueControl(fd, value, onPick, rows) {
    let el;
    if (fd.text) {
      el = document.createElement("input");
      el.placeholder = fd.text;
      el.enterKeyHint = "search";
      el.value = value || "";
      el.onchange = () => el.value.trim() && onPick(el.value.trim());
    } else {
      el = document.createElement("select");
      const list = this.choices(fd.key, rows);
      if (value && !list.some(([v]) => v === value)) list.unshift([value, value]);
      el.innerHTML = (value ? "" : '<option value="">Choose…</option>') +
        list.map(([v, t]) => '<option value="' + esc(v) + '">' + esc(t) + "</option>").join("");
      if (value) el.value = value;
      el.onchange = () => el.value && onPick(el.value);
    }
    return el;
  },

  // The added filters, one row each, then "+ Add filter".
  drawChips() {
    const box = $("#chips");
    box.innerHTML = "";
    this.extra.forEach((x, i) => {
      const fd = FIELD.get(x.key);
      const row = document.createElement("div");
      row.className = "frow" + (x.not ? " not" : "");
      row.innerHTML = '<span class="fname">' + (x.not ? "not " : "") + esc(fd.name) + "</span>";
      if (fd.flag) row.insertAdjacentHTML("beforeend", '<span style="flex:1">Yes</span>');
      else row.appendChild(this.valueControl(fd, x.value, (v) => { x.value = v; this.drawChips(); this.run(); }, this.base(i)));
      if (fd.neg) {
        const neg = document.createElement("button");
        neg.type = "button";
        neg.className = "x neg" + (x.not ? " on" : "");
        neg.textContent = "≠";
        neg.title = x.not ? "Back to: is" : "Flip to: is not";
        neg.setAttribute("aria-label", (x.not ? "Back to is " : "Is not ") + fd.name);
        neg.onclick = () => { x.not = !x.not; this.drawChips(); this.run(); };
        row.appendChild(neg);
      }
      const del = document.createElement("button");
      del.type = "button";
      del.className = "x";
      del.textContent = "✕";
      del.setAttribute("aria-label", "Remove " + fd.name);
      del.onclick = () => { this.extra.splice(i, 1); this.drawChips(); this.run(); };
      row.appendChild(del);
      box.appendChild(row);
    });
    const used = new Set(this.extra.map((x) => x.key));
    const sel = $("#addf-field");
    sel.innerHTML = '<option value="">+ Add filter…</option>' +
      FIELDS.filter((fd) => !fd.photo && (!fd.clip || Clip.ready) && (fd.multi || !used.has(fd.key))).map((fd) => '<option value="' + fd.key + '">' + esc(fd.name) + "</option>").join("");
    sel.value = "";
    $("#addf-value").innerHTML = "";
    this.drawClear();
  },

  // Around a day: From/To are the day ± days (only a date range: refine by editing the dates).
  setAround(day, days) {
    const form = $("#filters");
    const t = Date.UTC(+day.slice(0, 4), +day.slice(5, 7) - 1, +day.slice(8, 10));
    const iso = (ms) => new Date(ms).toISOString().slice(0, 10);
    form.from.value = iso(t - days * 864e5);
    form.to.value = iso(t + days * 864e5);
  },

  // ✕ beside the dates when one is set; "Clear search" when anything is.
  drawClear() {
    const form = $("#filters");
    const dated = !!(form.from.value || form.to.value);
    $("#clear-dates").hidden = !dated;
    $("#clear-all").hidden = !(dated || form.place.value.trim() || this.extra.length);
  },

  // "+ Add filter": pick a field, then its value; it becomes a row above.
  addField(key) {
    const fd = FIELD.get(key);
    const slot = $("#addf-value");
    slot.innerHTML = "";
    if (!fd) return;
    const add = (value) => { this.extra.push({ key, value }); this.drawChips(); this.run(); };
    if (fd.flag) return add(true);
    const el = this.valueControl(fd, "", add, this.base(-1));
    slot.appendChild(el);
    el.focus();
    if (!fd.text && el.showPicker) {
      try { el.showPicker(); } catch (e) { /* not allowed here: the list is focused */ }
    }
  },

  // A saved search back as rows (also reads the form of v21 and before).
  restore(f) {
    const form = $("#filters");
    ["from", "to", "place"].forEach((n) => (form[n].value = f[n] || ""));
    if (f.sort === "random") {
      f.sort = "old";
      f.random = true;
    }
    $("#sort").value = f.sort === "new" ? "new" : "old";
    $("#closeness").value = CLOSENESS.some(([v]) => v === f.close) ? f.close : "1";
    $("#random").checked = !!f.random;
    if (f.tag && !f.tags) f.tags = [f.tag];
    this.extra = [];
    FIELDS.forEach((fd) => {
      const v = f[fd.key];
      if (fd.multi) (Array.isArray(v) ? v : []).forEach((t) => this.extra.push({ key: fd.key, value: t }));
      else if (fd.flag ? v === true : v) this.extra.push({ key: fd.key, value: v });
    });
    (f.not || []).forEach(([key, value]) => FIELD.has(key) && this.extra.push({ key, value, not: true }));
    this.drawChips();
  },

  match(f) {
    let re = null;
    if (f.regex) re = new RegExp(f.regex, "i"); // a bad pattern throws; caller shows it
    // From/To are days; one left empty means the first or last photo. With
    // neither, photos of unknown date are included too. A photo matches when all
    // the days it may be from are in range: a date known only to the year or month
    // needs that whole year or month asked for, a hand range both its ends (D29).
    const from = f.from || "";
    const to = f.to || "";
    const place = f.place.toLowerCase();
    const people = (f.people || []).map((n) => People.photosOf(n));
    // A tag: on the photo, or on a person in it (D39).
    const tp = f.tags && f.tags.length ? Labels.tagPhotos() : null;
    const tagSets = tp ? f.tags.map((t) => tp.get(t) || new Set()) : null;
    const fsize = f.fg ? People.faceSize() : null;
    // "subject" is not a band: it is ranked by meaning (Clip.query).
    const nots = (f.not || []).map(([k, v]) => new Set(this.match({ from: "", to: "", place: "", showdel: true,
      [k]: FIELD.get(k).multi ? [v] : v }).map((r) => r.h)));
    const sims = [].concat(f.sim || []).filter((v) => v.split(":")[1] !== "subject")
      .map((v) => Sim.band(Index.byHash.get(v.split(":")[0]), v.split(":")[1] || "moment"));
    return Index.rows.filter((r) => {
      const s = Labels.get(r.h);
      const d = dateOf(r);
      if (f.md && (dateBound(s) || (d || "").slice(5, 10) !== f.md)) return false;
      if (f.event && !(s && s.event === f.event)) return false;
      if (f.fg) {
        const v = fsize.get(r.h) || 0;
        if (f.fg === "none" ? v > 0 : v < ({ close: FACE_CLOSE, fore: FACE_FORE }[f.fg] || 1e-9)) return false;
      }
      if (f.undated) {
        if (d) return false;
      } else if (from || to) {
        if (!d) return false;
        // A bound (D43) reaches without end on its side: only a search open on that side holds it.
        const b = dateBound(s) ? s.rel : "", start = (d.slice(0, 10) + "-01-01").slice(0, 10);
        const first = b === "after" ? dayShift(lastDay(d.slice(0, 10)), 1) : b === "before" ? "0000-01-01" : start;
        const last = b === "after" ? "9999-12-31" : b === "before" ? dayShift(start, -1)
          : lastDay(((s && s.date && s.dateTo) || d).slice(0, 10)); // a hand range ends at "to"
        if (from && first < from) return false;
        if (to && last > to) return false;
      }
      if (f.album === "dated" && r.al) return false;
      if (f.album && f.album !== "dated" && r.al !== f.album) return false;
      if (f.pat && r.pat !== f.pat) return false;
      if (f.dev && r.dev !== f.dev) return false;
      if (f.kind && r.k !== f.kind) return false;
      if (tagSets && !tagSets.every((set) => set.has(r.h))) return false;
      if (people.length && !people.every((set) => set.has(r.h))) return false;
      if (sims.length && !sims.every((set) => set.has(r.h))) return false;
      if (f.ev && EV_TEST[f.ev] && !EV_TEST[f.ev](r)) return false;
      if (place && !(s && s.place && s.place.place.toLowerCase().includes(place))) return false;
      if (f.label && LABEL_TEST[f.label] && !LABEL_TEST[f.label](s)) return false;
      // Marked to delete: hidden everywhere unless the box is ticked.
      if (s && s.del && !f.showdel) return false;
      if (re && !re.test(r.p)) return false;
      if (nots.some((set) => set.has(r.h))) return false;
      return true;
    });
  },

  // Samples of one search are drawn without replacement: "New sample" shows
  // only photos this search has not shown yet, until all have been seen.
  seen: { key: "", hashes: new Set() },

  // Photos shown at a time (a sample, or a batch), chosen beside the order.
  size() {
    const n = parseInt(lsGet("photos_pagesize") || "120", 10);
    return [1, 2, 3, 6, 10, 12, 20, 30, 60, 120, 240, 480].includes(n) ? n : 120;
  },

  run(resample) {
    const f = this.filters();
    // Semantic part first: typed words may need the text model (async; runs again when ready).
    const sem = (f.con || f.q || [].concat(f.sim || []).some((v) => v.endsWith(":subject")));
    let qv = null;
    if (sem) {
      if (!Clip.ready) {
        $("#result-count").textContent = Clip.loading ? "Search by meaning: getting the photo vectors (about 20 MB the first time)…" :
          "Search by meaning: no photo vectors yet (they are made on Pluto).";
        return UI.grid([]);
      }
      const note = (t) => ($("#result-count").textContent = t);
      qv = Clip.query(f, note);
      if (qv && qv.wait) {
        const key = JSON.stringify(f);
        qv.wait.then(() => { if (JSON.stringify(this.filters()) === key) this.run(resample); },
          (e) => note("Search by meaning failed: " + e.message));
        $(".batchnav").hidden = true;
        return UI.grid([]);
      }
    }
    let found;
    try {
      found = this.match(f);
    } catch (e) {
      $("#result-count").textContent = "Bad name pattern: " + e.message;
      UI.grid([]);
      return;
    }
    // Best match first, the photos in the closest p% of the library (photos without a vector drop out).
    $("#closeness").hidden = !qv;
    if (qv) {
      const sc = Clip.scores(qv);
      const pct = parseFloat(f.close || "1");
      const sorted = Float32Array.from(sc).sort();
      const cutAt = sorted[Math.max(0, Math.min(sorted.length - 1, Math.floor(sorted.length * (1 - pct / 100))))];
      found = found.filter((r) => Clip.rows.has(r.h)).map((r) => [r, sc[Clip.rows.get(r.h)]])
        .filter(([, v]) => v >= cutAt).sort((a, b) => b[1] - a[1]).map(([r]) => r);
      f.sort = "score";
    }
    this.found = found;
    // "Bag all": every result, also those not shown (a sample, other batches).
    $("#bag-all").hidden = !found.length;
    $("#bag-all").textContent = "👜 Bag all " + found.length.toLocaleString();
    let shown = found;
    let note;
    $(".batchnav").hidden = true;
    if (!f.random) {
      // Not random: every result, in time order, cut into batches picked at the bottom.
      lsSet("photos_filters", JSON.stringify(f));
      $("#resample").hidden = true;
      return this.batches(found, f.sort);
    }
    if (found.length > this.size()) {
      const key = JSON.stringify(f);
      if (!resample || this.seen.key !== key) this.seen = { key, hashes: new Set() };
      let left = found.filter((r) => !this.seen.hashes.has(r.h));
      if (!left.length) {
        this.seen.hashes.clear();
        left = found;
      }
      shown = varied(left, this.size(), f.variety);
      shown.forEach((r) => this.seen.hashes.add(r.h));
      note = found.length.toLocaleString() + " photos: showing a random " + shown.length +
        " (" + this.seen.hashes.size.toLocaleString() + " seen)";
      $("#resample").hidden = false;
      $("#resample").textContent = "New sample";
    } else {
      note = found.length + (found.length === 1 ? " photo" : " photos");
      $("#resample").hidden = true;
    }
    // A sample is shown in time order; a small result is all shown, shuffled.
    if (shown !== found) sortRows(shown, f.sort);
    else if (f.variety && (VARIETY[f.variety] || f.variety === "event")) {
      shown = varied(found, found.length, f.variety);
      note = shown.length + " of " + found.length + " photos (" + (f.variety === "event" ? "one per event" : "no two alike") + ")";
    } else shown = sample(found, found.length);
    $("#result-count").textContent = note;
    UI.grid(shown);
    lsSet("photos_filters", JSON.stringify(f));
  },

  // All results sorted by date and cut into batches of SAMPLE_SIZE; the list at
  // the bottom names each batch by its dates.
  batches(found, how) {
    // Photos with no date go last, after the dated ones (by meaning: as ranked).
    let rows = found.slice();
    if (how !== "score") {
      rows = found.filter((r) => dateOf(r));
      sortRows(rows, how);
      found.forEach((r) => dateOf(r) || rows.push(r));
    }
    const n = this.size();
    this.pages = [];
    for (let i = 0; i < rows.length; i += n) this.pages.push(rows.slice(i, i + n));
    const day = (r) => dateOf(r).slice(0, 10) || "no date";
    // Both ends in full (ISO): 2014-12-30–2014-12-31.
    const span = (a, b) => (a === b ? a : a + "–" + b);
    $("#batch").innerHTML = this.pages.map((pg, i) => {
      if (how === "score") return '<option value="' + i + '">Best ' + (i * n + 1) + "–" + (i * n + pg.length) + "</option>";
      const a = day(pg[0]), b = day(pg[pg.length - 1]);
      return '<option value="' + i + '">' + esc(span(a, b)) + "</option>";
    }).join("");
    this.ranked = how === "score";
    $(".batchnav").hidden = this.pages.length < 2;
    this.showBatch(0);
  },

  showBatch(i, scroll) {
    const pages = this.pages || [];
    if (!pages.length) {
      $("#result-count").textContent = "0 photos";
      return UI.grid([]);
    }
    i = Math.max(0, Math.min(pages.length - 1, i));
    this.page = i;
    $("#batch").value = String(i);
    $("#batch-prev").disabled = i === 0;
    $("#batch-next").disabled = i === pages.length - 1;
    const left = pages.length - 1 - i;
    $("#batch-left").textContent = (i + 1) + " of " + pages.length + " · " + (left ? left + " left" : "last");
    const total = pages.reduce((s, pg) => s + pg.length, 0);
    const first = i * this.size() + 1;
    // Not random: the same button moves to the next batch.
    $("#resample").hidden = left === 0;
    $("#resample").textContent = "Next";
    $("#result-count").textContent = (this.ranked ? "Best matches first: " : "") + total.toLocaleString() + (total === 1 ? " photo" : " photos") +
      (pages.length > 1 ? ": " + first.toLocaleString() + "–" + (first + pages[i].length - 1).toLocaleString() +
        " (batch " + (i + 1) + " of " + pages.length + ")" : "");
    UI.grid(pages[i]);
    if (scroll) {
      const m = $("main");
      m.scrollTop += $("#view-search .resultbar").getBoundingClientRect().top - m.getBoundingClientRect().top - 8;
    }
  },
};

function sample(rows, n) {
  const a = rows.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a.slice(0, n);
}

// Time order, photos with no date first either way.
function sortRows(rows, how) {
  if (how === "random") return;
  if (how === "score") how = "old";
  const dir = how === "old" ? 1 : -1;
  rows.sort((a, b) => {
    const da = dateOf(a), db = dateOf(b);
    if (!da !== !db) return da ? 1 : -1;
    return da < db ? -dir : da > db ? dir : a.p < b.p ? -1 : 1;
  });
}

// -- app update (as in SharedTODO) --------------------------------------------
// Reads the deployed config.js past every cache; a different APP_VERSION
// lights a dot on ⚙ and turns Settings' button into "Update to vN", which
// drops the service worker and its cache and reloads. Labels, the photo list,
// thumbnails and the Dropbox login stay (IndexedDB/localStorage).


const Update = {
  version: null, // the deployed version, when it differs from this one
  last: 0,

  async check(verbose) {
    this.last = Date.now();
    try {
      const text = await (await fetch("config.js?_=" + Date.now(), { cache: "no-store" })).text();
      const m = text.match(/APP_VERSION:\s*"([^"]+)"/);
      if (m) this.version = m[1] === CONFIG.APP_VERSION ? null : m[1];
    } catch (e) {
      if (verbose) UI.toast("Could not check: offline?");
    }
    $("#gear").classList.toggle("has-update", this.version !== null);
    const btn = $("#s-update");
    if (btn && !btn.disabled) {
      btn.classList.toggle("update-ready", this.version !== null);
      btn.textContent = this.version ? "Update to v" + this.version : "Check for update";
      if (verbose && !this.version) UI.toast("Up to date");
    }
  },

  async apply() {
    const btn = $("#s-update");
    btn.disabled = true;
    btn.textContent = "Updating…";
    // Unsaved labels stay on the phone either way; do not wait long for Dropbox.
    await Promise.race([Labels.push(), new Promise((ok) => setTimeout(ok, 4000))]);
    try {
      await dropOwnCaches();
    } finally {
      await reloadFresh();
    }
  },
};

// -- photo of the day ----------------------------------------------------------

// The shuffle seed of a task, kept in memory: fresh each time a task is opened
// from Label (and when its Random is turned on), fixed while in it so ‹ › walk one order.
const SEEDS = {};
function taskSeed(key, fresh) {
  if (!SEEDS[key] || fresh) SEEDS[key] = Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  return SEEDS[key];
}

function hashString(s) {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

// The same photo on both phones: picked from the date alone, among photos
// sorted by path. Labels can change the pool (favourites, places), so the
// phones agree once both have synced.
const Daily = {
  categories(today) {
    const md = today.slice(5);
    const year = parseInt(today.slice(0, 4), 10);
    const usable = Index.rows.filter((r) => !(Labels.get(r.h) || {}).del && r.k === "photo");
    const onThisDay = usable.filter((r) => {
      const d = dateOf(r);
      return d.length >= 10 && d.slice(5, 10) === md && parseInt(d, 10) < year;
    });
    const favs = usable.filter((r) => (Labels.get(r.h) || {}).fav);
    const placed = usable.filter((r) => (Labels.get(r.h) || {}).place);
    const seed = hashString(today);
    const years = Array.from(new Set(usable.map((r) => dateOf(r).slice(0, 4)).filter(Boolean))).sort();
    const pickYear = years.length ? years[seed % years.length] : null;
    const inYear = usable.filter((r) => pickYear && dateOf(r).startsWith(pickYear));
    return [
      { key: "day", title: "On this day", rows: onThisDay },
      { key: "fav", title: "A favourite", rows: favs },
      { key: "place", title: "A place", rows: placed },
      { key: "year", title: "From " + pickYear, rows: inYear },
    ].filter((c) => c.rows.length);
  },

  // Photos taken on this month-day in earlier years: year -> rows (by path).
  years(today) {
    const md = today.slice(5);
    const year = parseInt(today.slice(0, 4), 10);
    const out = new Map();
    Index.rows.forEach((r) => {
      if (r.k !== "photo" || (Labels.get(r.h) || {}).del) return;
      const d = dateOf(r);
      if (d.length < 10 || d.slice(5, 10) !== md || parseInt(d, 10) >= year) return;
      const y = d.slice(0, 4);
      if (!out.has(y)) out.set(y, []);
      out.get(y).push(r);
    });
    out.forEach((rows) => rows.sort((x, z) => (x.p < z.p ? -1 : 1)));
    return out;
  },

  pick(today) {
    const cats = this.categories(today);
    if (!cats.length) return null;
    const seed = hashString(today);
    // "On this day" whenever there is one; the others take turns.
    const cat = cats[0].key === "day" && seed % 3 !== 0 ? cats[0] : cats[seed % cats.length];
    const rows = cat.rows.slice().sort((a, b) => (a.p < b.p ? -1 : 1));
    return { cat, row: rows[hashString(today + cat.key) % rows.length], all: cats };
  },
};

// A typed From/To date as YYYY-MM-DD: "2024", "2024-5", "2024/05/03" are
// accepted; a year or month alone means its first day (from) or last (to).
// null when it cannot be read.
// A typed file-name pattern that can be read (a bad one makes RegExp throw).
function validRegex(src) {
  try {
    new RegExp(src, "i");
    return true;
  } catch (e) {
    return false;
  }
}

function isoBound(text, end) {
  const m = (text || "").trim().match(/^(\d{4})(?:[-/.](\d{1,2})(?:[-/.](\d{1,2}))?)?$/);
  if (!m) return (text || "").trim() ? null : "";
  const y = +m[1], mo = m[2] ? +m[2] : end ? 12 : 1;
  if (mo < 1 || mo > 12) return null;
  const last = new Date(y, mo, 0).getDate();
  const d = m[3] ? +m[3] : end ? last : 1;
  if (d < 1 || d > last) return null;
  return m[1] + "-" + String(mo).padStart(2, "0") + "-" + String(d).padStart(2, "0");
}

function todayString() {
  const d = new Date();
  return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
}

// -- animated GIF --------------------------------------------------------------
//
// Written here rather than taken from a library: the app has no build step and
// loads nothing from outside. A fixed palette (6 x 7 x 6 levels of red, green,
// blue) with Floyd-Steinberg dithering: plain, but good for photos and fast
// enough on a phone; then LZW as the GIF format wants it.

const Gif = {
  palette() {
    const p = new Uint8Array(256 * 3);
    let i = 0;
    for (let r = 0; r < 6; r++) for (let g = 0; g < 7; g++) for (let b = 0; b < 6; b++) {
      p[i++] = Math.round(r * 255 / 5); p[i++] = Math.round(g * 255 / 6); p[i++] = Math.round(b * 255 / 5);
    }
    return p;
  },
  // RGBA pixels -> palette indices, error spread to the neighbours.
  index(rgba, w, h) {
    const n = w * h, out = new Uint8Array(n);
    const e = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) { e[i * 3] = rgba[i * 4]; e[i * 3 + 1] = rgba[i * 4 + 1]; e[i * 3 + 2] = rgba[i * 4 + 2]; }
    const L = [5, 6, 5];
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const i = y * w + x;
      const q = [0, 0, 0], err = [0, 0, 0];
      for (let c = 0; c < 3; c++) {
        const v = Math.max(0, Math.min(255, e[i * 3 + c]));
        q[c] = Math.round(v * L[c] / 255);
        err[c] = v - q[c] * 255 / L[c];
      }
      out[i] = q[0] * 42 + q[1] * 6 + q[2];
      const spread = (dx, dy, f) => {
        const xx = x + dx, yy = y + dy;
        if (xx < 0 || xx >= w || yy >= h) return;
        const j = (yy * w + xx) * 3;
        e[j] += err[0] * f; e[j + 1] += err[1] * f; e[j + 2] += err[2] * f;
      };
      spread(1, 0, 7 / 16); spread(-1, 1, 3 / 16); spread(0, 1, 5 / 16); spread(1, 1, 1 / 16);
    }
    return out;
  },
  lzw(ix) {
    const clear = 256, eoi = 257;
    let size = 9, next = 258, dict = new Map(), cur = 0, bits = 0;
    const out = [];
    const emit = (c) => { cur |= c << bits; bits += size; while (bits >= 8) { out.push(cur & 255); cur >>>= 8; bits -= 8; } };
    emit(clear);
    let prefix = ix[0];
    for (let i = 1; i < ix.length; i++) {
      const k = ix[i], key = prefix * 256 + k, v = dict.get(key);
      if (v !== undefined) { prefix = v; continue; }
      emit(prefix);
      if (next < 4096) {
        dict.set(key, next++);
        if (next > (1 << size) && size < 12) size++;
      } else {
        emit(clear);
        dict = new Map(); next = 258; size = 9;
      }
      prefix = k;
    }
    emit(prefix);
    emit(eoi);
    if (bits > 0) out.push(cur & 255);
    return out;
  },
  // frames: arrays of palette indices, all w x h; delay in hundredths of a second.
  encode(frames, w, h, delay) {
    const b = [];
    const u16 = (v) => b.push(v & 255, (v >> 8) & 255);
    for (const c of "GIF89a") b.push(c.charCodeAt(0));
    u16(w); u16(h); b.push(0xf7, 0, 0);
    for (const v of this.palette()) b.push(v);
    b.push(0x21, 0xff, 11); for (const c of "NETSCAPE2.0") b.push(c.charCodeAt(0)); b.push(3, 1, 0, 0, 0); // loop for ever
    for (const ix of frames) {
      b.push(0x21, 0xf9, 4, 0x04); u16(delay); b.push(0, 0);
      b.push(0x2c); u16(0); u16(0); u16(w); u16(h); b.push(0);
      b.push(8);
      const data = this.lzw(ix);
      for (let i = 0; i < data.length; i += 255) {
        const part = data.slice(i, i + 255);
        b.push(part.length);
        for (const v of part) b.push(v);
      }
      b.push(0);
    }
    b.push(0x3b);
    return new Uint8Array(b);
  },
  // A photo's 640 px thumbnail as an image (from the thumbnail cache when there).
  load(row) {
    return new Promise((ok) => {
      const img = new Image();
      const t = setTimeout(() => ok(null), 30000);
      img.onload = () => { clearTimeout(t); ok(img); };
      img.onerror = () => { clearTimeout(t); ok(null); };
      Thumbs.want(img, row, "w640h480");
    });
  },
  // Larger GIFs: the 2048 px previews, 25 per request, not kept in the cache
  // (they would fill the phone's storage). Dropbox never enlarges, so a small
  // original comes back at its own size.
  async loadBig(list, note) {
    const imgs = [];
    for (let i = 0; i < list.length; i += 25) {
      note(Math.min(i + 25, list.length));
      const chunk = list.slice(i, i + 25);
      let got = {};
      try { got = await Backend.thumbs(chunk.map((r) => r.p), "w2048h1536"); } catch (e) { UI.toast("Photos: " + e.message); }
      for (const r of chunk) {
        const url = await Rot.src(got[r.p], Rot.of(r.h), r.p + "@w2048h1536");
        imgs.push(!url ? null : await new Promise((ok) => {
          const img = new Image();
          img.onload = () => ok(img);
          img.onerror = () => ok(null);
          img.src = url;
        }));
      }
    }
    return imgs;
  },

  sheet() {
    const rows = Bag.rows();
    const sheet = $("#sheet");
    sheet.innerHTML = '<form class="info"><h3>Make a GIF</h3>' +
      '<p class="muted small">From the ' + rows.length + " photos in the bag" + (rows.length > 60 ? " (the first 60)" : "") +
      ". Made on this phone from the previews; nothing is uploaded. Above 640 px it takes longer and the file gets big; never wider than the first photo.</p>" +
      '<div class="sf-opts">' +
      '<label>Each photo <select name="delay"><option value="30">0.3 s</option><option value="50">0.5 s</option>' +
      '<option value="100" selected>1 s</option><option value="200">2 s</option></select></label>' +
      '<label>Width <select name="w"><option>320</option><option>480</option><option selected>640</option><option>800</option><option>1024</option><option>1280</option></select></label>' +
      '<label>Order <select name="order"><option value="date">By date</option><option value="bag">As picked</option></select></label>' +
      "</div><div id=\"gif-out\"></div>" +
      '<div class="row"><button type="submit" class="primary" id="gif-go">Make it</button><button type="button" data-cancel>Close</button></div></form>';
    sheet.hidden = false;
    const f = $("form", sheet);
    $("[data-cancel]", f).onclick = () => (sheet.hidden = true);
    f.onsubmit = async (ev) => {
      ev.preventDefault();
      const go = $("#gif-go", f), out = $("#gif-out", f);
      go.disabled = true;
      let list = rows.slice();
      if (f.order.value === "date") list.sort((a, b) => (dateOf(a) || "").localeCompare(dateOf(b) || "") || a.p.localeCompare(b.p));
      list = list.slice(0, 60);
      const want = parseInt(f.w.value, 10);
      let imgs = [];
      if (want > 640) {
        imgs = (await this.loadBig(list, (n) => {
          out.innerHTML = '<p class="muted small">Getting photos ' + n + " of " + list.length + "…</p>";
        })).filter(Boolean);
      } else {
        for (let i = 0; i < list.length; i++) {
          out.innerHTML = '<p class="muted small">Getting photo ' + (i + 1) + " of " + list.length + "…</p>";
          const img = await this.load(list[i]);
          if (img) imgs.push(img);
        }
      }
      if (!imgs.length) { go.disabled = false; out.innerHTML = '<p class="warn">No photo could be loaded.</p>'; return; }
      // The shape of the first photo; the others fitted inside it, on black.
      // Not wider than the first photo came (no enlarging).
      const w = Math.min(want, imgs[0].naturalWidth);
      const h = Math.max(1, Math.round(w * imgs[0].naturalHeight / imgs[0].naturalWidth));
      const cv = document.createElement("canvas");
      cv.width = w; cv.height = h;
      const g = cv.getContext("2d", { willReadFrequently: true });
      const frames = [];
      for (let i = 0; i < imgs.length; i++) {
        out.innerHTML = '<p class="muted small">Frame ' + (i + 1) + " of " + imgs.length + "…</p>";
        await new Promise((r) => setTimeout(r, 0)); // let the text show
        const img = imgs[i], k = Math.min(w / img.naturalWidth, h / img.naturalHeight);
        const dw = img.naturalWidth * k, dh = img.naturalHeight * k;
        g.fillStyle = "#000"; g.fillRect(0, 0, w, h);
        g.drawImage(img, (w - dw) / 2, (h - dh) / 2, dw, dh);
        frames.push(this.index(g.getImageData(0, 0, w, h).data, w, h));
      }
      const blob = new Blob([this.encode(frames, w, h, parseInt(f.delay.value, 10))], { type: "image/gif" });
      const url = URL.createObjectURL(blob);
      const name = "photos-" + todayString() + ".gif";
      const file = new File([blob], name, { type: "image/gif" });
      const canShare = navigator.canShare && navigator.canShare({ files: [file] });
      out.innerHTML = '<img src="' + url + '" alt="The GIF" style="width:100%;border-radius:8px">' +
        '<p class="muted small">' + imgs.length + " frames, " + w + "×" + h + " px" + (w < want ? " (the first photo is not larger)" : "") + ", " + Math.round(blob.size / 1024).toLocaleString() + " KB</p>" +
        '<div class="row"><button type="button" id="gif-save">Save</button>' + (canShare ? '<button type="button" id="gif-share">Share…</button>' : "") + "</div>";
      $("#gif-save", out).onclick = () => {
        const a = document.createElement("a");
        a.href = url; a.download = name;
        document.body.appendChild(a); a.click(); a.remove();
      };
      if (canShare) $("#gif-share", out).onclick = () => navigator.share({ files: [file] }).catch(() => {});
      go.disabled = false;
      go.textContent = "Make again";
    };
  },
};

// -- stats ---------------------------------------------------------------------

// Photos per day, a year at a time: a row per week (January at the top),
// Monday to Sunday, a wider gap before the weekend and between months, the
// count in each square. Downwards rather than the usual sideways calendar:
// on a phone the long axis is the vertical one, so the squares stay big
// enough to read and the year is a scroll away. The shades are set from the
// whole library (quartiles of the busy days), so one year reads against another.
// Counted: photos and videos with a full date, not marked to delete.
// Event colours on the Stats calendar: neighbours in time take different ones.
const EVENT_COLOURS = ["#e8590c", "#1c7ed6", "#2f9e44", "#ae3ec9", "#f59f00", "#d6336c", "#0c8599", "#7048e8"];

const Stats = {
  year: null,
  byDay: null, // "YYYY-MM-DD" -> rows
  person: null, // a person's faces shown instead of the calendar
  sel: null, // marking an event: null (off), {} (pick the first day), {a} (pick the last)
  undo: null, // the last event marked here: {what, restore}
  shownFaces: 60,

  // One exact day per photo: dates known only to the month or year, and hand ranges
  // ("between"), are not put on a day (a search of that day would not find them, D29).
  exactDay(r) {
    const s = Labels.get(r.h);
    const d = dateOf(r);
    if (!d || d.length < 10) return "";
    if (s && s.date && s.dateTo && s.dateTo.slice(0, 10) !== d.slice(0, 10)) return "";
    if (dateBound(s)) return "";
    return d.slice(0, 10);
  },
  build() {
    const by = new Map();
    for (const r of Index.rows) {
      if ((Labels.get(r.h) || {}).del) continue;
      const d = this.exactDay(r);
      if (!d) continue;
      const k = d.slice(0, 10);
      if (!by.has(k)) by.set(k, []);
      by.get(k).push(r);
    }
    this.byDay = by;
  },
  // Shades are the year's own (D30): six, cut at the 50th, 75th, 90th, 95th and 98th
  // percentile of its days with photos, so the busiest days (likely events) get the most
  // shades: amber for the top 5%, red for the top 2%. Each cut above the last.
  yearCuts(year) {
    const ns = [];
    for (const [k, rs] of this.byDay) if (k.startsWith(year)) ns.push(rs.length);
    ns.sort((a, b) => a - b);
    const q = (f) => (ns.length ? ns[Math.min(ns.length - 1, Math.floor(f * ns.length))] : 1);
    const cuts = [];
    for (const f of [0.5, 0.75, 0.9, 0.95, 0.98]) cuts.push(Math.max(q(f), cuts.length ? cuts[cuts.length - 1] + 1 : 1));
    this.cuts = cuts;
  },
  level(n) {
    if (!n) return 0;
    return 1 + this.cuts.filter((c) => n > c).length;
  },
  years() {
    return Array.from(new Set(Array.from(this.byDay.keys(), (k) => k.slice(0, 4)))).sort();
  },

  render() {
    const box = $("#stats-body");
    if (!Index.rows.length) { box.innerHTML = '<p class="muted">Loading the library…</p>'; return; }
    if (this.person) return this.renderPerson();
    if (this.tab() === "people") return this.renderPeople();
    if (this.tab() === "tags") return this.renderTags();
    if (this.tab() === "map") return this.renderMap();
    if (this.tab() === "events") return this.renderEvents();
    this.build();
    const ys = this.years();
    if (!ys.length) { box.innerHTML = '<p class="muted">No dated photos.</p>'; return; }
    if (!this.year || !ys.includes(this.year)) {
      const kept = lsGet("photos_stats_year");
      this.year = ys.includes(kept) ? kept : ys[ys.length - 1];
    }
    const y = parseInt(this.year, 10);
    const at = ys.indexOf(this.year);
    this.yearCuts(this.year);
    const today = todayString();
    const iso = (d) => d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
    const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

    let total = 0, days = 0, best = null;
    for (const [k, rs] of this.byDay) {
      if (!k.startsWith(this.year)) continue;
      total += rs.length; days++;
      if (!best || rs.length > best[1]) best = [k, rs.length];
    }
    let partial = 0;
    for (const r of Index.rows) {
      const d = dateOf(r);
      if (d && d.startsWith(this.year) && !this.exactDay(r) && !(Labels.get(r.h) || {}).del) partial++;
    }

    // Events (hand labels): every day from the first photo to the last gets the event's
    // colour; the name goes beside the week of its first day in this year.
    const evDay = new Map(), evStart = new Map();
    const evs = [];
    for (const [name, rs] of Events.members()) {
      const sp = Events.span(rs);
      if (!sp || sp[1].slice(0, 4) < this.year || sp[0].slice(0, 4) > this.year) continue;
      evs.push([name, sp[0].slice(0, 10), sp[1].slice(0, 10)]);
    }
    evs.sort((a, b) => a[1].localeCompare(b[1]));
    const cols = this.evColours();
    // Each event keeps one ring for all its days (outer, or inner when it shares days
    // with an earlier one), so its frame joins up around the whole run.
    const evLevel = new Map();
    evs.forEach(([name, a, b]) => {
      const col = cols.get(name);
      let lv = 0;
      for (const d = new Date(+a.slice(0, 4), +a.slice(5, 7) - 1, +a.slice(8, 10)); iso(d) <= b; d.setDate(d.getDate() + 1)) {
        if ((evDay.get(iso(d)) || []).some((e) => evLevel.get(e[0]) === 0)) { lv = 1; break; }
      }
      evLevel.set(name, lv);
      for (const d = new Date(+a.slice(0, 4), +a.slice(5, 7) - 1, +a.slice(8, 10)); iso(d) <= b; d.setDate(d.getDate() + 1)) {
        const k = iso(d);
        if (!k.startsWith(this.year)) continue;
        if (!evStart.has(name)) evStart.set(name, k);
        if (!evDay.has(k)) evDay.set(k, []);
        evDay.get(k).push([name, col]);
      }
    });
    const colourOf = cols;
    // Weeks from the Monday on or before 1 January to the one holding 31 December.
    const first = new Date(y, 0, 1);
    const monday = new Date(y, 0, 1 - ((first.getDay() + 6) % 7));
    let rows = "", prevMonth = -1;
    // The month a week belongs to: the one of its Thursday (most of its days).
    const monthOf = (w) => {
      const thu = new Date(w); thu.setDate(thu.getDate() + 3);
      return thu.getFullYear() < y ? 0 : thu.getFullYear() > y ? 11 : thu.getMonth();
    };
    const yStr = String(y);
    // Frames drawn around a whole run of days (an event, the period last opened), not
    // each day: a day draws the frame only on its sides whose neighbour (left, right,
    // the week above or below) is out of the run, and stretches across the gap to a
    // neighbour that is in it. Gaps: 3px, 12px before Saturday and between months.
    const frame = (d, i, upGap, downGap, cls, col, inRun, edge, width) => {
      const sh = (n) => { const x = new Date(d); x.setDate(x.getDate() + n); return iso(x); };
      const nb = [sh(-7), i < 6 ? sh(1) : null, sh(7), i > 0 ? sh(-1) : null]; // top right bottom left
      const gap = [upGap, i === 4 ? 12 : 3, downGap, i === 5 ? 12 : 3];
      const out = nb.map((x) => !(x && x.startsWith(yStr) && inRun(x)));
      const px = (v) => v + "px";
      const r = (a, b) => (out[a] && out[b] ? "4px" : "0");
      return '<i class="' + cls + '" style="inset:' + out.map((o, j) => px(o ? edge : -gap[j])).join(" ") +
        ";border-width:" + out.map((o) => px(o ? width : 0)).join(" ") + ";border-radius:" + [r(0, 3), r(0, 1), r(2, 1), r(2, 3)].join(" ") +
        (col ? ";border-color:" + col : "") + '"></i>';
    };
    for (const w = new Date(monday); w.getFullYear() <= y; w.setDate(w.getDate() + 7)) {
      const m = monthOf(w);
      const newMonth = m !== prevMonth;
      const upGap = newMonth && prevMonth !== -1 ? 12 : 3;
      const nextW = new Date(w); nextW.setDate(nextW.getDate() + 7);
      const downGap = nextW.getFullYear() <= y && monthOf(nextW) !== m ? 12 : 3;
      let cells = "";
      const starts = [];
      for (let i = 0; i < 7; i++) {
        const d = new Date(w); d.setDate(d.getDate() + i);
        const k = iso(d);
        if (d.getFullYear() !== y) { cells += '<span class="hd out"></span>'; continue; }
        const n = (this.byDay.get(k) || []).length;
        // Events may share days (D31): the first two get a ring each, all are in the label.
        const evl = evDay.get(k) || [];
        const ev = evl[0], ev2 = evl[1];
        for (const [nm] of evl) if (evStart.get(nm) === k) starts.push(nm);
        const inSel = this.sel && this.sel.a && k === this.sel.a;
        // The day (or period) last opened in Search, to find one's place on coming back.
        const last = this.lastDays && k >= this.lastDays[0] && k <= this.lastDays[1];
        let frames = "";
        evl.filter(([nm]) => evLevel.get(nm) < 2).forEach(([nm, col]) => {
          const j = evLevel.get(nm);
          frames += frame(d, i, upGap, downGap, j ? "rg rg2" : "rg", col, (x) => (evDay.get(x) || []).some((e) => e[0] === nm), j ? 3 : 0, j ? 2.5 : 3);
        });
        if (last) frames += frame(d, i, upGap, downGap, "rg rgl", "", (x) => x >= this.lastDays[0] && x <= this.lastDays[1], -3, 2);
        cells += '<button class="hd l' + this.level(n) + (k === today ? " now" : "") + (last ? " last" : "") + (ev ? " ev" : "") + (ev2 ? " ev2" : "") + (inSel ? " sel" : "") + '"' + (ev ? ' style="--ev:' + ev[1] + (ev2 ? ";--ev2:" + ev2[1] : "") + '"' : "") +
          ' data-day="' + k + '"' + (n || this.sel ? "" : " disabled") +
          ' aria-label="' + k + ": " + n + (evl.length ? ", " + esc(evl.map((e) => e[0]).join(", ")) : "") + '">' + (n ? '<span>' + (n > 999 ? Math.round(n / 1000) + "k" : n) + "</span>" : "") + frames + "</button>";
      }
      // Events starting on a day hidden by another event's colour still get their name.
      for (const [name, a] of evs) if (!starts.includes(name) && evStart.get(name) && evStart.get(name) >= iso(w) &&
        evStart.get(name) <= iso(new Date(w.getFullYear(), w.getMonth(), w.getDate() + 6))) starts.push(name);
      const names = evs.length ? '<span class="he">' + starts.map((n) => '<button data-event="' + esc(n) + '" style="color:' + colourOf.get(n) + '">' + esc(n) + "</button>").join("") + "</span>" : "";
      rows += '<div class="hw' + (newMonth && prevMonth !== -1 ? " gap" : "") + '"><span class="hm">' +
        (newMonth ? "<b>" + MON[m] + "</b>" : "") + ' <span class="muted">' + (w.getFullYear() === y && w.getMonth() === m ? w.getDate() : "") + "</span></span>" + cells + names + "</div>";
      prevMonth = m;
    }

    const c = this.cuts;
    // Each shade with its numbers of photos: 1–c0, c0+1–c1, … c4+1 and more.
    const key = c.concat([Infinity]).map((hi, i) => {
      const lo = i ? c[i - 1] + 1 : 1;
      return '<span class="hk"><span class="hd l' + (i + 1) + '"></span>' + (hi === Infinity ? lo + "+" : lo === hi ? lo : lo + "–" + hi) + "</span>";
    }).join("");
    box.innerHTML = this.tabsHtml() + '<div class="st-head"><button id="st-prev" aria-label="Earlier year"' + (at > 0 ? "" : " disabled") + ">‹</button>" +
      '<select id="st-year" aria-label="Year">' + ys.slice().reverse().map((v) => '<option' + (v === this.year ? " selected" : "") + ">" + v + "</option>").join("") + "</select>" +
      '<button id="st-next" aria-label="Later year"' + (at < ys.length - 1 ? "" : " disabled") + ">›</button></div>" +
      '<div class="st-mark">' + (this.sel
        ? '<span class="st-mark-hint">' + (this.sel.a ? "Now tap the last day (from " + esc(this.sel.a) + "; ‹ › change the year)" : "Tap the first day of the period") + "</span>" +
          '<button id="st-mark-cancel">Cancel</button>'
        : '<button id="st-mark">🔍 Search a period</button>') + "</div>" +
      '<p class="muted small">' + total.toLocaleString() + " photos on " + days + " days" +
      (best ? " · busiest " + esc(best[0].slice(5)) + " (" + best[1].toLocaleString() + ")" : "") +
      (partial ? " · " + partial.toLocaleString() + " more without an exact day (a month, a year or a range)" : "") + "</p>" +
      '<div class="heat' + (evs.length ? " with-ev" : "") + '"><div class="hw hh"><span class="hm"></span>' +
      ["M", "T", "W", "T", "F", "S", "S"].map((d) => '<span class="hd">' + d + "</span>").join("") + (evs.length ? "<span></span>" : "") + "</div>" + rows + "</div>" +
      '<p class="hkey muted small">' + key + '</p><p class="muted small">Photos a day, shades of this year: amber the busiest 5% of its days, red the busiest 2%. Tap a day to search it.' +
      (evs.length ? " Coloured rings: event days (tap a name to search the event)." : "") + "</p>";

    const go = (v) => { this.year = v; lsSet("photos_stats_year", v); this.render(); $("main").scrollTop = 0; window.scrollTo(0, 0); };
    $("#st-year").onchange = (ev) => go(ev.target.value);
    $("#st-prev").onclick = () => at > 0 && go(ys[at - 1]);
    $("#st-next").onclick = () => at < ys.length - 1 && go(ys[at + 1]);
    $$("[data-day]", box).forEach((b) => (b.onclick = () => {
      const k = b.dataset.day;
      if (this.sel) return this.pick(k);
      if (!(this.byDay.get(k) || []).length) return;
      this.search(k, []);
    }));
    // Searching a period: first day, last day, then Search (D32).
    const keep = (f) => { const top = $("main").scrollTop; f(); this.render(); $("main").scrollTop = top; };
    if ($("#st-mark")) $("#st-mark").onclick = () => keep(() => (this.sel = {}));
    if ($("#st-mark-cancel")) $("#st-mark-cancel").onclick = () => keep(() => (this.sel = null));
    $$("[data-event]", box).forEach((b) => (b.onclick = () => this.search("", [{ key: "event", value: b.dataset.event }])));
    this.wireTabs(box);
  },

  // Search from Stats: a day (From = To = day) or filter rows (an event), nothing else
  // (place cleared, Random off: all the photos in time order). Back returns to Stats where it was.
  search(day, extra, to, place) {
    this.calScroll = $("main").scrollTop;
    this.lastDays = day ? [day, to || day] : null;
    const form = $("#filters");
    form.from.value = day;
    form.to.value = to || day;
    form.place.value = place || "";
    Search.extra = extra;
    $("#random").checked = false;
    Search.drawChips();
    UI.show("search");
    Search.run();
    $("main").scrollTop = 0;
  },
  // A day tapped while choosing a period: the first, then the last (either order);
  // the second opens Search on From = first, To = last. Making it an event goes
  // through the bag, where photos can be left out (D32; until v91 it was named here).
  pick(k) {
    const top = $("main").scrollTop;
    if (!this.sel.a) {
      this.sel = { a: k };
      this.render();
      $("main").scrollTop = top;
      return;
    }
    const [a, b] = k < this.sel.a ? [k, this.sel.a] : [this.sel.a, k];
    this.sel = null;
    this.render();
    $("main").scrollTop = top;
    this.search(a, [], b);
  },

  tab() {
    const v = lsGet("photos_stats_tab");
    // Before v101 the event list was the calendar's "Events only" switch.
    if ((!v || v === "calendar") && lsGet("photos_stats_evonly") === "1") return "events";
    return ["events", "people", "tags", "map"].includes(v) ? v : "calendar";
  },
  // Each event's colour, the same on the calendar and in the list: by order of first day.
  evColours() {
    const evs = Array.from(Events.members(), ([name, rs]) => [name, (Events.span(rs) || [dateOf(byDate(rs)[0]) || "9"])[0]]);
    evs.sort((a, b) => a[1].localeCompare(b[1]) || a[0].localeCompare(b[0]));
    return new Map(evs.map(([name], i) => [name, EVENT_COLOURS[i % EVENT_COLOURS.length]]));
  },
  renderEvents() {
    const box = $("#stats-body");
    const evs = [];
    for (const [name, rs] of Events.members()) {
      const sp = Events.span(rs);
      const rows = byDate(rs);
      // Events whose photos have only a month or year sort by that.
      const start = sp ? sp[0].slice(0, 10) : (dateOf(rows[0]) || "");
      evs.push({ name, rows, start, end: sp ? sp[1].slice(0, 10) : start });
    }
    evs.sort((a, b) => (a.start || "9").localeCompare(b.start || "9") || a.name.localeCompare(b.name));
    const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
    const day = (d) => (d.length >= 10 ? +d.slice(8, 10) + " " : "") + (d.length >= 7 ? MON[+d.slice(5, 7) - 1] : "");
    const when = (e) => !e.start ? "no date" : e.end === e.start ? day(e.start) :
      e.start.slice(0, 7) === e.end.slice(0, 7) && e.start.length >= 10 ? +e.start.slice(8, 10) + "–" + day(e.end) :
      day(e.start) + " – " + day(e.end) + (e.end.slice(0, 4) !== e.start.slice(0, 4) ? " " + e.end.slice(0, 4) : "");
    let html = "", year = "";
    const cols = this.evColours();
    evs.forEach((e, i) => {
      const y = e.start.slice(0, 4) || "No date";
      if (y !== year) { html += (year ? "</div>" : "") + '<h3 class="st-evy">' + esc(y) + '</h3><div class="st-evs">'; year = y; }
      html += '<button class="st-ev" data-evi="' + i + '" style="--ev:' + cols.get(e.name) + '"><span class="tile"><img alt=""></span>' +
        '<span class="st-evt"><b>' + esc(e.name) + '</b><span class="muted small">' + esc(when(e)) + " · " + e.rows.length.toLocaleString() +
        (e.rows.length === 1 ? " photo" : " photos") + "</span></span></button>";
    });
    if (year) html += "</div>";
    box.innerHTML = this.tabsHtml() + (evs.length ? this.findHtml("an event") : "") +
      (evs.length ? '<p class="muted small">' + evs.length + (evs.length === 1 ? " event" : " events") + ", oldest first · tap one to search it</p>" + html
        : '<p class="muted">No events yet. Add one from a photo\'s Details or from the bag.</p>');
    $$("[data-evi]", box).forEach((b) => {
      const e = evs[parseInt(b.dataset.evi, 10)];
      Thumbs.want($("img", b), e.rows[Math.floor(e.rows.length / 2)]);
      b.onclick = () => this.search("", [{ key: "event", value: e.name }]);
    });
    this.wireFind(box, $$("[data-evi]", box).map((b) => [b, evs[parseInt(b.dataset.evi, 10)].name]), $$(".st-evs", box));
    this.wireTabs(box);
  },
  // A find box over a list (events, people, tags, places): it hides the cards whose
  // name does not hold every word typed (case and accents ignored). What was typed is
  // kept per tab while the app is open.
  finds: {},
  findHtml(what) {
    return '<div class="st-find"><input type="search" id="st-find" placeholder="Find ' + what + '…" autocomplete="off" value="' +
      esc(this.finds[this.tab()] || "") + '"><span id="st-found" class="muted small"></span></div>';
  },
  // cards: [element, name] pairs; groups: containers hidden when none of their cards shows
  // (with the heading just before them); extra(shown set of names) for anything else.
  wireFind(box, cards, groups, extra) {
    const input = $("#st-find", box);
    if (!input) return;
    const fold = (t) => t.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
    const names = cards.map(([, n]) => fold(n));
    const apply = () => {
      const q = input.value;
      this.finds[this.tab()] = q;
      const words = fold(q).split(/\s+/).filter(Boolean);
      let n = 0;
      const shown = new Set();
      cards.forEach(([el, name], i) => {
        const ok = words.every((w) => names[i].includes(w));
        el.hidden = !ok;
        if (ok) { n++; shown.add(name); }
      });
      for (const g of groups || []) {
        const any = Array.from(g.children).some((c) => !c.hidden);
        g.hidden = !any;
        const h = g.previousElementSibling;
        if (h && h.tagName === "H3") h.hidden = !any;
      }
      if (extra) extra(words.length ? shown : null);
      $("#st-found", box).textContent = words.length ? n.toLocaleString() + " of " + cards.length.toLocaleString() : "";
    };
    input.oninput = apply;
    apply();
  },
  tabsHtml() {
    const b = (k, text) => '<button data-sttab="' + k + '"' + (this.tab() === k ? ' class="on"' : "") + ">" + text + "</button>";
    return '<div class="st-tabs">' + b("calendar", "Calendar") + b("events", "Events") + b("people", "People") + b("tags", "Tags") + b("map", "Map") + "</div>";
  },
  wireTabs(box) {
    $$("[data-sttab]", box).forEach((b) => (b.onclick = () => {
      lsSet("photos_stats_tab", b.dataset.sttab);
      lsSet("photos_stats_evonly", "0");
      this.render();
      $("main").scrollTop = 0;
    }));
  },
  // Tags: each with its number of photos (a bar against the most used), the years it
  // spans, most used first; tap one for its photos. Photos marked to delete do not count.
  renderTags() {
    const box = $("#stats-body");
    const m = new Map();
    const tagged = new Set();
    // A person's tags count every photo of them (D39).
    for (const [tg, set] of Labels.tagPhotos()) {
      const rs = [];
      for (const h of set) {
        const r = Index.byHash.get(h), s = Labels.get(h);
        if (!r || (s && s.del)) continue;
        rs.push(r);
        tagged.add(h);
      }
      if (rs.length) m.set(tg, rs);
    }
    const all = Array.from(m).sort((a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]));
    const top = all.length ? all[0][1].length : 1;
    const years = (rs) => {
      const ys = rs.map((r) => (dateOf(r) || "").slice(0, 4)).filter(Boolean).sort();
      return !ys.length ? "no date" : ys[0] === ys[ys.length - 1] ? ys[0] : ys[0] + "–" + ys[ys.length - 1];
    };
    box.innerHTML = this.tabsHtml() + (all.length ? this.findHtml("a tag") : "") + (all.length
      ? '<p class="muted small">' + all.length + (all.length === 1 ? " tag" : " tags") + " on " + tagged.size.toLocaleString() + " photos · most used first · tap one to search it</p>" +
        '<div class="st-tags">' + all.map(([tg, rs], i) => '<button class="st-tag" data-tag="' + i + '"><span class="tile st-thumb"><img alt=""></span><span class="st-tagn">' + esc(tg) +
          '</span><span class="st-bar"><span style="width:' + Math.max(2, Math.round(100 * rs.length / top)) + '%"></span></span>' +
          '<span class="st-tagc">' + rs.length.toLocaleString() + '</span><span class="st-tagy muted small">' + esc(years(rs)) + "</span></button>").join("") + "</div>"
      : '<p class="muted">No tags yet. Add them from a photo\'s Details or from the bag.</p>');
    $$("[data-tag]", box).forEach((b) => {
      const [tg, rs] = all[parseInt(b.dataset.tag, 10)];
      Thumbs.want($("img", b), rs[Math.floor(Math.random() * rs.length)]);
      b.onclick = () => this.search("", [{ key: "tags", value: tg }]);
    });
    this.wireFind(box, $$("[data-tag]", box).map((b) => [b, all[parseInt(b.dataset.tag, 10)][0]]));
    this.wireTabs(box);
  },
  // Map (D28): a dot for each place with coordinates, sized by its photos; tap one for them.
  // The world is drawn from world.js (no map service is called). ＋ − zoom, drag to move.
  // Under it every place label, with or without coordinates. Photos marked to delete do not count.
  renderMap() {
    const box = $("#stats-body");
    const places = new Map(); // place text -> {rows, lat, lon}
    for (const [h, s] of Labels.state) {
      if (!s.place || s.del) continue;
      const r = Index.byHash.get(h);
      if (!r) continue;
      const k = s.place.place;
      if (!places.has(k)) places.set(k, { rows: [], lat: [], lon: [] });
      const p = places.get(k);
      p.rows.push(r);
      if (s.place.lat != null) { p.lat.push(+s.place.lat); p.lon.push(+s.place.lon); }
    }
    const all = Array.from(places).sort((a, b) => b[1].rows.length - a[1].rows.length || a[0].localeCompare(b[0]));
    const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;
    const dots = all.filter(([, p]) => p.lat.length).map(([k, p]) => ({ k, n: p.rows.length, x: mean(p.lon) + 180, y: 90 - mean(p.lat), rows: p.rows }));
    const located = dots.reduce((a, d) => a + d.n, 0);
    const total = all.reduce((a, [, p]) => a + p.rows.length, 0);
    this.mapDots = dots;
    this.mapAll = all;
    box.innerHTML = this.tabsHtml() + (all.length ? this.findHtml("a place") : "") +
      '<p class="muted small">' + (total ? total.toLocaleString() + " photos have a place · " + located.toLocaleString() + " with coordinates (on the map)" +
        (dots.length ? " · tap a dot or a place to search it" : "") : "No places yet: give one in a photo's Details (Place, with coordinates to show it here).") + "</p>" +
      '<div class="st-map"><svg id="st-svg" xmlns="http://www.w3.org/2000/svg" preserveAspectRatio="xMidYMid meet">' +
      '<rect x="-360" y="-180" width="1080" height="540" class="sea"/><path class="land" d="' + WORLD_PATH + '"/>' +
      '<g id="st-dots">' + dots.map((d, i) => '<circle data-dot="' + i + '" cx="' + d.x.toFixed(3) + '" cy="' + d.y.toFixed(3) + '"><title>' +
        esc(d.k + ": " + d.n) + "</title></circle>").join("") + "</g></svg>" +
      '<div class="st-zoom"><button id="st-zin" aria-label="Zoom in">＋</button><button id="st-zout" aria-label="Zoom out">−</button>' +
      '<button id="st-zfit" aria-label="Whole world">⟲</button></div></div>' +
      (all.length ? '<h3 class="st-evy">Places</h3><div class="st-tags">' + all.map(([k, p], i) => '<button class="st-tag" data-place="' + i + '"><span class="tile st-thumb"><img alt=""></span><span class="st-tagn">' +
        esc(k) + '</span><span class="st-bar"><span style="width:' + Math.max(2, Math.round(100 * p.rows.length / all[0][1].rows.length)) + '%"></span></span>' +
        '<span class="st-tagc">' + p.rows.length.toLocaleString() + '</span><span class="st-tagy muted small">' + (p.lat.length ? "📍 on the map" : "no coordinates") +
        "</span></button>").join("") + "</div>" : "");
    // The view: centre and zoom (1 = the whole world, Antarctica cut), kept while on the tab.
    const v = this.mapView || (this.mapView = { cx: 180, cy: 79, z: 1 });
    const svg = $("#st-svg", box);
    const draw = () => {
      const w = 360 / v.z, hgt = 142 / v.z;
      v.cx = Math.min(360 - w / 2, Math.max(w / 2, v.cx));
      v.cy = Math.min(150 - hgt / 2, Math.max(8 + hgt / 2, v.cy));
      svg.setAttribute("viewBox", (v.cx - w / 2) + " " + (v.cy - hgt / 2) + " " + w + " " + hgt);
      // Dots keep their size on screen: radius by photos, divided by the zoom.
      $$("circle", svg).forEach((c) => c.setAttribute("r", ((1.6 + Math.sqrt(dots[c.dataset.dot].n) * 0.5) / v.z).toFixed(3)));
    };
    draw();
    const zoom = (f) => { v.z = Math.min(64, Math.max(1, v.z * f)); draw(); };
    $("#st-zin", box).onclick = () => zoom(2);
    $("#st-zout", box).onclick = () => zoom(0.5);
    $("#st-zfit", box).onclick = () => { v.cx = 180; v.cy = 79; v.z = 1; draw(); };
    // Drag to move (a short tap on a dot opens it).
    let drag = null;
    svg.onpointerdown = (ev) => { drag = { x: ev.clientX, y: ev.clientY, cx: v.cx, cy: v.cy, moved: false }; svg.setPointerCapture(ev.pointerId); };
    svg.onpointermove = (ev) => {
      if (!drag) return;
      const k = 360 / v.z / svg.clientWidth;
      const dx = ev.clientX - drag.x, dy = ev.clientY - drag.y;
      if (Math.abs(dx) + Math.abs(dy) > 6) drag.moved = true;
      v.cx = drag.cx - dx * k;
      v.cy = drag.cy - dy * k;
      draw();
    };
    svg.onpointerup = (ev) => {
      const d = drag;
      drag = null;
      if (!d || d.moved) return;
      const c = document.elementFromPoint(ev.clientX, ev.clientY);
      if (c && c.dataset && c.dataset.dot != null) this.search("", [], "", dots[c.dataset.dot].k);
    };
    $$("[data-place]", box).forEach((b) => {
      const [k, p] = all[parseInt(b.dataset.place, 10)];
      const rs = p.rows;
      Thumbs.want($("img", b), rs[Math.floor(Math.random() * rs.length)]);
      b.onclick = () => this.search("", [], "", k);
    });
    this.wireFind(box, $$("[data-place]", box).map((b) => [b, all[parseInt(b.dataset.place, 10)][0]]), $$(".st-tags", box),
      (shown) => $$("circle", svg).forEach((c) => c.classList.toggle("off", !!shown && !shown.has(dots[c.dataset.dot].k))));
    this.wireTabs(box);
  },
  renderPeople() {
    const box = $("#stats-body");
    const html = this.peopleHtml();
    box.innerHTML = this.tabsHtml() + (html ? this.findHtml("a person") + html : '<p class="muted">No one named yet (Tasks → People).</p>');
    this.wireTabs(box);
    this.wirePeople(box);
    this.wireFind(box, $$("[data-person]", box).map((b) => [b, this.people[parseInt(b.dataset.person, 10)][0]]));
  },

  // Everyone named (faces, a face's own name, hand tags): their largest face with the
  // number of photos on it, most photos first. Tap one: all their faces.
  peopleHtml() {
    const all = Array.from(People.everyone()).filter(([, p]) => p.photos.size).sort((a, b) => b[1].photos.size - a[1].photos.size || a[0].localeCompare(b[0]));
    if (!all.length) return "";
    this.people = all;
    return '<p class="muted small">' + all.length + " people named · photos of each, all years · tap one for their faces</p>" +
      '<div class="st-people">' + all.map(([n, p], i) => '<button class="st-person" data-person="' + i + '" aria-label="' + esc(n) + '">' +
        (p.faces.length ? '<canvas width="160" height="160"></canvas>' : '<span class="st-initial">' + esc(n.slice(0, 1).toUpperCase()) + "</span>") +
        '<span class="st-n">' + p.photos.size.toLocaleString() + '</span><span class="st-name">' + esc(n) + "</span></button>").join("") + "</div>";
  },
  wirePeople(box) {
    $$("[data-person]", box).forEach((b) => {
      const [n, p] = this.people[parseInt(b.dataset.person, 10)];
      // The largest face: the clearest picture of them.
      if (p.faces.length) People.drawFace($("canvas", b), p.faces.reduce((a, f) => (f[4] * f[5] > a[4] * a[5] ? f : a)));
      b.onclick = () => {
        this.person = n;
        this.shownFaces = 60;
        this.scrollBack = $("main").scrollTop; // where the list was, for Back
        UI.push({ view: "stats", person: n });
        this.renderPerson();
        $("main").scrollTop = 0;
      };
    });
  },
  // One person: all their faces, oldest first; tap a face for its photo. Photos tagged by
  // hand (no face) open from the button under them.
  renderPerson() {
    const box = $("#stats-body");
    const p = People.everyone().get(this.person);
    if (!p) { this.person = null; return this.render(); }
    const fs = p.faces.slice().sort((a, b) => (dateOf(Index.byHash.get(a[0])) || "").localeCompare(dateOf(Index.byHash.get(b[0])) || ""));
    const shown = fs.slice(0, this.shownFaces);
    const withFace = new Set(fs.map((f) => f[0]));
    const handOnly = byDate(Array.from(p.photos).filter((h) => !withFace.has(h)).map((h) => Index.byHash.get(h)).filter(Boolean));
    const rows = [];
    const seen = new Set();
    for (const f of fs) if (!seen.has(f[0])) { seen.add(f[0]); rows.push(Index.byHash.get(f[0])); }
    box.innerHTML = '<button class="rv-back" id="st-back">‹ People</button>' +
      '<div class="row" style="align-items:center"><h2 style="margin:4px 0;flex:1">' + esc(this.person) + '</h2><button id="st-rename">✎ Rename</button></div>' +
      '<div class="pt-row">' + Array.from(Labels.personTags(this.person)).sort().map((t) => '<span class="chip">' + esc(t) +
        ' <button data-untag="' + esc(t) + '" aria-label="Remove tag ' + esc(t) + '">✕</button></span>').join("") +
        '<form id="pt-form" class="pt-add"><input name="t" list="dl-tags" placeholder="Add a tag, e.g. family" autocomplete="off"><button>＋ Tag</button></form></div>' +
      '<p class="muted small">These tags are on the person: searching one finds every photo of them.</p>' +
      '<p class="muted small">' + p.photos.size.toLocaleString() + " photos · " + fs.length.toLocaleString() + " faces, oldest first · tap a face for its photo</p>" +
      '<div class="faces" style="grid-template-columns:repeat(4,1fr)">' + shown.map((f, i) => '<button class="face" data-sf="' + i + '" aria-label="Face"><canvas width="200" height="200"></canvas></button>').join("") + "</div>" +
      (shown.length < fs.length ? '<p><button id="st-more">Show ' + Math.min(60, fs.length - shown.length) + " more (" + (fs.length - shown.length).toLocaleString() + " left)</button></p>" : "") +
      (handOnly.length ? '<p><button id="st-hand">' + handOnly.length.toLocaleString() + " more tagged by hand (no face)</button></p>" : "");
    $$("[data-sf]", box).forEach((b) => {
      const f = shown[parseInt(b.dataset.sf, 10)];
      People.drawFace($("canvas", b), f);
      b.onclick = () => UI.open(rows.findIndex((r) => r.h === f[0]), rows);
    });
    $("#st-back").onclick = () => history.back();
    // Rename here = the Names sheet of the People task, this name chosen (a merge, with Undo).
    $("#st-rename").onclick = () => People.namesSheet(this.person, (to) => {
      this.person = to;
      if (history.state && history.state.person) history.replaceState(Object.assign({}, history.state, { person: to }), "");
      this.renderPerson();
    });
    // The person's tags: one ptag event each, under the name as shown (merged names read through canon).
    $("#pt-form").onsubmit = (ev) => {
      ev.preventDefault();
      const t = ev.target.t.value.trim();
      if (!t || Labels.personTags(this.person).has(t)) return;
      Labels.add({ h: "", p: "" }, "ptag", { name: this.person, tag: t, on: true });
      UI.tagOptions();
      this.renderPerson();
    };
    $$("[data-untag]", box).forEach((b) => (b.onclick = () => {
      // Off under every name merged into this one, so the tag really goes.
      const k = People.canon(this.person), t = b.dataset.untag;
      for (const [n, ts] of Labels.ptags) if (People.canon(n) === k && ts.has(t)) Labels.add({ h: "", p: "" }, "ptag", { name: n, tag: t, on: false });
      UI.tagOptions();
      this.renderPerson();
    }));
    if ($("#st-more")) $("#st-more").onclick = () => { this.shownFaces += 60; this.renderPerson(); };
    if ($("#st-hand")) $("#st-hand").onclick = () => UI.open(0, handOnly);
  },
};

// The last day a date may be: "2012" -> 2012-12-31, "2012-02" -> 2012-02-29, a day itself.
function lastDay(d) {
  if (d.length >= 10) return d.slice(0, 10);
  if (d.length === 7) return d + "-" + String(new Date(Date.UTC(+d.slice(0, 4), +d.slice(5, 7), 0)).getUTCDate()).padStart(2, "0");
  return d.slice(0, 4) + "-12-31";
}

// Rows by date (no date last), then path.
function byDate(rows) {
  return rows.slice().sort((a, b) => (dateOf(a) || "9").localeCompare(dateOf(b) || "9") || a.p.localeCompare(b.p));
}

// -- thumbnails ----------------------------------------------------------------

// -- rotation (D36) -------------------------------------------------------------
//
// A label says how far to turn a photo (clockwise) to show it upright. The file
// is never changed: each picture is turned on a canvas when shown (only photos
// with the label pay for it). Face boxes and hand spots stay stored on the
// unturned photo; pt/box turn them for showing, back() turns a tap back.
const Rot = {
  memo: new Map(), // key -> turned data URL (the last 120)

  of(h) { return (Labels.get(h) || EMPTY_LABELS).rot || 0; },

  // The picture at `url` turned `deg` (a JPEG data URL); `url` itself at 0.
  async src(url, deg, key) {
    if (!url || !deg) return url;
    const k = deg + "|" + (key || url);
    if (this.memo.has(k)) return this.memo.get(k);
    const img = await new Promise((ok) => {
      const im = new Image();
      im.onload = () => ok(im);
      im.onerror = () => ok(null);
      im.src = url;
    });
    if (!img) return url;
    const w = img.naturalWidth, h = img.naturalHeight, side = deg % 180 !== 0;
    const cv = document.createElement("canvas");
    cv.width = side ? h : w;
    cv.height = side ? w : h;
    const g = cv.getContext("2d");
    g.translate(cv.width / 2, cv.height / 2);
    g.rotate(deg * Math.PI / 180);
    g.drawImage(img, -w / 2, -h / 2);
    const out = cv.toDataURL("image/jpeg", 0.9);
    this.memo.set(k, out);
    if (this.memo.size > 120) this.memo.delete(this.memo.keys().next().value);
    return out;
  },

  // A point (0-1 from the top left of the unturned photo) on the turned one.
  pt(x, y, deg) {
    if (deg === 90) return [1 - y, x];
    if (deg === 180) return [1 - x, 1 - y];
    if (deg === 270) return [y, 1 - x];
    return [x, y];
  },
  // A tap on the turned photo, as a point on the unturned one.
  back(x, y, deg) { return this.pt(x, y, (360 - deg) % 360); },
  // A box [x, y, w, h] of the unturned photo on the turned one.
  box(x, y, w, h, deg) {
    if (deg === 90) return [1 - y - h, x, h, w];
    if (deg === 180) return [1 - x - w, 1 - y - h, w, h];
    if (deg === 270) return [y, 1 - x - w, h, w];
    return [x, y, w, h];
  },
};

const Thumbs = {
  queue: new Map(), // path -> [img elements]
  timer: null,
  memo: new Map(),

  // size: a Dropbox thumbnail size; the default one is cached under the bare
  // hash (as before), others under hash@size. Shown turned by its rotation
  // label (D36) unless raw (face crops cut by the unturned photo's boxes).
  async want(img, row, size, raw) {
    size = size || "w256h256";
    const key = size === "w256h256" ? row.h : row.h + "@" + size;
    const mkey = row.p + "@" + size;
    const hit = this.memo.get(mkey) || (await Store.get("thumbs", key));
    if (hit) {
      this.memo.set(mkey, hit);
      img.src = raw ? hit : await Rot.src(hit, Rot.of(row.h), mkey);
      return;
    }
    if (!this.queue.has(mkey)) this.queue.set(mkey, { size, key, p: row.p, waiters: [] });
    this.queue.get(mkey).waiters.push({ img, row, raw });
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.flush(), 60);
  },

  // A thumbnail of this photo already on the phone (the list's or a face's), turned, or null.
  async cached(row) {
    for (const size of ["w640h480", "w256h256"]) {
      const mkey = row.p + "@" + size;
      const hit = this.memo.get(mkey) || (await Store.get("thumbs", size === "w256h256" ? row.h : row.h + "@" + size));
      if (hit) return Rot.src(hit, Rot.of(row.h), mkey);
    }
    return null;
  },

  async flush() {
    const first = this.queue.values().next().value;
    if (!first) return;
    // One request per size, up to 25 photos.
    const batch = Array.from(this.queue.entries()).filter(([, q]) => q.size === first.size).slice(0, 25);
    batch.forEach(([k]) => this.queue.delete(k));
    if (this.queue.size) this.timer = setTimeout(() => this.flush(), 60);
    let got = {};
    try {
      got = await Backend.thumbs(batch.map(([, q]) => q.p), first.size);
    } catch (e) {
      UI.toast("Thumbnails: " + e.message);
    }
    for (const [mkey, q] of batch) {
      const url = got[q.p];
      for (const w of q.waiters) {
        if (url) w.img.src = w.raw ? url : await Rot.src(url, Rot.of(w.row.h), mkey);
        else w.img.closest(".tile").classList.add("nothumb");
      }
      if (url) {
        this.memo.set(mkey, url);
        if (url.startsWith("data:")) Store.put("thumbs", q.key, url);
      }
    }
  },
};

// -- UI ------------------------------------------------------------------------

const UI = {
  list: [],   // what the grid shows, for prev/next in the viewer
  at: -1,
  observer: null,

  toast(msg) {
    const t = $("#toast");
    t.textContent = msg;
    t.classList.toggle("top", !$("#sheet").hidden); // a sheet keeps its buttons at the bottom
    t.hidden = false;
    clearTimeout(this.toastTimer);
    this.toastTimer = setTimeout(() => (t.hidden = true), msg.length > 90 ? 6000 : 3500);
  },

  // how: "start" (first page: replaces the entry), "back" (from the history),
  // else a tap (a new entry when the page changes).
  show(view, how) {
    if (how === "start") {
      history.replaceState({ view }, "");
      this.top = { view };
    } else if (how !== "back" && view !== this.current) {
      this.push({ view });
    }
    this.current = view;
    $$(".view").forEach((v) => (v.hidden = v.id !== "view-" + view));
    // A task (Duplicates) is part of Label.
    const tab = view === "review" || view === "faces" || view === "dates" || view === "uploads" || view === "order" ? "label" : view;
    $$("nav button").forEach((b) => b.classList.toggle("on", b.dataset.view === tab));
    lsSet("photos_view", view);
    // The bag is for Search: its button shows there and on the bag itself.
    $("#bagbtn").hidden = view !== "search" && view !== "bag";
    $("#bagbtn").classList.toggle("on", view === "bag");
    if (this.selMode) this.endSelect();
    if (view === "settings") this.settings();
    if (view === "label") this.labelTasks();
    if (view === "bag") this.renderBag();
    if (view === "uploads") this.renderUploads();
    if (view === "review") Review.render();
    if (view === "faces") People.render();
    if (view === "dates") Dates.render();
    if (view === "order") { Order.line = ""; Order.sel.clear(); Order.render(); }
    if (view === "stats") {
      // A person's faces come back only by Back (their history entry); the menu shows the calendar.
      Stats.person = how === "back" && this.top ? this.top.person || null : null;
      Stats.render();
      // Back from a day opened in Search: the calendar where it was.
      if (how === "back" && !Stats.person && Stats.calScroll != null) $("main").scrollTop = Stats.calScroll;
    }
  },

  // Nothing in the header while labels save normally; ⚠ only when saving
  // failed (tap: try again). The full state is on the settings page.
  syncBadge() {
    const b = $("#sync");
    b.hidden = !Labels.stuck();
    b.title = Labels.syncError ? "Labels not saved (" + Labels.syncError + "): tap to try again" : "";
    if (this.current === "settings") this.settings();
  },

  // Label: the annotation tasks, one row each with what is left to do.
  labelTasks() {
    const open = Review.openCount();
    const peopleOpen = People.openCount();
    const datesOpen = Dates.queue().length;
    $("#label-body").innerHTML = '<div class="sgroup"><h3>Annotation tasks</h3><div class="scard">' +
      '<button class="srow" data-task="review"><span class="k">Duplicates<small>Photos the machine thinks are copies of each other: ' +
      "keep one, mark the rest.</small></span><span class=\"v\">" +
      (open ? '<span class="count">' + open.toLocaleString() + "</span>" : "done") + "</span></button>" +
      '<button class="srow" data-task="faces"><span class="k">People<small>Groups of faces the machine thinks are one person: ' +
      "name them, or pick out the faces that do not belong.</small></span><span class=\"v\">" +
      (People.list.length ? (peopleOpen ? '<span class="count">' + peopleOpen.toLocaleString() + "</span>" : "done") : "no data yet") + "</span></button>" +
      '<button class="srow" data-task="dates"><span class="k">Dates<small>Photos marked 🕓? (date looks wrong): give what you know, ' +
      "a year, a month, a range or “about”.</small></span><span class=\"v\">" +
      (datesOpen ? '<span class="count">' + datesOpen.toLocaleString() + "</span>" : "done") + "</span></button>" +
      '<button class="srow" data-task="order"><span class="k">Order in time<small>Photos with no good date (scans): put the bag\'s photos ' +
      "in order, in groups, oldest first; dated ones bound the rest.</small></span><span class=\"v\">" +
      (Bag.count() ? '<span class="count">' + Bag.count().toLocaleString() + "</span> in the bag" : "bag empty") + "</span></button>" +
      '<button class="srow" data-task="uploads"><span class="k">Add photos<small>Upload photos from this phone straight to the library. ' +
      "Give their date, people and event now; they are filed tonight.</small></span><span class=\"v\">" +
      (Uploads.rows.length ? '<span class="count">' + Uploads.rows.length.toLocaleString() + "</span> waiting" : "⬆") + "</span></button>" +
      "</div></div>";
    $$("[data-task]", $("#label-body")).forEach((b) => (b.onclick = () => {
      const k = b.dataset.task;
      if (k === "uploads" || k === "order") return this.show(k);
      const key = { review: "photos_rv_seed", faces: "photos_pp_seed", dates: "photos_dt_seed" }[k];
      taskSeed(key, true);
      const task = { review: Review, faces: People, dates: Dates }[k];
      if (k === "review" ? Review.order === "random" : task.random()) task.at = 0;
      this.show(k);
    }));
  },

  grid(rows) {
    this.list = rows;
    this.gridRows = rows;
    this.renderGrid($("#grid"), rows);
  },

  // Photos per row in the grids (1-4), remembered on this phone.
  cols() {
    const n = parseInt(lsGet("photos_cols") || "3", 10);
    return n >= 1 && n <= 4 ? n : 3;
  },
  setCols(n) {
    lsSet("photos_cols", String(n));
    this.colPickers();
    if (this.gridRows) this.renderGrid($("#grid"), this.gridRows);
    if (!$("#view-bag").hidden) this.renderBag();
  },
  colPickers() {
    const n = this.cols();
    $$(".colpick").forEach((c) => {
      c.innerHTML = [1, 2, 3, 4].map((k) => '<button type="button" data-cols="' + k + '" class="' + (k === n ? "on" : "") +
        '" aria-label="' + k + ' per row">' + k + "</button>").join("");
      $$("[data-cols]", c).forEach((b) => (b.onclick = () => this.setCols(parseInt(b.dataset.cols, 10))));
    });
  },

  tileBadges(tile, r) {
    const s = Labels.get(r.h);
    $$(".badge.fav,.badge.del,.badge.bad,.badge.bag", tile).forEach((b) => b.remove());
    if (s && s.fav) tile.insertAdjacentHTML("beforeend", '<span class="badge fav">♥</span>');
    if (s && s.del) tile.insertAdjacentHTML("beforeend", '<span class="badge del">🗑</span>');
    else if (s && s.baddate) tile.insertAdjacentHTML("beforeend", '<span class="badge bad">🕓?</span>');
    if (Bag.has(r.h)) tile.insertAdjacentHTML("beforeend", '<span class="badge bag">👜</span>');
  },

  // A grid of tiles; a tap opens the viewer, or picks the photo while selecting.
  renderGrid(g, rows) {
    g._rows = rows;
    const n = this.cols();
    g.className = "grid cols-" + n;
    const size = n <= 2 ? "w640h480" : "w256h256";
    g.innerHTML = "";
    if (g._observer) g._observer.disconnect();
    g._observer = new IntersectionObserver((entries) => {
      for (const en of entries) {
        if (!en.isIntersecting) continue;
        const tile = en.target;
        g._observer.unobserve(tile);
        Thumbs.want($("img", tile), rows[tile.dataset.i], size);
      }
    }, { root: $("main"), rootMargin: "400px" });
    const picking = this.selMode === g.id;
    rows.forEach((r, i) => {
      const tile = document.createElement("button");
      tile.className = "tile" + (picking && this.sel.has(r.h) ? " sel" : "");
      tile.dataset.i = i;
      tile.innerHTML = '<img alt="">' + (r.k === "video" ? '<span class="badge vid">▶</span>' : "");
      this.tileBadges(tile, r);
      const pick = () => {
        this.sel.has(r.h) ? this.sel.delete(r.h) : this.sel.add(r.h);
        tile.classList.toggle("sel", this.sel.has(r.h));
        this.drawSelbar();
      };
      tile.onclick = (ev) => {
        // The 👜 on a tile takes that photo out of the bag (not while selecting).
        if (this.selMode !== g.id && ev.target.closest(".badge.bag")) {
          Bag.remove([rows[i]]);
          this.refreshTile(rows[i]);
          if (g.id === "bag-grid") this.renderBag();
          return this.toast("Taken out of the bag (" + Bag.count().toLocaleString() + " in it)");
        }
        if (this.selMode !== g.id) return this.open(i, rows);
        pick();
      };
      // Hold a photo: start selecting with it (or pick it, if already selecting).
      let timer = null, x0 = 0, y0 = 0;
      const cancel = () => clearTimeout(timer);
      tile.onpointerdown = (ev) => {
        x0 = ev.clientX;
        y0 = ev.clientY;
        timer = setTimeout(() => {
          // The finger is lifted after this: that click is not a tap.
          this.swallowClick = Date.now() + 800;
          if (this.selMode !== g.id) this.startSelect(g.id);
          if (!this.sel.has(r.h)) pick();
          if (navigator.vibrate) navigator.vibrate(30);
        }, 450);
      };
      tile.onpointermove = (ev) => {
        if (Math.abs(ev.clientX - x0) > 10 || Math.abs(ev.clientY - y0) > 10) cancel();
      };
      tile.onpointerup = cancel;
      tile.onpointercancel = cancel;
      tile.oncontextmenu = (ev) => ev.preventDefault();
      g.appendChild(tile);
      g._observer.observe(tile);
    });
  },

  // -- selecting photos in a grid -------------------------------------------
  startSelect(id) {
    if (this.selMode) this.endSelect();
    this.selMode = id;
    this.sel = new Set();
    this.drawSelbar();
    this.syncLayer();
  },
  endSelect() {
    const id = this.selMode;
    this.selMode = null;
    this.sel = new Set();
    if (!id) return;
    // After the sheet watcher: a selection ending inside a page change keeps that change's entry.
    queueMicrotask(() => this.syncLayer());
    $("#sel-" + id).hidden = true;
    document.body.classList.remove("selecting");
    $$("#" + id + " .tile.sel").forEach((t) => t.classList.remove("sel"));
  },
  selectAll(id) {
    $$("#" + id + " .tile").forEach((t) => {
      if (t.hidden) return;
      this.sel.add($("#" + id)._rows[t.dataset.i].h);
      t.classList.add("sel");
    });
    this.drawSelbar();
  },
  selectedRows(id) {
    return $("#" + id)._rows.filter((r) => this.sel.has(r.h));
  },
  drawSelbar() {
    const id = this.selMode;
    const bar = $("#sel-" + id);
    const n = this.sel.size;
    const found = (Search.found || []).length;
    const pickGrid = id !== "bag-grid"; // Search's grid or Add photos': selections go into the bag
    const inBag = pickGrid ? this.selectedRows(id).filter((r) => Bag.has(r.h)).length : 0;
    bar.innerHTML = '<span class="muted">' + n + " selected</span>" +
      '<button type="button" data-s="all">All shown</button>' +
      (pickGrid
        ? '<button type="button" data-s="add" class="primary"' + (n ? "" : " disabled") + ">👜 Add " + n + " to bag</button>" +
          (inBag ? '<button type="button" data-s="unbag">Take ' + inBag + " out of the bag</button>" : "") +
          (id === "grid" && found > $("#grid")._rows.length ? '<button type="button" data-s="every">👜 Add all ' + found.toLocaleString() + " results</button>" : "")
        : '<button type="button" data-s="out"' + (n ? "" : " disabled") + ">Take " + n + " out of the bag</button>") +
      '<button type="button" data-s="done">Done</button>';
    bar.hidden = false;
    document.body.classList.add("selecting");
    $('[data-s="all"]', bar).onclick = () => this.selectAll(id);
    $('[data-s="done"]', bar).onclick = () => this.endSelect();
    const add = (rows) => {
      const k = Bag.add(rows);
      this.toast(k + " added to the bag (" + Bag.count() + " in it)");
      this.endSelect();
      $$("#" + id + " .tile").forEach((t) => this.tileBadges(t, $("#" + id)._rows[t.dataset.i]));
    };
    if (pickGrid) {
      $('[data-s="add"]', bar).onclick = () => add(this.selectedRows(id));
      const every = $('[data-s="every"]', bar);
      if (every) every.onclick = () => add(Search.found);
      const unbag = $('[data-s="unbag"]', bar);
      if (unbag) unbag.onclick = () => {
        const rs = this.selectedRows(id).filter((r) => Bag.has(r.h));
        Bag.remove(rs);
        this.toast(rs.length + " taken out of the bag (" + Bag.count() + " in it)");
        this.endSelect();
        $$("#" + id + " .tile").forEach((t) => this.tileBadges(t, $("#" + id)._rows[t.dataset.i]));
      };
    } else {
      $('[data-s="out"]', bar).onclick = () => {
        Bag.remove(this.selectedRows(id));
        this.endSelect();
        this.renderBag();
      };
    }
  },

  // -- the bag ----------------------------------------------------------------
  bagBadge() {
    $("#bagcount").textContent = Bag.count();
    if (!$("#viewer").hidden && this.list) this.drawBagButton();
  },
  drawBagButton() {
    const r = this.list[this.at];
    $("#v-bagcount").textContent = Bag.count();
    $("#v-bag").classList.toggle("on", Bag.has(r.h));
    $("#v-bag").title = Bag.has(r.h) ? "In the bag: tap to take it out" : "Put this photo in the bag";
  },
  toggleBag() {
    const r = this.list[this.at];
    Bag.has(r.h) ? Bag.remove([r]) : Bag.add([r]);
    this.bagChanged = true;
    this.refreshTile(r);
  },
  // Label → Add photos: pick files, then label them here (or all at once from the bag).
  renderUploads(msg) {
    const rows = Uploads.rows.filter((r) => !(Labels.get(r.h) || {}).del);
    sortRows(rows, "old");
    if (msg !== undefined) $("#up-status").textContent = msg;
    $("#up-count").textContent = rows.length ? rows.length + (rows.length === 1 ? " photo" : " photos") +
      " waiting to be filed tonight. Tap one to give its date, people, event; or put them all in the bag." : "Nothing waiting.";
    $("#up-bag").disabled = !rows.length;
    this.renderGrid($("#up-grid"), rows);
  },

  renderBag() {
    const rows = Bag.rows();
    $("#bag-title").textContent = "Bag (" + rows.length + ")";
    const hid = Bag.hidden();
    const marked = hid + (hid === 1 ? " photo" : " photos") + " marked to delete";
    $("#bag-count").textContent = rows.length
      ? rows.length + (rows.length === 1 ? " photo" : " photos") + (hid ? " (and " + marked + ", hidden; Empty bag drops them)" : "")
      : hid ? "Nothing to show: the " + marked + " are hidden. Empty bag drops them." : "The bag is empty.";
    $$(".bag-actions [data-batch], [data-bset], [data-flag], #bag-del, #bag-gif").forEach((b) => (b.disabled = !rows.length));
    // ♥ / 🕓? on all; once every photo has it, the same button takes it off all.
    $$("[data-flag]").forEach((b) => {
      const all = rows.length && rows.every((r) => (Labels.get(r.h) || EMPTY_LABELS)[b.dataset.flag]);
      b.textContent = BAG_FLAGS[b.dataset.flag][all ? 1 : 0];
    });
    $("#bag-empty").disabled = !Bag.set.size;
    $("#bag-keep").checked = this.keepBag();
    this.bagBadge();
    $("#bag-undo").hidden = !this.undoBatch;
    if (this.undoBatch) $("#bag-undo").textContent = "↶ Undo: " + this.undoBatch.what;
    this.renderGrid($("#bag-grid"), rows);
  },
  // A tag or album added to (on) or removed from (off) every photo in the bag.
  batch(op, on) {
    const rows = Bag.rows();
    const K = {
      tag: { set: "tags", add: "Tag all ", dl: "dl-tags", ph: "e.g. beach, family" },
      album: { set: "albums", add: "Add all to an album: ", dl: "dl-albums", ph: "e.g. Lisbon 2024" },
      event: { add: "Add all to an event: ", dl: "dl-events", ph: "e.g. Rio New Year 2006" },
      person: { add: "Tag a person on all ", dl: "dl-people", ph: "Name" },
    }[op];
    const noun = op;
    if (op === "person") $("#dl-people").innerHTML = People.names().map((n) => '<option value="' + esc(n) + '">').join("");
    const sheet = $("#sheet");
    sheet.innerHTML = '<form><h3>' + esc((on ? K.add : "Remove " + noun + " from all ") + rows.length + " photos") + "</h3>" +
      '<input name="v" list="' + K.dl + '" placeholder="' + K.ph + '" autocomplete="off">' +
      '<p class="muted small">One label change per photo; “Undo” in the bag reverses it.' +
      (op === "person" ? " Hand tags only (the whole photo, no spot): faces named in Tasks → People stay." : "") + "</p>" +
      '<div class="row"><button type="submit" class="primary">' + (on ? "Add" : "Remove") + "</button>" +
      '<button type="button" data-cancel>Cancel</button></div></form>';
    this.datalists();
    sheet.hidden = false;
    const f = $("form", sheet);
    $("input", f).focus();
    $("[data-cancel]", f).onclick = () => (sheet.hidden = true);
    f.onsubmit = (ev) => {
      ev.preventDefault();
      let v = $("input", f).value.trim();
      if (!v) return;
      if (op === "tag") v = v.toLowerCase();
      // A person: the name as shown may be a merge target, so names reading as it count.
      const names = (r) => Array.from((Labels.get(r.h) || EMPTY_LABELS).people).filter((n) => People.canon(n) === People.canon(v));
      if (op === "person") return this.batchPerson(rows, v, on, names);
      const has = (r) => {
        const s = Labels.get(r.h);
        return !!(s && (op === "event" ? s.event === v : s[K.set].has(v)));
      };
      // Only photos whose label changes get an event (and an undo).
      const change = rows.filter((r) => has(r) !== on);
      const fields = { [op]: v, on };
      // Events: a photo is in one at most (it moves). Events may overlap in time (D31).
      const before = new Map(change.map((r) => [r.h, (Labels.get(r.h) || EMPTY_LABELS).event]));
      if (op === "event" && on && f.dataset.force !== v) {
        const moved = change.filter((r) => before.get(r.h));
        if (moved.length) {
          f.dataset.force = v;
          const from = new Map();
          moved.forEach((r) => from.set(before.get(r.h), (from.get(before.get(r.h)) || 0) + 1));
          ($(".warn", f) || $(".row", f).insertAdjacentElement("beforebegin", document.createElement("p"))).className = "warn";
          $(".warn", f).textContent = (moved.length ? moved.length + " of these photos move out of their event (" +
            Array.from(from).map(([n, c]) => "“" + n + "”: " + c).join(", ") + "). " : "");
          $("button[type=submit]", f).textContent = "Move them";
          return;
        }
      }
      Labels.addMany(change, op, fields);
      sheet.hidden = true;
      const what = (on ? "added " : "removed ") + noun + " “" + v + "” " + (on ? "to " : "from ") + change.length;
      this.undoBatch = change.length ? { op, fields: Object.assign({}, fields, { on: !on }), rows: change, what } : null;
      // Undo of an event: each photo back in the event it was in before.
      if (op === "event" && on && change.length) this.undoBatch.restore = () => {
        const back = new Map();
        change.forEach((r) => { const b = before.get(r.h) || ""; if (!back.has(b)) back.set(b, []); back.get(b).push(r); });
        for (const [b, rs] of back) Labels.addMany(rs, "event", b ? { event: b, on: true } : { event: v, on: false });
      };
      this.toast(what + " photos" + (rows.length > change.length ? " (" + (rows.length - change.length) + " already " + (on ? "had it)" : "did not)") : ""));
      this.tagOptions();
      this.afterBatch();
      this.renderBag();
    };
  },
  // A hand person tag on (or off) every photo in the bag. Off takes every name
  // reading as it (merged names); Undo puts each back, with its spot.
  batchPerson(rows, v, on, names) {
    const change = rows.filter((r) => !!names(r).length !== on);
    let list, back;
    if (on) {
      list = change.map((r) => [r, "person", { name: v, on: true }]);
      back = change.map((r) => [r, "person", { name: v, on: false }]);
    } else {
      list = [];
      back = [];
      change.forEach((r) => names(r).forEach((n) => {
        const sp = Labels.get(r.h).spots.get(n);
        list.push([r, "person", { name: n, on: false }]);
        back.push([r, "person", Object.assign({ name: n, on: true }, sp ? { x: sp.x, y: sp.y } : {})]);
      }));
    }
    Labels.addEach(list);
    $("#sheet").hidden = true;
    const what = (on ? "tagged " : "removed ") + "“" + v + "” " + (on ? "on " : "from ") + change.length;
    this.undoBatch = change.length ? { op: "person", rows: change, what, restore: () => Labels.addEach(back) } : null;
    this.toast(what + " photos" + (rows.length > change.length ? " (" + (rows.length - change.length) + " already " + (on ? "had it)" : "did not)") : ""));
    this.afterBatch();
    this.renderBag();
  },
  // A date or a place set on (or cleared from) every photo in the bag. The photos
  // had their own, so Undo puts back what each one had. A date also answers 🕓?
  // (Undo flags it again). Checked first: one day for photos from different days
  // (their days are lost). Dates may be bounds and places partial (D43).
  batchSet(kind) {
    const rows = Bag.rows();
    const sheet = $("#sheet");
    const days = Array.from(new Set(rows.map((r) => (dateOf(r) || "").slice(0, 10)).filter(Boolean))).sort();
    const places = new Set(rows.map((r) => JSON.stringify(placeFields((Labels.get(r.h) || EMPTY_LABELS).place))));
    const html = kind === "date"
      ? DateInput.html({ d: days.length === 1 ? days[0] : "" }) +
        (days.length > 1 ? '<p class="muted small">Now from ' + days[0] + " to " + days[days.length - 1] + ".</p>" : "")
      : PlaceInput.html(places.size === 1 ? (Labels.get(rows[0].h) || EMPTY_LABELS).place : null) +
        (places.size > 1 ? '<p class="muted small">The photos have different places now; all get this one.</p>' : "");
    sheet.innerHTML = "<form><h3>" + esc((kind === "date" ? "Date of all " : "Place of all ") + rows.length + " photos") + "</h3>" + html +
      '<p class="muted small">“Undo” in the bag puts back what each photo had.</p>' +
      '<div class="row"><button type="submit" class="primary">Set</button><button type="button" data-clear>Clear on all</button>' +
      '<button type="button" data-cancel>Cancel</button></div></form>';
    this.datalists();
    sheet.hidden = false;
    const f = $("form", sheet);
    if (kind === "date") DateInput.wire(f);
    $("input", f).focus();
    $("[data-cancel]", f).onclick = () => (sheet.hidden = true);
    const warn = (text, button) => {
      ($(".warn", f) || $(".row:last-child", f).insertAdjacentElement("beforebegin", document.createElement("p"))).className = "warn";
      $(".warn", f).textContent = text;
      $("button[type=submit]", f).textContent = button;
    };
    const apply = (fields, label) => {
      const list = [], back = [];
      for (const r of rows) {
        const s = Labels.get(r.h) || EMPTY_LABELS;
        if (kind === "date") {
          list.push([r, "date", fields]);
          back.push([r, "date", dateFields(s)]);
          if (fields.d && s.baddate) {
            list.push([r, "baddate", { on: false }]);
            back.push([r, "baddate", { on: true }]);
          }
        } else {
          list.push([r, "place", fields]);
          back.push([r, "place", placeFields(s.place)]);
        }
      }
      Labels.addEach(list);
      sheet.hidden = true;
      const what = label + " on " + rows.length;
      this.undoBatch = { op: kind, rows, what, restore: () => Labels.addEach(back) };
      this.toast(what + " photos");
      this.afterBatch();
      this.renderBag();
    };
    $("[data-clear]", f).onclick = () => apply(kind === "date" ? { d: "" } : { place: "" }, kind === "date" ? "cleared the date" : "cleared the place");
    f.onsubmit = (ev) => {
      ev.preventDefault();
      if (kind === "place") {
        const pl = PlaceInput.read(f);
        if (typeof pl === "string") return this.toast(pl);
        if (!pl) return this.toast("Fill in at least one box (or Clear on all)");
        return apply(placeFields(pl), "set the place “" + placeText(pl) + "”");
      }
      const fields = DateInput.read(f);
      if (typeof fields === "string") return this.toast(fields);
      const key = JSON.stringify(fields);
      // A day (or finer) given to photos from several days: each loses its own.
      const full = days.filter((d) => d.length === 10);
      if (f.dataset.force !== key && !fields.rel && full.length > 1 && fields.d.length >= 10) {
        f.dataset.force = key;
        return warn("These photos are from " + full.length + " different days (" + full[0] + " to " + full[full.length - 1] + "); all will show " + fields.d + ".", "Set anyway");
      }
      apply(fields, "set the date " + dateText({ date: fields.d, dateTo: fields.to, rel: fields.rel, approx: fields.approx }));
    };
  },
  // ♥ or 🕓? on every photo in the bag (off when all have it). No question
  // asked: only the photos that change get an event, and Undo reverses them.
  batchFlag(op) {
    const rows = Bag.rows();
    const has = (r) => !!(Labels.get(r.h) || EMPTY_LABELS)[op];
    const on = !rows.every(has);
    const change = rows.filter((r) => has(r) !== on);
    Labels.addMany(change, op, { on });
    const what = (on ? "" : "un") + BAG_FLAGS[op][2] + " " + change.length;
    this.undoBatch = change.length ? { op, fields: { on: !on }, rows: change, what } : null;
    this.toast(what + " photos");
    this.afterBatch();
    this.renderBag();
  },
  // 🗑 on every photo in the bag: a label only, nothing is deleted. They leave
  // the bag view (and everything but Search with the box ticked); Undo brings them back.
  batchDel() {
    const rows = Bag.rows();
    const sheet = $("#sheet");
    sheet.innerHTML = "<form><h3>" + esc("Mark all " + rows.length + " photos to delete?") + "</h3>" +
      '<p class="muted small">Only a 🗑 label: no file is deleted. They are hidden everywhere except Search with “Show 🗑” ticked. “Undo” in the bag reverses it.</p>' +
      '<div class="row"><button type="submit" class="primary">🗑 Mark ' + rows.length + "</button>" +
      '<button type="button" data-cancel>Cancel</button></div></form>';
    sheet.hidden = false;
    const f = $("form", sheet);
    $("[data-cancel]", f).onclick = () => (sheet.hidden = true);
    f.onsubmit = (ev) => {
      ev.preventDefault();
      Labels.addMany(rows, "del", { on: true });
      sheet.hidden = true;
      const what = "marked to delete " + rows.length;
      this.undoBatch = { op: "del", fields: { on: false }, rows, what };
      this.toast(what + " photos");
      this.delChanged = true;
      this.hideDeleted();
      this.afterBatch();
      this.renderBag();
    };
  },
  // After a change to the whole bag the bag is emptied (the photos are done with),
  // unless “Keep the bag after a change” is ticked. Undo puts them back in.
  keepBag() { return lsGet("photos_bag_keep") === "1"; },
  afterBatch() {
    if (!this.undoBatch || this.keepBag()) return;
    this.undoBatch.bag = Bag.hashes.slice();
    Bag.clear();
  },
  undoLast() {
    const u = this.undoBatch;
    if (!u) return;
    if (u.restore) u.restore();
    else Labels.addMany(u.rows, u.op, u.fields);
    if (u.bag) { u.bag.forEach((h) => Bag.set.add(h)); Bag.save(); }
    this.undoBatch = null;
    if (u.op === "del") {
      this.delChanged = true;
      this.hideDeleted();
    }
    this.toast("Undone: " + u.what + " photos");
    this.tagOptions();
    this.renderBag();
  },

  // After a turn: the photo again in the viewer, its tiles, and Today if it shows it.
  rotated(r) {
    if (!$("#viewer").hidden && this.list[this.at] === r) this.drawViewer();
    ["#grid", "#bag-grid", "#up-grid"].forEach((id) => {
      const g = $(id);
      $$(".tile", g).forEach((tile) => {
        if (g._rows && g._rows[tile.dataset.i].h === r.h) Thumbs.want($("img", tile), r);
      });
    });
    if ((this.todayRows || []).some((x) => x.h === r.h)) this.today(false);
  },

  // Re-draws the badges of the search tiles showing this photo after a label
  // changes. A photo just marked to delete leaves the results (unless the
  // search shows them) when the viewer closes, so swiping is not disturbed.
  refreshTile(r) {
    ["#grid", "#bag-grid", "#up-grid"].forEach((id) => {
      const g = $(id);
      $$(".tile", g).forEach((tile) => {
        if (g._rows && g._rows[tile.dataset.i].h === r.h) this.tileBadges(tile, r);
      });
    });
  },

  // After the viewer closes: photos marked to delete disappear from Today and
  // from the search results (unless the search shows them).
  hideDeleted() {
    this.bagBadge();
    const showdel = Search.filters().showdel;
    $$("#grid .tile").forEach((tile) => {
      const s = this.gridRows && Labels.get(this.gridRows[tile.dataset.i].h);
      tile.hidden = !!(s && s.del && !showdel);
    });
    // Today re-draws when one of its photos is now marked (here or, after a
    // sync, on another phone); the bag drops them too.
    const gone = (r) => (Labels.get(r.h) || {}).del;
    if (this.delChanged || (this.todayRows || []).some(gone)) {
      this.delChanged = false;
      this.today(false);
    }
    if (!$("#view-bag").hidden && $("#bag-grid")._rows && $("#bag-grid")._rows.some(gone)) this.bagChanged = true;
    // Photos taken out of the bag while viewing it leave it now.
    if (this.bagChanged) {
      this.bagChanged = false;
      if (!$("#view-bag").hidden) this.renderBag();
    }
  },

  open(i, list) {
    this.photoReturn = null;
    if (list) this.list = list;
    this.at = i;
    if ($("#viewer").hidden) this.push({ view: this.current, viewer: true });
    $("#viewer").hidden = false;
    $("#v-bag").hidden = this.current !== "search" && this.current !== "bag";
    document.body.classList.add("noscroll");
    this.drawViewer();
  },

  // Android's back gesture walks the browser history, so the viewer and each
  // page switch get an entry: back closes the photo, then returns to the page
  // before. Forms and selecting have no entry of their own: back dismisses
  // them and puts the consumed entry back.
  push(state) {
    // A page or photo opened from a sheet takes the sheet's entry: Back skips the sheet.
    if (this.layer) {
      this.layer = false;
      history.replaceState(state, "");
    } else {
      history.pushState(state, "");
    }
    this.top = state;
  },

  // A sheet or selecting, over a page, has a history entry of its own, pushed
  // when it opens from a tap: Back closes it, and closed by a button its entry is
  // taken back. Entries are never added while handling Back: Chrome makes the
  // back gesture skip entries added without a tap, and enough of them sent Back
  // out of the app (a full reload) instead of closing a photo.
  layer: false,
  skipPop: false,
  overlay() { return !$("#sheet").hidden || !!this.selMode; },
  syncLayer() {
    const open = this.overlay();
    if (open && !this.layer) {
      // Without a tap (a sheet at start, a long press) there is no entry: Back then leaves the page.
      if (navigator.userActivation && !navigator.userActivation.isActive) return;
      history.pushState(Object.assign({}, this.top, { layer: true }), "");
      this.layer = true;
    } else if (!open && this.layer) {
      this.layer = false;
      this.skipPop = true;
      history.back();
    }
  },
  onBack(ev) {
    if (this.skipPop) { this.skipPop = false; return; }
    const st = ev.state || { view: "today" };
    // Back over a sheet or selecting closes that (the sheet first) and stays on the page.
    if (this.layer) {
      this.layer = false;
      if (!$("#sheet").hidden) $("#sheet").hidden = true;
      else this.endSelect();
      return;
    }
    // One opened without an entry closes too, and Back goes on.
    if (!$("#sheet").hidden) $("#sheet").hidden = true;
    if (this.selMode) this.endSelect();
    this.top = st;
    // Back from a search started on a photo: the photo again, as it was.
    if (st.viewer && $("#viewer").hidden && this.photoReturn) {
      const pr = this.photoReturn;
      this.photoReturn = null;
      if (st.view && st.view !== this.current) this.show(st.view, "back");
      this.list = pr.list;
      this.at = pr.at;
      $("#viewer").hidden = false;
      $("#v-bag").hidden = this.current !== "search" && this.current !== "bag";
      document.body.classList.add("noscroll");
      this.drawViewer();
      return;
    }
    if (!$("#viewer").hidden && !st.viewer) return this.closeNow();
    if (st.view && st.view !== this.current) this.show(st.view, "back");
    // Stats: back from a person's faces to the calendar (or to another person).
    else if (st.view === "stats" && (st.person || null) !== Stats.person) {
      Stats.person = st.person || null;
      Stats.render();
      if (!Stats.person && Stats.scrollBack != null) $("main").scrollTop = Stats.scrollBack;
    }
  },

  // ✕ or Escape: the same as back, so the history stays in step.
  close() {
    if (this.top && this.top.viewer) history.back();
    else this.closeNow();
  },

  closeNow() {
    $("#viewer").hidden = true;
    document.body.classList.remove("noscroll");
    $("#v-media").innerHTML = "";
    this.hideDeleted();
    if (!$("#view-order").hidden) Order.render();
  },

  step(d) {
    const n = this.at + d;
    if (n < 0 || n >= this.list.length) return;
    this.at = n;
    this.drawViewer();
  },

  async drawViewer() {
    const r = this.list[this.at];
    const media = $("#v-media");
    media.innerHTML = '<div class="loading">…</div>';
    $("#v-pos").textContent = (this.at + 1) + " / " + this.list.length;
    this.drawInfo();
    if (r.k === "video") {
      try {
        const link = await Backend.link(r.p);
        if (this.list[this.at] !== r) return;
        media.innerHTML = '<video controls playsinline preload="metadata"></video>';
        $("video", media).src = link;
      } catch (e) {
        media.innerHTML = '<div class="loading">' + esc(e.message) + "</div>";
      }
      return;
    }
    // At once: the small thumbnail already on the phone (blurred) or the stack of
    // prints, with a note, until the big picture is loaded and decoded.
    media.innerHTML = '<div class="v-wait">' + Loader.svg(Loader.CARDS.length - 1) + '<span>Loading the photo…</span></div>';
    const small = await Thumbs.cached(r);
    if (this.list[this.at] !== r) return;
    if (small) media.innerHTML = '<img alt="" draggable="false" class="v-small"><div class="v-wait v-corner">' + Loader.svg(Loader.CARDS.length - 1) + "</div>";
    if (small) { $("img", media).src = small; Zoom.reset(); }
    const url = await this.bigUrl(r);
    if (this.list[this.at] !== r) return;
    if (!url) {
      media.innerHTML = '<div class="loading">No preview for this file. <button id="v-orig">Open original</button></div>';
      $("#v-orig").onclick = async () => window.open(await Backend.link(r.p), "_blank");
      return;
    }
    const img = new Image();
    img.alt = "";
    img.draggable = false;
    img.src = url;
    try { await img.decode(); } catch (e) { /* shown anyway: the browser draws it when it can */ }
    if (this.list[this.at] !== r) return;
    media.innerHTML = "";
    media.appendChild(img);
    Zoom.reset();
    // The next photo, ready for a swipe.
    const nx = this.list[this.at + 1];
    if (nx && nx.k !== "video") this.bigUrl(nx);
  },
  // The big preview (2048 px, turned), the last few kept in memory so going back and
  // forth is instant; null when Dropbox has none.
  big: new Map(),
  async bigUrl(r) {
    const k = r.p + "@" + Rot.of(r.h);
    if (this.big.has(k)) return this.big.get(k);
    const p = (async () => {
      let url = null;
      try { url = (await Backend.thumbs([r.p], "w2048h1536"))[r.p]; } catch (e) { url = null; }
      return url ? Rot.src(url, Rot.of(r.h), r.p + "@w2048h1536") : null;
    })();
    this.big.set(k, p);
    if (this.big.size > 8) this.big.delete(this.big.keys().next().value);
    const url = await p;
    if (!url) this.big.delete(k);
    return url;
  },

  drawInfo() {
    const r = this.list[this.at];
    const s = Labels.get(r.h) || EMPTY_LABELS;
    const d = dateOf(r);
    const src = s.date ? "set by hand" : { exif: "camera", video: "video", name: "file name", folder: "folder", none: "unknown" }[r.ds] || r.ds;
    $("#v-fav").classList.toggle("on", s.fav);
    this.drawBagButton();
    $("#v-del").classList.toggle("on", s.del);
    $("#v-baddate").classList.toggle("on", s.baddate);
    $("#v-info").innerHTML =
      '<div class="when">' + esc(dateText(s) || d || "Date unknown") + ' <span class="muted">(' + esc(src) + ")</span></div>" +
      '<div class="muted path">' + esc(r.p) + "</div>" +
      '<div class="muted">' + esc([r.dev, r.k === "video" ? "video" : "", Math.round(r.s / 1024) + " KB"].filter(Boolean).join(" · ")) + "</div>" +
      (s.place ? '<div>📍 ' + esc(s.place.place) + (s.place.lat != null && s.place.place !== s.place.lat + ", " + s.place.lon ? ' <span class="muted">(' + s.place.lat + ", " + s.place.lon + ")</span>" : "") + "</div>" : "") +
      (s.del ? '<div>🗑 <span class="muted">marked to delete (a request only)</span></div>' : "") +
      (s.baddate ? '<div>🕓? <span class="muted">date looks wrong (set the right one under Details)</span></div>' : "") +
      '<div class="chips">' + People.namesIn(r.h).map((n) => '<span class="chip person" title="Face found">👤 ' + esc(n) + "</span>").join("") +
      People.handIn(r.h).map((n) => '<span class="chip person hand" title="Tagged by hand, no face">👤 ' + esc(n) +
        ' <button data-unperson="' + esc(n) + '" aria-label="remove">×</button></span>').join("") +
      (s.event ? '<span class="chip event">🎉 ' + esc(s.event) + ' <button data-unevent="' + esc(s.event) + '" aria-label="remove">×</button></span>' : "") +
      Array.from(s.tags).sort().map((t) =>
        '<span class="chip">' + esc(t) + ' <button data-untag="' + esc(t) + '" aria-label="remove">×</button></span>').join("") + "</div>" +
      (s.last ? '<div class="muted small">Last change: ' + esc(s.last.by) + ", " + esc(new Date(s.last.t).toLocaleString()) + "</div>" : "");
    $$("[data-untag]").forEach((b) => (b.onclick = () => this.label("tag", { tag: b.dataset.untag, on: false })));
    $$("[data-unevent]").forEach((b) => (b.onclick = () => this.label("event", { event: b.dataset.unevent, on: false })));
    $$("[data-unperson]").forEach((b) => (b.onclick = () => this.unperson(b.dataset.unperson)));
  },
  // Remove a hand tag: the name as shown may be a merge target, so every name
  // on the photo that reads as it goes.
  unperson(name) {
    const s = Labels.get(this.list[this.at].h);
    for (const n of s ? Array.from(s.people) : []) if (People.canon(n) === name) this.label("person", { name: n, on: false });
  },

  label(op, fields) {
    const r = this.list[this.at];
    Labels.add(r, op, fields);
    // A date set by hand answers "date looks wrong".
    if (op === "date" && fields.d && (Labels.get(r.h) || EMPTY_LABELS).baddate) Labels.add(r, "baddate", { on: false });
    this.drawInfo();
    this.refreshTile(r);
    if (op === "rot") this.rotated(r);
    if (op === "del") {
      this.delChanged = true;
      this.bagBadge();
    }
  },

  // Everything known about the photo, why it has its date, and one-tap date
  // fixes from the evidence (a label, like typing it under Date).
  info() {
    const r = this.list[this.at];
    const s = Labels.get(r.h) || EMPTY_LABELS;
    const d = dateOf(r);
    const kb = r.s >= 1048576 ? (r.s / 1048576).toFixed(1) + " MB" : Math.round(r.s / 1024) + " KB";
    const exState = { exif: "trusted", video: "trusted", suspicious: "not trusted", exif_nodate: "no date in it", video_nodate: "no date in it" }[r.exs] || r.exs;
    const row = (k, v) => (v ? "<dt>" + esc(k) + "</dt><dd>" + v + "</dd>" : "");
    const fixes = [["camera date", r.ex], ["file-name date", r.nd], ["file date", r.cm]]
      .map(([k, v]) => [k, (v || "").slice(0, 10)])
      .filter(([, v]) => v && v !== (d || "").slice(0, 10));
    const sheet = $("#sheet");
    // What can be changed, each with its button; the evidence and file details below.
    const ed = (k, v, btn) => "<span>" + esc(k) + "</span><span>" + v + "</span>" + (btn || "<span></span>");
    const btn = (kind, text) => '<button type="button" data-edit="' + kind + '">' + text + "</button>";
    const chips = (arr, cls, attr) => '<span class="chips">' + arr.map((t) => '<span class="chip ' + cls + '">' + esc(t) +
      (attr ? ' <button type="button" ' + attr + '="' + esc(t) + '" aria-label="remove">×</button>' : "") + "</span>").join("") + "</span>";
    const none = '<span class="muted">none</span>';
    const faced = People.namesIn(r.h), hand = People.handIn(r.h);
    const deg = s.rot || 0;
    const boxes = People.facesIn(r.h).map((x) => {
      const [bx, by, bw, bh] = Rot.box(x.f[2], x.f[3], x.f[4], x.f[5], deg);
      return '<div class="fbox ' + x.state + '" data-face="' + x.f[1] + '" style="left:' + (bx * 100) + "%;top:" + (by * 100) +
        "%;width:" + (bw * 100) + "%;height:" + (bh * 100) + '%"><span>' + esc(x.label) + "</span></div>";
    }).join("");
    const spots = Array.from(s.spots, ([n, p]) => {
      const [sx, sy] = Rot.pt(p.x, p.y, deg);
      return '<div class="spot" style="left:' + (sx * 100) + "%;top:" + (sy * 100) + '%"><span>' + esc(People.canon(n)) + "</span></div>";
    }).join("");
    sheet.innerHTML = '<form class="info"><h3>' + esc(r.name) + "</h3>" +
      '<div class="ph-fig" id="ph-fig"><img alt="">' + boxes + spots + "</div>" +
      '<div class="ph-tools"><span class="muted small" id="ph-hint">Boxes: faces found (yellow: not named yet). Tap a box to name that face. Dashed rings: people placed by hand.</span>' +
      '<button type="button" id="ph-add">+ Person here</button></div>' +
      "<h4>Labels</h4><div class=\"edit\">" +
      ed("Date", esc(dateText(s) || d || "unknown") + (s.date ? ' <span class="muted">(set by hand)</span>' : ""), btn("date", "Edit")) +
      ed("Place", s.place ? esc(s.place.place) : none, btn("place", s.place ? "Edit" : "Add")) +
      (r.k === "video" ? "" : ed("Turned", s.rot ? s.rot + "° clockwise" : none, '<button type="button" data-rot>↻ Turn</button>')) +
      ed("Tags", s.tags.size ? chips(Array.from(s.tags).sort(), "", "data-i-untag") : none, btn("tag", "+ Add")) +
      ed("Event", s.event ? chips([s.event], "event", "data-i-unevent") : none, btn("event", s.event ? "Change" : "+ Add")) +
      ed("People", faced.length || hand.length ? '<span class="chips">' +
        faced.map((n) => '<span class="chip person" title="Face found">' + esc(n) + "</span>").join("") +
        hand.map((n) => '<span class="chip person hand" title="Tagged by hand, no face">' + esc(n) +
          ' <button type="button" data-i-unperson="' + esc(n) + '" aria-label="remove">×</button></span>').join("") + "</span>" : none,
        btn("person", "+ Add")) +
      "</div>" +
      (hand.length ? '<p class="muted small">Dashed: tagged by hand, the whole photo (no face picked out). Solid: a face named in Tasks → People.</p>' : "") +
      "<h4>Date</h4><dl>" + row("Shown", esc(dateText(s) || d || "unknown") + (s.date ? " (set by hand)" : "")) + "</dl>" +
      '<div class="why">' + dateWhy(r, s).map((x) => "<p>" + esc(x) + "</p>").join("") + "</div>" +
      "<h4>Evidence</h4><dl>" +
      row("Folder", esc(r.folder)) +
      row("Camera date", Index.evidence ? (r.ex ? esc(r.ex) + (exState ? ' <span class="muted">(' + esc(exState) + ")</span>" : "") : "none") : "") +
      row("Why not trusted", esc(r.exr)) +
      row("Camera", esc(r.cam)) +
      row("File-name date", Index.evidence ? esc(r.nd || "none") : "") +
      row("File date", esc(r.cm) + (r.cm ? ' <span class="muted">(modified time Dropbox has; often the copy date)</span>' : "")) +
      row("Came from", esc(r.op)) +
      row("Folder chosen by", esc(r.osrc)) + "</dl>" +
      (fixes.length ? '<div class="fixes">' + fixes.map(([k, v]) =>
        '<button type="button" data-fix="' + esc(v) + '">Use ' + esc(k) + " " + esc(v) + "</button>").join("") + "</div>" +
        '<p class="muted small">Sets the date label (like Date…). Nothing is moved.</p>' : "") +
      "<h4>File</h4><dl>" +
      row("Path", esc(r.p)) + row("Size", esc(kb)) + row("Kind", esc(r.k)) +
      row("Named by", esc(r.dev)) + row("Name pattern", esc(r.pat)) + row("Undated folder", esc(r.al)) +
      row("Content hash", '<span class="small">' + esc(r.h.slice(0, 16)) + "…</span>") + "</dl>" +
      "<h4>More</h4><dl>" +
      row("Favourite", s.fav ? "♥ yes" : "") + row("To delete", s.del ? "🗑 yes (a request)" : "") +
      row("Country", s.place ? esc(s.place.country) : "") + row("City", s.place ? esc(s.place.city) : "") +
      row("Address", s.place ? esc(s.place.addr) : "") +
      row("Coordinates", s.place && s.place.lat != null ? esc(s.place.lat + ", " + s.place.lon) : "") +
      row("Copy of", s.dup ? esc((Index.byHash.get(s.dup) || { name: s.dup.slice(0, 12) + "…" }).name) : "") +
      row("Machine claims", esc((Claims.byHash.get(r.h) || []).map((c) => {
        const rv = Labels.reviews.get(c.id);
        return c.by + ": same picture as " + (c.members.length - 1) + " other" + (c.members.length > 2 ? "s" : "") +
          (rv && rv.verdict !== "open" ? " (" + rv.verdict + ", " + rv.by + ")" : " (not reviewed)");
      }).join("; "))) +
      row("Move asked", esc(s.move)) +
      row("Last change", s.last ? esc(s.last.by + ", " + new Date(s.last.t).toLocaleString()) : "none") + "</dl>" +
      '<div class="row"><button type="submit" class="primary">Close</button></div></form>';
    sheet.hidden = false;
    const f = $("form", sheet);
    f.onsubmit = (ev) => { ev.preventDefault(); sheet.hidden = true; };
    // A quarter turn clockwise per tap (D36); the sheet redraws with the photo turned.
    if ($("[data-rot]", f)) $("[data-rot]", f).onclick = () => { this.label("rot", { deg: (Rot.of(r.h) + 90) % 360 }); this.info(); };
    Thumbs.want($("#ph-fig img", f), r, "w640h480");
    // + Person here: the next tap on the photo places the person (a dashed ring), then the name.
    $("#ph-add", f).onclick = () => {
      const fig = $("#ph-fig", f), on = !fig.classList.contains("picking");
      fig.classList.toggle("picking", on);
      $("#ph-hint", f).textContent = on ? "Tap where the person is (their face, or where it would be)." : "";
      $("#ph-add", f).textContent = on ? "Cancel" : "+ Person here";
    };
    $("#ph-fig", f).onclick = (ev) => {
      const fig = $("#ph-fig", f);
      if (!fig.classList.contains("picking")) {
        const box = ev.target.closest("[data-face]");
        if (box) this.ask("face", () => this.info(), { n: parseInt(box.dataset.face, 10) });
        return;
      }
      const b = $("img", fig).getBoundingClientRect();
      // Stored on the unturned photo, so it stays right if the turn changes.
      const [ux, uy] = Rot.back(Math.min(1, Math.max(0, (ev.clientX - b.left) / b.width)),
        Math.min(1, Math.max(0, (ev.clientY - b.top) / b.height)), deg);
      const x = Math.round(ux * 1000) / 1000, y = Math.round(uy * 1000) / 1000;
      this.ask("person", () => this.info(), { x, y });
    };
    // Editing from here comes back here.
    $$("[data-edit]", f).forEach((b) => (b.onclick = () => this.ask(b.dataset.edit, () => this.info())));
    $$("[data-i-untag]", f).forEach((b) => (b.onclick = () => { this.label("tag", { tag: b.dataset.iUntag, on: false }); this.info(); }));
    $$("[data-i-unevent]", f).forEach((b) => (b.onclick = () => { this.label("event", { event: b.dataset.iUnevent, on: false }); this.info(); }));
    $$("[data-i-unperson]", f).forEach((b) => (b.onclick = () => { this.unperson(b.dataset.iUnperson); this.info(); }));
    $$("[data-fix]", f).forEach((b) => (b.onclick = () => {
      this.label("date", { d: b.dataset.fix });
      sheet.hidden = true;
      UI.toast("Date set to " + b.dataset.fix);
    }));
  },

  // Search from this photo: its day (or month/year when that is all that is
  // known) and any of the people in it, filled into Search and run.
  searchFrom() {
    const r = this.list[this.at];
    const d = (dateOf(r) || "").slice(0, 10);
    const people = Array.from(new Set(People.namesIn(r.h).concat(People.handIn(r.h)))).sort((a, b) => a.localeCompare(b));
    let from = "", to = "", what = "";
    const lab = Labels.get(r.h) || EMPTY_LABELS;
    const handEv = lab.event ? [lab.event] : [];
    const tags = Array.from(lab.tags).sort();
    if (d.length === 10) { from = to = d; what = "This day, " + d; }
    else if (d.length === 7) {
      from = d + "-01"; to = d + "-" + String(new Date(+d.slice(0, 4), +d.slice(5, 7), 0).getDate()).padStart(2, "0"); what = "This month, " + d;
    } else if (d.length === 4) { from = d + "-01-01"; to = d + "-12-31"; what = "This year, " + d; }
    const sheet = $("#sheet");
    sheet.innerHTML = '<form class="info"><h3>Search from this photo</h3><div class="sf-opts">' +
      (what ? '<label><input type="radio" name="day" value="day" checked> ' + esc(what) + "</label>" +
        (d.length === 10 ? '<label><input type="radio" name="day" value="every"> This day every year, ' + esc(d.slice(5)) + "</label>" : "") +
        (d.length === 10 ? '<label class="sf-around"><input type="radio" name="day" value="around"> Around this day, ± ' +
          '<select name="days">' + AROUND.map(([n, t]) => '<option value="' + n + '"' + (n === 7 ? " selected" : "") + ">" + t + "</option>").join("") +
          "</select></label>" : "") +
        '<label><input type="radio" name="day" value=""> Any date</label>' : '<p class="muted small">No date known.</p>') +
      people.map((n) => '<label><input type="checkbox" data-person="' + esc(n) + '"> With ' + esc(n) + "</label>").join("") +
      (people.length ? "" : '<p class="muted small">No people named in this photo.</p>') +
      handEv.map((n) => '<label><input type="checkbox" data-hevent="' + esc(n) + '"> In event ' + esc(n) + "</label>").join("") +
      tags.map((t) => '<label><input type="checkbox" data-stag="' + esc(t) + '"> Tagged ' + esc(t) + "</label>").join("") +
      (lab.place ? '<label><input type="checkbox" data-splace> At ' + esc(lab.place.place) + "</label>" : "") +
      (handEv.length || tags.length || lab.place ? "" : '<p class="muted small">No event, tags or place on this photo.</p>') + "</div>" +
      (r.fi >= 0 ? (() => {
        const n = Sim.counts(r);
        return '<h4>Similar to this photo</h4><div class="sf-opts">' +
          '<label><input type="radio" name="sim" value="" checked> No</label>' +
          Object.keys(SIM_BANDS).map((k) => '<label><input type="radio" name="sim" value="' + k + '"> ' +
            SIM_BANDS[k][2][0].toUpperCase() + SIM_BANDS[k][2].slice(1) + ' <span class="muted">(' + n[k].toLocaleString() + ")</span></label>").join("") +
          (Clip.ready && Clip.photoVec(r.h) ? '<label><input type="radio" name="sim" value="subject"> Same subject, by meaning ' +
            '<span class="muted">(how close: set on the results)</span></label>' : "") + "</div>";
      })() : '<p class="muted small">' + (Index.hasFp ? "No fingerprint for this photo (videos have none)." :
        "Similar photos: not yet, the photo list has no fingerprints (after the next nightly run on Pluto).") + "</p>") +
      '<p class="muted small">Replaces the current search.</p>' +
      '<div class="row"><button type="submit" class="primary">Search</button><button type="button" data-cancel>Cancel</button></div></form>';
    sheet.hidden = false;
    const f = $("form", sheet);
    $("[data-cancel]", f).onclick = () => (sheet.hidden = true);
    // Copies and moments are usually wanted from any date; by meaning, around this day.
    $$("input[name=sim]", f).forEach((b) => (b.onchange = () => {
      const pick = $("input[name=day][value='" + (b.value === "subject" ? "around" : "") + "']", f) || $("input[name=day][value='']", f);
      if (b.value && pick) pick.checked = true;
    }));
    if (f.days) f.days.onchange = () => ($("input[name=day][value=around]", f).checked = true);
    f.onsubmit = (ev) => {
      ev.preventDefault();
      const sim = f.sim ? f.sim.value : "";
      const pick = f.day ? f.day.value : "";
      const day = pick === "day", every = pick === "every";
      const who = $$("[data-person]", f).filter((b) => b.checked).map((b) => b.dataset.person);
      const evs = $$("[data-hevent]", f).filter((b) => b.checked).length;
      const tg = $$("[data-stag]", f).filter((b) => b.checked).map((b) => b.dataset.stag);
      const atPlace = !!($("[data-splace]", f) && $("[data-splace]", f).checked);
      if (!pick && !who.length && !sim && !evs && !tg.length && !atPlace) return UI.toast("Pick a date, a person, a label or similar");
      const form = $("#filters");
      form.from.value = day ? from : "";
      form.to.value = day ? to : "";
      if (sim === "subject") $("#closeness").value = $("#closeness").value || "1";
      form.place.value = atPlace ? lab.place.place : "";
      Search.extra = who.map((n) => ({ key: "people", value: n }));
      tg.forEach((t) => Search.extra.push({ key: "tags", value: t }));
      // One album filter at a time in Search: the first one picked.
      if (every) Search.extra.unshift({ key: "md", value: d.slice(5) });
      $$("[data-hevent]", f).filter((b) => b.checked).forEach((b) => Search.extra.push({ key: "event", value: b.dataset.hevent }));
      if (pick === "around") Search.setAround(d, parseInt(f.days.value, 10));
      if (sim) Search.extra.unshift({ key: "sim", value: r.h + ":" + sim });
      Search.drawChips();
      sheet.hidden = true;
      // The viewer's history entry stays below the search: back returns to this photo.
      this.photoReturn = { list: this.list, at: this.at };
      this.closeNow();
      this.show("search");
      Search.run();
    };
  },

  // The original file, saved by the browser under its own name.
  async download() {
    const r = this.list[this.at];
    UI.toast("Downloading " + r.name + "…");
    try {
      const blob = await Backend.download(r.p);
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = r.name;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(a.href), 60000);
    } catch (e) {
      UI.toast("Download failed: " + e.message);
    }
  },

  // A small form sheet for date / place / move / tag; then() runs when it closes
  // (the Info sheet reopens itself that way).
  ask(kind, then, extra) {
    const r = this.list[this.at];
    const s = Labels.get(r.h) || {};
    const sheet = $("#sheet");
    const forms = {
      tag: {
        title: "Add a tag",
        html: '<input name="v" list="dl-tags" placeholder="e.g. beach, family" autocomplete="off">',
        ok: (f) => f.v && this.label("tag", { tag: f.v.toLowerCase(), on: true }),
      },
      person: {
        title: extra ? "Who is here?" : "Who is in this photo?",
        html: '<input name="v" placeholder="Name" autocomplete="off" enterkeyhint="done"><div class="pp-sugg" id="ask-sugg"></div>' +
          '<p class="muted small">For people the face job did not find (turned away, too small, a back). ' +
          "Tags the whole photo; the same names as in People, so Search → Person finds it.</p>",
        ok: (f) => f.v && this.label("person", Object.assign({ name: f.v, on: true }, extra || {})),
      },
      face: {
        title: "Who is this face?",
        html: '<input name="v" placeholder="Name" autocomplete="off" enterkeyhint="done" value="' +
          esc(extra && s.faces ? s.faces.get(extra.n) || "" : "") + '"><div class="pp-sugg" id="ask-sugg"></div>' +
          '<p class="muted small">Names this one face, over what its group says. The face job uses these names to sort faces next time. ' +
          "Unknown person: a real face of someone you do not know; it leaves its group and counts for no one.</p>",
        ok: (f) => f.v && this.label("face", { n: extra.n, name: f.v, on: true }),
        clear: extra && ((s.faces && s.faces.has(extra.n)) || (s.unknown && s.unknown.has(extra.n)))
          ? () => this.label("face", { n: extra.n, name: "", on: false }) : null,
        // Someone real but not known: not named, and out of the group it was put in.
        alt: ["Unknown person", () => this.label("face", { n: extra.n, name: "", unknown: true, on: true })],
      },
      album: {
        title: "Add to an album",
        html: '<input name="v" list="dl-albums" placeholder="e.g. Lisbon 2024" autocomplete="off">' +
          '<p class="muted small">An album is a label like a tag, kept apart from tags.</p>',
        ok: (f) => f.v && this.label("album", { album: f.v, on: true }),
      },
      event: {
        title: s.event ? "Change the event" : "Add to an event",
        html: '<input name="v" list="dl-events" placeholder="e.g. Rio New Year 2006" autocomplete="off" value="' + esc(s.event || "") + '">' +
          '<p class="muted small">An event: one occasion (a trip, a party). A photo is in one event at most; events may share days. ' +
          "Search → Event finds it; Random → One per event samples across events.</p>",
        ok: (f) => {
          if (!f.v || f.v === s.event) return;
          this.label("event", { event: f.v, on: true });
        },
        clear: s.event ? () => this.label("event", { event: s.event, on: false }) : null,
      },
      date: {
        title: "Date taken",
        html: DateInput.html({ d: s.date, to: s.dateTo, rel: s.rel, approx: s.approx }),
        wire: (f) => DateInput.wire(f),
        ok: (vals, f) => {
          if (!vals.v) return;
          const fields = DateInput.read(f);
          if (typeof fields === "string") {
            UI.toast(fields);
            return false;
          }
          this.label("date", fields);
          if (s.baddate) this.label("baddate", { on: false });
        },
        clear: () => this.label("date", { d: "" }),
      },
      place: {
        title: "Place",
        html: PlaceInput.html(s.place),
        ok: (vals, f) => {
          const pl = PlaceInput.read(f);
          if (typeof pl === "string") {
            UI.toast(pl);
            return false;
          }
          if (!pl) return;
          this.label("place", placeFields(pl));
        },
        clear: () => this.label("place", { place: "" }),
      },
    };
    const form = forms[kind];
    this.datalists();
    sheet.innerHTML = '<form><h3>' + form.title + "</h3>" + form.html +
      '<div class="row"><button type="submit" class="primary">Save</button>' +
      (form.alt ? '<button type="button" data-alt>' + esc(form.alt[0]) + "</button>" : "") +
      (form.clear ? '<button type="button" data-clear>Clear</button>' : "") +
      '<button type="button" data-cancel>Cancel</button></div></form>';
    sheet.hidden = false;
    const f = $("form", sheet);
    if (form.wire) form.wire(f);
    $("input", f).focus();
    const done = () => (then ? then() : (sheet.hidden = true));
    const sugg = $("#ask-sugg", f);
    if (sugg) {
      const fill = () => {
        sugg.innerHTML = People.suggest($("input", f).value).map((n) => '<button type="button" data-name="' + esc(n) + '">' + esc(n) + "</button>").join("");
        $$("[data-name]", sugg).forEach((b) => (b.onclick = () => { $("input", f).value = b.dataset.name; f.requestSubmit(); }));
      };
      $("input", f).oninput = fill;
      fill();
    }
    f.onsubmit = (ev) => {
      ev.preventDefault();
      const vals = {};
      $$("input", f).forEach((i) => (vals[i.name] = i.value.trim()));
      if (form.ok(vals, f) !== false) done();
    };
    $("[data-cancel]", f).onclick = done;
    if (form.clear) $("[data-clear]", f).onclick = () => { form.clear(); done(); };
    if (form.alt) $("[data-alt]", f).onclick = () => { form.alt[1](); done(); };
  },

  datalists() {
    const opts = (arr) => arr.map((v) => '<option value="' + esc(v) + '">').join("");
    $("#dl-tags").innerHTML = opts(Labels.allTags());
    $("#dl-albums").innerHTML = opts(Labels.allAlbums());
    $("#dl-events").innerHTML = opts(Labels.allEvents().map(([v]) => v));
    $("#dl-places").innerHTML = opts(Labels.allPlaces());
    $("#dl-countries").innerHTML = opts(Labels.placeParts("country"));
    $("#dl-cities").innerHTML = opts(Labels.placeParts("city"));
    $("#dl-addrs").innerHTML = opts(Labels.placeParts("addr"));
    if (!this.folders) {
      this.folders = Array.from(new Set(Index.rows.map((r) => r.folder))).sort();
    }
    $("#dl-folders").innerHTML = opts(this.folders);
  },

  // Fills the search form's fixed lists from the index.
  filterOptions() {
    // The date pickers run from the first photo to the last.
    // A date known only to the year or month counts from its first day to its last.
    const days = Index.rows.map((r) => r.d).filter(Boolean).map((d) => d.slice(0, 10)).sort();
    if (days.length) {
      const first = (days[0] + "-01-01").slice(0, 10);
      const end = days[days.length - 1];
      const last = end.length >= 10 ? end : end.length === 7 ? end + "-31" : end + "-12-31";
      ["from", "to"].forEach((n) => {
        const el = $('#filters [name="' + n + '"]');
        el.min = first;
        el.max = last;
      });
    }
    this.tagOptions();
  },

  // Tags and albums change with labels: re-draw the rows' lists (unless one
  // is being chosen right now).
  tagOptions() {
    if (!$("#addf-value").childElementCount) Search.drawChips();
  },

  restoreFilters() {
    let f = null;
    try { f = JSON.parse(lsGet("photos_filters") || "null"); } catch (e) { f = null; }
    if (!f) return;
    Search.restore(f);
  },

  // Today: the photos of this day from every earlier year, one per draw, the years
  // taking turns (v122): each draw is the next year, and within a year the next of
  // its photos, so every year comes up as often however many photos it has. A
  // year with few photos starts them again while bigger years go on; a round ends
  // when every photo was shown. Random order off: years oldest first, photos by
  // time; on: years and photos shuffled, fixed for the day (a new shuffle each round).
  // Each mode keeps its own place. A draw is opening the app or tapping Today
  // (advance true or undefined); advance=false re-draws the photo shown (after
  // a photo is marked to delete) if it is still there. Below it, one photo
  // from each year on this day, the shown one marked.
  async today(advance) {
    const t = todayString();
    const byYear = Daily.years(t);
    if (!byYear.size) return this.todayFallback(t);
    if (this.dayKey !== t) {
      this.dayKey = t;
      this.dayPick = new Map();
    }
    const rnd = lsGet("todayRandom") === "1";
    const all = [];
    byYear.forEach((rows) => rows.forEach((x) => all.push(x)));
    const key = rnd ? "todayYears" : "todayYearsSeq";
    let cur = {};
    try { cur = JSON.parse(lsGet(key) || "{}"); } catch (e) { cur = {}; }
    if (cur.t !== t) cur = { t, e: 0, i: -1, p: null };
    // Draw n is year n % Y, and that year's photo number floor(n / Y) (from the start
    // again once its photos run out); a round is Y times the biggest year's count.
    // The varying part first: FNV mixes a change at the end of a string poorly ("2020".."2026" kept their order).
    const shuffle = (rows, salt) => rows.slice().sort((x, z) => hashString(x + "#" + salt) - hashString(z + "#" + salt));
    const roundOf = (e) => {
      const ys = rnd ? shuffle(Array.from(byYear.keys()), t + "#" + e + "y") : Array.from(byYear.keys()).sort();
      const per = ys.map((y) => {
        const rows = byYear.get(y);
        return rnd ? rows.slice().sort((x, z) => hashString(x.p + "#" + t + "#" + e) - hashString(z.p + "#" + t + "#" + e))
          : rows.slice().sort((x, z) => (dateOf(x) + x.p < dateOf(z) + z.p ? -1 : 1));
      });
      return { ys, per, n: ys.length * Math.max.apply(null, per.map((rows) => rows.length)) };
    };
    let round = roundOf(cur.e);
    const at = (n) => { const k = n % round.ys.length, rows = round.per[k]; return rows[Math.floor(n / round.ys.length) % rows.length]; };
    let i = cur.i;
    // advance=false: the same draw again, if its photo is still the one there.
    if (!(advance === false && i >= 0 && i < round.n && at(i).p === cur.p)) {
      i += 1;
      if (i >= round.n) { cur.e += 1; i = 0; round = roundOf(cur.e); }
    }
    const r = at(i);
    cur.i = i;
    cur.p = r.p;
    lsSet(key, JSON.stringify(cur));
    const yRows = round.per[i % round.ys.length];
    const pos = "showing photo " + (Math.floor(i / round.ys.length) % yRows.length + 1) + " · year " + (i % round.ys.length + 1) + " of " + round.ys.length +
      (rnd ? " in random order" : " (oldest first)") + (round.ys.length > 1 ? ", tap ↻ for the next year" : all.length > 1 ? ", tap ↻ for the next" : "");
    const year = dateOf(r).slice(0, 4);
    this.dayPick.set(year, r);
    // Each other year shows the photo it last showed today, unless that one is gone.
    const pickOf = (y) => {
      const rows = byYear.get(y);
      let x = this.dayPick.get(y);
      if (!x || !rows.includes(x)) {
        x = rows[hashString(t + y + rows.length) % rows.length];
        this.dayPick.set(y, x);
      }
      return x;
    };
    const d = dateOf(r);
    const ago = parseInt(t, 10) - parseInt(year, 10);
    const box = $("#daily");
    box.innerHTML = "<h2>" + esc("On this day, " + year + " (" + ago + (ago === 1 ? " year" : " years") + " ago)") + "</h2>" +
      '<button class="daily-photo"><img alt=""><span class="photo-wait">' + Loader.svg(Loader.CARDS.length - 1) +
      '<span class="ldr-text">Loading the photo…</span></span></button>' +
      '<div class="muted">' + esc(d) + " · " + esc(byYear.get(year).length + " from this year") +
      " · " + esc(pos) +
      '</div><div class="daily-bar"><label class="switch"><input type="checkbox" id="daily-random"' + (rnd ? " checked" : "") +
      '><span class="track"></span>Random order</label>' +
      '<button id="daily-next" title="Next photo" aria-label="Next photo">↻</button></div>';
    $("#daily-random", box).onchange = (ev) => { lsSet("todayRandom", ev.target.checked ? "1" : "0"); this.today(false); };
    $("#daily-next", box).onclick = () => this.today(true);
    await this.dailyPhoto(box, r);
    // One photo from every year on this day, oldest first; the one above is marked.
    const strip = $("#daily-more");
    strip.innerHTML = "";
    const strip_ = Array.from(byYear.keys()).sort().map(pickOf);
    this.todayRows = strip_;
    if (strip_.length < 2) return;
    strip.innerHTML = "<h3>" + esc("Every year on this day (" + strip_.length + ")") + "</h3>";
    const g = document.createElement("div");
    g.className = "strip";
    strip_.forEach((x, i) => {
      const tile = document.createElement("button");
      tile.className = "tile" + (x === r ? " current" : "");
      tile.innerHTML = '<img alt=""><span class="badge yr">' + esc(dateOf(x).slice(0, 4)) + "</span>";
      tile.onclick = () => this.open(i, strip_);
      g.appendChild(tile);
      Thumbs.want($("img", tile), x);
    });
    strip.appendChild(g);
  },

  // Today's photo into its button: the loading stack until it is in; on a
  // failure, the reason, and a tap tries again (else a tap opens the photo).
  async dailyPhoto(box, r) {
    const img = $("img", box);
    const wait = $(".photo-wait", box);
    img.onload = () => { wait.hidden = true; };
    let failed = false;
    try {
      const url = (await Backend.thumbs([r.p], "w1024h768"))[r.p];
      if (url) img.src = await Rot.src(url, Rot.of(r.h), r.p + "@w1024h768");
      else $(".ldr-text", wait).textContent = "No preview for this file: tap to open it";
    } catch (e) {
      failed = true;
      $(".ldr", wait).style.display = "none";
      $(".ldr-text", wait).textContent = "Could not load the photo (" + friendlyError(e) + "). Tap to try again.";
    }
    $(".daily-photo", box).onclick = () => (failed ? this.today(false) : this.open(0, [r]));
  },

  // No photo on this day in any year: a favourite, a place or a year instead.
  async todayFallback(t) {
    const pick = Daily.pick(t);
    this.todayRows = pick ? [pick.row] : [];
    const box = $("#daily");
    $("#daily-more").innerHTML = "";
    if (!pick) {
      box.innerHTML = '<p class="muted">No photos yet.</p>';
      return;
    }
    const r = pick.row;
    const d = dateOf(r);
    let caption = pick.cat.title;
    if (pick.cat.key === "day") {
      const ago = parseInt(t, 10) - parseInt(d, 10);
      caption = "On this day, " + d.slice(0, 4) + " (" + ago + (ago === 1 ? " year" : " years") + " ago)";
    }
    box.innerHTML = '<h2>' + esc(caption) + '</h2>' + '<button class="daily-photo"><img alt=""><span class="photo-wait">' + Loader.svg(Loader.CARDS.length - 1) +
      '<span class="ldr-text">Loading the photo…</span></span></button>' +
      '<div class="muted">' + esc(d || "Date unknown") + "</div>";
    await this.dailyPhoto(box, r);
  },

  settings() {
    const box = $("#settings-body");
    const linked = (a) => (a.isLinked() ? "connected" : "not connected");
    let n = 0;
    for (const s of Labels.state.values()) if (s.fav || s.del || s.tags.size || s.event || s.people.size || s.date || s.place || s.move) n++;
    const row = (k, v, extra) => '<div class="srow' + (extra || "") + '"><span class="k">' + k + '</span><span class="v">' + v + "</span></div>";
    const group = (title, rows) => '<div class="sgroup"><h3>' + esc(title) + '</h3><div class="scard">' + rows + "</div></div>";
    const saved = Labels.syncError && !Labels.stuck()
      ? row("Saving<small>" + esc(Labels.syncError) + ": trying again soon; kept on this phone meanwhile</small>", "waiting")
      : Labels.syncError
      ? row("Saving<small>" + esc(Labels.syncError) + ": trying again; kept on this phone meanwhile</small>", "not saved yet", " warn")
      : row("Saving", Labels.dirty ? "waiting to save" : Labels.lastSync ? "saved " + esc(Labels.lastSync.toLocaleTimeString()) : "saved");
    box.innerHTML =
      group("You", row("Name<small>Saved with every label you add</small>", '<button id="s-name">' + esc(Labels.user || "Set") + "</button>")) +
      group("Library", row("Photos", Index.rows.length.toLocaleString()) + row("List built", esc(String(Index.built).replace("T", " ").slice(0, 16)))) +
      group("Labels",
        row("Labelled photos", n.toLocaleString()) +
        row("Changes from this phone", Labels.own.length.toLocaleString()) +
        row("Other phones", String(Object.keys(Labels.others).length)) +
        saved +
        row("Sync now", '<button id="s-sync">Sync</button>') +
        row("All labels as a file", '<button id="s-export">Download</button>')) +
      group("App", row("Version " + esc(CONFIG.APP_VERSION), '<button id="s-update">Check for update</button>') +
        row("Data fields<small>What the app knows about each photo, and where it is kept</small>", '<button id="s-fields">Show</button>')) +
      (Backend.mock
        ? group("Dropbox", row('<span class="warn">Mock mode</span><small>Test data from the dev server, not Dropbox</small>', ""))
        : group("Dropbox",
          row("Photos<small>Read only</small>", linked(Auth.viewer)) +
          row("Labels", linked(Auth.labels)) +
          row("Connection", '<button id="s-dropbox">Manage…</button>')));
    $("#s-update").onclick = () => (Update.version ? Update.apply() : Update.check(true));
    Update.check(false);
    $("#s-name").onclick = () => askName(true);
    $("#s-sync").onclick = () => syncNow(true);
    $("#s-export").onclick = () => {
      let all = Labels.own;
      for (const k in Labels.others) all = all.concat(Labels.others[k]);
      const blob = new Blob([all.sort(byTime).map((e) => JSON.stringify(e)).join("\n") + "\n"], { type: "application/json" });
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = "photo-labels-" + todayString() + ".jsonl";
      a.click();
    };
    $("#s-fields").onclick = () => this.fieldsSheet();
    const man = $("#s-dropbox");
    if (man) man.onclick = () => this.dropboxSheet();
  },

  // ⚙ → Data fields: every field of the photo list and of a label event, and where each lives.
  fieldsSheet() {
    const dl = (pairs) => '<dl class="fields">' + pairs.map(([k, v]) => "<dt>" + esc(k) + "</dt><dd>" + esc(v) + "</dd>").join("") + "</dl>";
    const sheet = $("#sheet");
    sheet.innerHTML = '<form class="info"><h3>Data fields</h3>' +
      '<p class="muted small">Three kinds of data: the photo list (made by the nightly job, read only), the labels (made here, one log per phone) ' +
      "and the machine files (duplicates, faces, meaning search; made on Pluto). Nothing here changes a photo file.</p>" +
      "<h4>1. Photo list</h4>" +
      '<p class="small">Dropbox <code>' + esc(CONFIG.INDEX_PATH) + "</code> (gzipped JSON <code>{v, built, cols, rows}</code>, one row per photo), " +
      "built by <code>imgrepo/app_index.py</code>; this phone keeps a copy in IndexedDB until it changes. Now " +
      Index.rows.length.toLocaleString() + " rows, built " + esc(String(Index.built).replace("T", " ").slice(0, 16)) + ".</p>" +
      dl([
        ["p", "Dropbox path"], ["h", "content hash (the photo's id everywhere)"], ["s", "size in bytes"],
        ["d", "date shown: YYYY-MM-DD HH:MM, YYYY-MM-DD, YYYY-MM, YYYY or empty"],
        ["ds", "where d came from: exif, video, name, folder, none"], ["k", "photo or video"],
        ["pat", "file-name pattern"], ["dev", "device or app that named the file"], ["al", "album (undated folders only)"],
        ["ex", "embedded date (EXIF / video), even if not trusted"], ["exs", "what the date check made of it (exif, suspicious, …)"],
        ["exr", "why it was suspicious"], ["cam", "camera make and model"], ["nd", "date in the file name"],
        ["cm", "file's modified time in Dropbox"], ["op", "where the file lived before filing (_manifest.json)"],
        ["osrc", "how its folder date was found then"], ["fp", "64-bit picture fingerprint (dHash), similar search"],
      ]) +
      "<h4>2. Labels</h4>" +
      '<p class="small">Append-only logs, one per phone (or computer): <code>/Apps/photo-labeler' + esc(CONFIG.EVENTS_DIR) + "/&lt;device&gt;.jsonl</code>, " +
      "one JSON event per line; this phone also keeps its own in localStorage and the others' in IndexedDB. " +
      "All logs are replayed in time order, the last event wins. Backed up nightly to git (<code>data/events/</code>). " +
      "This phone: " + Labels.own.length.toLocaleString() + " events, " + Object.keys(Labels.others).length + " other logs.</p>" +
      dl([
        ["id", "device + time + random"], ["t", "when (ISO time)"], ["by", "the name set in ⚙ (or rule:<name> from the computer)"],
        ["h, p", "the photo's hash and path (empty for person and review events)"], ["op", "the kind of change, below"],
      ]) +
      '<p class="small">Each op and its own fields:</p>' +
      dl([
        ["fav", "on: ♥"], ["del", "on: 🗑 (a label only, nothing deleted)"], ["baddate", "on: 🕓? date looks wrong"],
        ["tag", "tag, on"], ["event", "event, on (one event per photo)"], ["album", "album, on: no longer made (D41, albums became events)"],
        ["person", "name, on, x, y (spot 0-1, optional)"], ["face", "n (face number), name or unknown, on"],
        ["ptag", "name, tag, on: a tag on a person"],
        ["date", "d, to (range) or rel (after / before), approx: a date given by hand"],
        ["place", "country, city, addr, lat, lon (each optional) + place (the same as one line)"],
        ["rot", "deg: 0, 90, 180, 270 to show upright"], ["seq", "line, pos: place on a hand-made timeline"],
        ["dup", "of, on: this is a copy of that photo"], ["move", "to: a folder wish (nothing is moved)"],
        ["review", "ref, verdict (keep, merge, open, …), anchor, to: an answer to a machine claim"],
      ]) +
      "<h4>3. Machine files</h4>" +
      '<p class="small">In the labels app folder, made on Pluto, read only here; without them the screen that uses them is empty.</p>' +
      dl([
        [CONFIG.ML_PATH, "duplicate claims (imgrepo/dups.py): Tasks → Duplicates"],
        [CONFIG.FACES_PATH, "face clusters {clusters: [{id, faces: [[hash, n, x, y, w, h, size]]}], loose} (faces_cluster.py): People"],
        [CONFIG.CLIP_META_PATH + " + .bin", "CLIP vectors (int8) and their hashes (clip.py): search by meaning"],
      ]) +
      "<h4>4. On this phone only</h4>" +
      '<p class="small">Settings and the bag (localStorage <code>photos_*</code>), the thumbnails (IndexedDB). Not synced.</p>' +
      '<div class="row"><button type="button" data-cancel>Close</button></div></form>';
    sheet.hidden = false;
    $("[data-cancel]", sheet).onclick = () => (sheet.hidden = true);
  },

  // Disconnect lives here, a screen away from the settings, so it is not hit by
  // accident: the first tap only explains (toast), a second within a few
  // seconds disconnects. Labels waiting to be saved are saved first.
  dropboxSheet() {
    const sheet = $("#sheet");
    sheet.innerHTML = '<form class="info"><h3>Dropbox connection</h3>' +
      '<p class="muted small">This phone reads the photos (read only) and saves its labels in Dropbox. ' +
      "Disconnecting removes the access from this phone only: nothing in Dropbox is changed or deleted. " +
      "To use the app again you sign in to Dropbox again (both connections).</p>" +
      '<div class="row"><button type="button" id="s-disconnect" class="danger">Disconnect this phone</button>' +
      '<button type="button" data-cancel>Close</button></div></form>';
    sheet.hidden = false;
    $("[data-cancel]", sheet).onclick = () => (sheet.hidden = true);
    let armed = 0;
    $("#s-disconnect").onclick = async (ev) => {
      if (Date.now() - armed > 5000) {
        armed = Date.now();
        ev.target.textContent = "Tap again to disconnect";
        UI.toast("Disconnect: this phone stops showing photos and saving labels until you sign in to Dropbox again. Nothing in Dropbox is lost. Tap again to go ahead.");
        setTimeout(() => { if (Date.now() - armed >= 5000) ev.target.textContent = "Disconnect this phone"; }, 5100);
        return;
      }
      if (Labels.dirty) {
        try { await Labels.push(); } catch (e) { return UI.toast("Labels not saved yet (" + e.message + "): not disconnecting"); }
      }
      Auth.viewer.unlink();
      Auth.labels.unlink();
      location.reload();
    };
  },
};

// -- zoom in the viewer ---------------------------------------------------------
//
// Pinch to zoom (up to 6x), drag to move the zoomed photo any way, double tap
// to zoom in at that point or back out. Not zoomed, a sideways swipe moves to
// the next photo as before. The photo never leaves the screen: it is held so
// an edge stops at the screen's edge.

const Zoom = {
  s: 1, x: 0, y: 0,
  img() { return $("#v-media img"); },
  reset() { this.s = 1; this.x = 0; this.y = 0; this.apply(); },
  // Keep the photo covering what it can of the screen.
  clamp() {
    const img = this.img(), box = $("#v-media");
    if (!img) return;
    const ox = Math.max(0, (img.offsetWidth * this.s - box.clientWidth) / 2);
    const oy = Math.max(0, (img.offsetHeight * this.s - box.clientHeight) / 2);
    this.x = Math.max(-ox, Math.min(ox, this.x));
    this.y = Math.max(-oy, Math.min(oy, this.y));
  },
  apply() {
    const img = this.img();
    if (img) img.style.transform = this.s === 1 ? "" : "translate(" + this.x + "px," + this.y + "px) scale(" + this.s + ")";
  },
  // A point on screen, relative to the middle of the viewer (where the photo's middle rests).
  rel(t) {
    const r = $("#v-media").getBoundingClientRect();
    return { x: t.clientX - r.left - r.width / 2, y: t.clientY - r.top - r.height / 2 };
  },
  // Zoom to scale s keeping the photo point under screen point m still (from the state at start: s0, x0, y0, m0).
  zoomAt(s, m, st) {
    this.s = Math.max(1, Math.min(6, s));
    this.x = m.x - (st.m.x - st.x) * this.s / st.s;
    this.y = m.y - (st.m.y - st.y) * this.s / st.s;
    if (this.s === 1) { this.x = 0; this.y = 0; }
    this.clamp();
    this.apply();
  },
  wire(media) {
    let st = null, lastTap = 0;
    const mid = (a, b) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
    const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
    const begin = (e) => {
      const ts = Array.from(e.touches).map((t) => this.rel(t));
      if (ts.length >= 2) st = { mode: "pinch", d: dist(ts[0], ts[1]), m: mid(ts[0], ts[1]), s: this.s, x: this.x, y: this.y };
      else if (ts.length === 1) st = { mode: this.s > 1 ? "pan" : "swipe", m: ts[0], p: ts[0], s: this.s, x: this.x, y: this.y, moved: false };
      else st = null;
    };
    media.addEventListener("touchstart", (e) => {
      if (!this.img()) { st = null; return; }
      begin(e);
    }, { passive: true });
    media.addEventListener("touchmove", (e) => {
      if (!st || !this.img()) return;
      e.preventDefault();
      const ts = Array.from(e.touches).map((t) => this.rel(t));
      if (st.mode === "pinch" && ts.length >= 2) {
        this.zoomAt(st.s * dist(ts[0], ts[1]) / st.d, mid(ts[0], ts[1]), st);
      } else if (ts.length === 1) {
        st.p = ts[0];
        if (Math.hypot(ts[0].x - st.m.x, ts[0].y - st.m.y) > 10) st.moved = true;
        if (st.mode === "pan") {
          this.x = st.x + ts[0].x - st.m.x;
          this.y = st.y + ts[0].y - st.m.y;
          this.clamp();
          this.apply();
        }
      }
    }, { passive: false });
    media.addEventListener("touchend", (e) => {
      if (!st) return;
      const was = st;
      if (e.touches.length) { begin(e); return; } // a finger lifted mid pinch: go on with the other
      st = null;
      if (was.mode === "swipe" && was.moved) {
        const dx = was.p.x - was.m.x;
        if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(was.p.y - was.m.y)) UI.step(dx < 0 ? 1 : -1);
        return;
      }
      if (was.mode === "pinch" || was.moved) return;
      // A tap: two within 300 ms zoom in at that point, or back out.
      const now = Date.now();
      if (now - lastTap < 300) {
        lastTap = 0;
        if (this.s > 1) this.reset();
        else this.zoomAt(2.5, was.m, { s: 1, x: 0, y: 0, m: was.m });
      } else {
        lastTap = now;
      }
    });
  },
};

function askName(force) {
  if (Labels.user && !force) return;
  const sheet = $("#sheet");
  sheet.innerHTML = '<form><h3>Who is using this phone?</h3><input name="v" placeholder="Your name" value="' +
    esc(Labels.user || "") + '" autocomplete="off"><p class="muted small">Saved with every label you add.</p>' +
    '<div class="row"><button type="submit" class="primary">OK</button></div></form>';
  sheet.hidden = false;
  const f = $("form", sheet);
  $("input", f).focus();
  f.onsubmit = (ev) => {
    ev.preventDefault();
    const v = $("input", f).value.trim();
    if (!v) return;
    Labels.user = v;
    lsSet("photos_user", v);
    sheet.hidden = true;
    if ($("#view-settings").hidden === false) UI.settings();
  };
}

// -- the Dates task: photos marked 🕓?, one at a time ------------------------------
//
// The answer is as much as the person knows: a year, a month, a day; "about"; or a
// range ("between 2006 and 2007-03"). Help on the card: the evidence behind the date
// shown, and the nearest photos from the same camera in its file numbering (a camera
// numbers its photos in order, so a dated neighbour brackets this one).
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const Dates = {
  at: 0,
  last: null, // the last answer saved: {d, to, approx}, offered as "Same as last"
  undo: null, // the last photo answered: {r, before}

  queue() {
    const q = Index.rows.filter((r) => {
      const s = Labels.get(r.h);
      return s && s.baddate && !s.del;
    });
    if (this.random()) {
      const seed = taskSeed("photos_dt_seed");
      return q.sort((a, b) => hashString(seed + a.h) - hashString(seed + b.h));
    }
    const n = new Map();
    q.forEach((r) => n.set(r.folder, (n.get(r.folder) || 0) + 1));
    return q.sort((a, b) => n.get(b.folder) - n.get(a.folder) || a.folder.localeCompare(b.folder) || a.name.localeCompare(b.name, undefined, { numeric: true }));
  },
  // Off by default: folders with the most 🕓? photos first, by name in each (a series side by side).
  random() { return lsGet("photos_dt_random") === "1"; },

  // "IMGP0349.JPG" -> ["IMGP", 349]; names without a number give null.
  numbered(name) {
    const m = name.match(/^(.*?)(\d{3,})\D*$/);
    return m ? [m[1].toLowerCase(), parseInt(m[2], 10)] : null;
  },

  // Up to 3 dated photos on each side, same camera and same name pattern, by file number.
  neighbours(r) {
    const me = this.numbered(r.name);
    if (!me || !r.cam) return [];
    const near = [];
    for (const x of Index.rows) {
      if (x === r || x.cam !== r.cam) continue;
      const s = Labels.get(x.h);
      if (s && s.baddate) continue; // its date is the question too
      const k = this.numbered(x.name);
      if (!k || k[0] !== me[0] || Math.abs(k[1] - me[1]) > 400) continue;
      const d = dateText(s) || dateOf(x);
      if (d) near.push({ x, n: k[1], d, hand: !!(s && s.date) });
    }
    const before = near.filter((o) => o.n < me[1]).sort((a, b) => b.n - a.n).slice(0, 3).reverse();
    const after = near.filter((o) => o.n > me[1]).sort((a, b) => a.n - b.n).slice(0, 3);
    return before.concat([{ me: true, n: me[1] }], after);
  },

  render() {
    const q = this.queue();
    this.at = Math.max(0, Math.min(this.at, q.length - 1));
    const body = $("#dates-body");
    let html = '<button class="rv-back" id="dt-back">‹ Tasks</button><h2 style="margin:0 0 8px">Dates</h2>' +
      '<div class="resultbar"><span class="muted">' + (q.length ? (this.at + 1) + " of " + q.length : "none") + "</span>" +
      '<label class="switch small spacer-left"><input type="checkbox" id="dt-random"' + (this.random() ? " checked" : "") + '><span class="track"></span>Random</label>' +
      (this.undo ? '<button id="dt-undo">↶ Undo last</button>' : "") + "</div>";
    if (!q.length) {
      body.innerHTML = html + '<p class="muted">No photo is marked 🕓?. Mark one with the clock button in the photo view.</p>';
      return this.wire(null);
    }
    const r = q[this.at];
    const s = Labels.get(r.h) || EMPTY_LABELS;
    const ev = [
      ["Shown", (dateText(s) || dateOf(r) || "unknown") + (s.date ? " (set by hand)" : "")],
      ["Folder", r.folder],
      ["Camera", r.cam],
      ["Camera date", r.ex ? r.ex + (r.exs === "suspicious" ? " (not trusted)" : "") : ""],
      ["File-name date", r.nd],
      ["File date", r.cm ? r.cm + " (often the copy date)" : ""],
    ].filter(([, v]) => v);
    const nb = this.neighbours(r);
    const opt = (v, t, sel) => '<option value="' + v + '"' + (sel ? " selected" : "") + ">" + t + "</option>";
    const cur = s.date ? s.date.split(/[- ]/) : [];
    const curTo = s.dateTo ? s.dateTo.split("-") : [];
    html += '<div class="dt-card">' +
      '<button class="tile dt-photo" id="dt-open" aria-label="Open the photo"><img alt=""></button>' +
      '<div class="dt-side"><div class="small rv-path muted">' + esc(r.name) + "</div>" +
      "<dl class=\"dt-ev\">" + ev.map(([k, v]) => "<dt>" + esc(k) + "</dt><dd>" + esc(v) + "</dd>").join("") + "</dl>" +
      (nb.length > 1 ? '<div class="small muted">Same camera, by file number (tap to use its date):</div><div class="dt-nb">' +
        nb.map((o) => o.me ? '<span class="chip dt-me">this one</span>'
          : '<button type="button" class="chip" data-nb="' + esc(o.d.replace(/^about /, "").split(" – ")[0].slice(0, 10)) + '">' +
            esc(o.x.name.replace(/\.\w+$/, "")) + " · " + esc(o.d.slice(0, 16)) + (o.hand ? " ✎" : "") + "</button>").join("") + "</div>" : "") +
      "</div></div>" +
      '<form id="dt-form" class="dt-form">' +
      '<div class="dt-row"><input name="y" inputmode="numeric" maxlength="4" placeholder="Year" value="' + esc(cur[0] || "") + '">' +
      '<select name="m">' + opt("", "Month?", !cur[1]) + MONTHS.map((t, i) => opt(String(i + 1).padStart(2, "0"), t, cur[1] === String(i + 1).padStart(2, "0"))).join("") + "</select>" +
      '<select name="d">' + opt("", "Day?", !cur[2]) + Array.from({ length: 31 }, (_, i) => opt(String(i + 1).padStart(2, "0"), String(i + 1), cur[2] === String(i + 1).padStart(2, "0"))).join("") + "</select></div>" +
      '<div class="dt-row"><label class="check"><input type="checkbox" name="approx"' + (s.approx ? " checked" : "") + "> About (≈)</label>" +
      '<select name="rel">' + opt("", "On / in", !s.dateTo && !s.rel) + opt("range", "Until…", !!s.dateTo) +
      opt("after", "After (later than)", s.rel === "after") + opt("before", "Before (earlier than)", s.rel === "before") + "</select></div>" +
      '<div class="dt-row" id="dt-to"' + (s.dateTo ? "" : " hidden") + '><span class="muted">until</span>' +
      '<input name="y2" inputmode="numeric" maxlength="4" placeholder="Year" value="' + esc(curTo[0] || "") + '">' +
      '<select name="m2">' + opt("", "Month?", !curTo[1]) + MONTHS.map((t, i) => opt(String(i + 1).padStart(2, "0"), t, curTo[1] === String(i + 1).padStart(2, "0"))).join("") + "</select></div>" +
      '<div class="dt-row"><button type="submit" class="primary">Save</button>' +
      (this.last ? '<button type="button" id="dt-same">Same as last: ' + esc(dateText({ date: this.last.d, dateTo: this.last.to, rel: this.last.rel, approx: this.last.approx })) + "</button>" : "") + "</div>" +
      '<div class="dt-row"><button type="button" id="dt-prev"' + (this.at ? "" : " disabled") + '>‹ Previous</button>' +
      '<button type="button" id="dt-skip">Skip ›</button>' +
      '<button type="button" id="dt-right" title="Remove 🕓?: the date shown is right">Date is right</button></div>' +
      '<p class="muted small">Give only what you know: a year alone, a year and month, or a day. “About”, “Until”, “After” and “Before” say how sure you are. Saving removes 🕓?.</p>' +
      "</form>";
    body.innerHTML = html;
    Thumbs.want($("#dt-open img"), r, "w640h480");
    this.wire(r);
  },

  // The form as a date label, or a message saying what is wrong.
  read(f) {
    const y = f.y.value.trim(), m = f.m.value, d = f.d.value;
    if (!/^(18|19|20)\d\d$/.test(y)) return "Give at least the year (4 digits)";
    if (d && !m) return "A day needs its month";
    const out = { d: y + (m ? "-" + m + (d ? "-" + d : "") : "") };
    if (f.approx.checked) out.approx = true;
    if (f.rel.value === "after" || f.rel.value === "before") out.rel = f.rel.value;
    if (f.rel.value === "range") {
      const y2 = f.y2.value.trim(), m2 = f.m2.value;
      if (!/^(18|19|20)\d\d$/.test(y2)) return "“Until” needs a year";
      out.to = y2 + (m2 ? "-" + m2 : "");
      if (out.to < out.d.slice(0, out.to.length)) return "“Until” is before the start";
    }
    return out;
  },

  save(r, label) {
    const s = Labels.get(r.h) || EMPTY_LABELS;
    this.undo = { r, before: { fields: dateFields(s), baddate: s.baddate } };
    Labels.add(r, "date", label);
    if (s.baddate) Labels.add(r, "baddate", { on: false });
    this.last = label;
    this.render(); // the photo leaves the queue; the next one takes its place
    Review.badge();
  },

  wire(r) {
    $("#dt-back").onclick = () => UI.show("label");
    $("#dt-random").onchange = (ev) => {
      lsSet("photos_dt_random", ev.target.checked ? "1" : "0");
      if (ev.target.checked) taskSeed("photos_dt_seed", true);
      this.at = 0;
      this.render();
    };
    if ($("#dt-undo")) $("#dt-undo").onclick = () => {
      const u = this.undo;
      this.undo = null;
      const b = u.before;
      Labels.add(u.r, "date", b.fields);
      if (b.baddate) Labels.add(u.r, "baddate", { on: true });
      const i = this.queue().findIndex((x) => x.h === u.r.h);
      if (i >= 0) this.at = i;
      this.render();
      Review.badge();
    };
    if (!r) return;
    const f = $("#dt-form");
    $("#dt-open").onclick = () => UI.open(this.at, this.queue());
    f.rel.onchange = () => ($("#dt-to").hidden = f.rel.value !== "range");
    $$("[data-nb]").forEach((b) => (b.onclick = () => {
      const [y, m, d] = b.dataset.nb.split("-");
      f.y.value = y || "";
      f.m.value = m || "";
      f.d.value = d || "";
    }));
    f.onsubmit = (ev) => {
      ev.preventDefault();
      const label = this.read(f);
      if (typeof label === "string") return UI.toast(label);
      this.save(r, label);
    };
    if ($("#dt-same")) $("#dt-same").onclick = () => this.save(r, Object.assign({}, this.last));
    $("#dt-prev").onclick = () => { this.at--; this.render(); };
    $("#dt-skip").onclick = () => { this.at = (this.at + 1) % this.queue().length; this.render(); };
    $("#dt-right").onclick = () => {
      const s = Labels.get(r.h) || EMPTY_LABELS;
      this.undo = { r, before: { fields: dateFields(s), baddate: true } };
      Labels.add(r, "baddate", { on: false });
      this.render();
      Review.badge();
    };
  },
};

// -- face clusters and the People task -------------------------------------------
//
// A cluster is a machine claim (imgrepo/faces_cluster.py, by auto_face_v1):
// "these faces are one person". A person answers it with a "review" event,
// ref "face:<cluster id>": verdict person (with a name and the faces that are
// not that person), mixed (several people) or not_face. The cluster id is a
// hash of its members, so it changes when clusters are rebuilt; the answer
// also keeps the cluster's best face (anchor), and a rebuilt cluster with the
// same best face counts as answered. Labels only: no photo is tagged, moved
// or hidden by an answer.

const FACE_VERDICTS = { person: "Named", mixed: "Several people", not_face: "Not faces", unknown: "Unknown people" };
const FACE_PAGE = 30;
// Faces filter cuts, on People.faceSize: a face box this share of the photo across.
// At 0.1: about 10k of the 16.6k photos with a grouped face; at 0.2 about 5k (2026-12-03).
const FACE_FORE = 0.1, FACE_CLOSE = 0.2;

const People = {
  list: [],
  by: "",
  tab: "open",
  at: 0,
  queue: [],
  shown: FACE_PAGE,
  wrong: new Set(),
  last: null,

  async load() {
    let rev = null;
    try {
      rev = await Backend.facesRev();
    } catch (e) { /* offline: the saved copy */ }
    const cached = await Store.get("kv", "faces");
    let bytes;
    if (cached && (rev === null || cached.rev === rev)) {
      bytes = cached.bytes;
    } else if (rev === null) {
      return;
    } else {
      bytes = await Backend.facesBytes();
      await Store.put("kv", "faces", { rev, bytes });
    }
    const text = await new Response(new Blob([bytes]).stream()
      .pipeThrough(new DecompressionStream("gzip"))).text();
    const data = JSON.parse(text);
    this.by = data.by || "";
    this.list = data.clusters || [];
    // v2: the faces in no group (alone, or too small for grouping), same rows.
    this.loose = data.loose || [];
  },
  // A name given to this one face in Details (op face), or "".
  faceName(f) {
    const s = Labels.get(f[0]);
    return (s && s.faces && s.faces.get(f[1])) || "";
  },
  // hash -> size of the largest face, as the square root of its share of the
  // photo (0.1 = a face box a tenth of the photo across). Faces whose group was
  // answered "not faces" do not count, nor do faces named "not a face".
  faceSize() {
    if (this._fs && this._fsList === this.list && this._fsN === Labels.applied) return this._fs;
    const m = new Map();
    for (const [h, arr] of this.byPhoto()) {
      let best = 0;
      for (const [c, f] of arr) {
        const rv = c && this.answer(c);
        if (rv && rv.verdict === "not_face" && !this.faceName(f)) continue;
        best = Math.max(best, Math.sqrt(f[4] * f[5]));
      }
      if (best) m.set(h, best);
    }
    this._fs = m; this._fsList = this.list; this._fsN = Labels.applied;
    return m;
  },

  key(f) { return f[0] + ":" + f[1]; },
  // A face marked "unknown person" (D37).
  isUnknown(f) {
    const s = Labels.get(f[0]);
    return !!(s && s.unknown && s.unknown.has(f[1]));
  },
  // The faces still worth showing: photo in the list and not marked to delete.
  faces(c) {
    return c.faces.filter((f) => {
      const r = Index.byHash.get(f[0]);
      return r && !(Labels.get(f[0]) || {}).del && !this.isUnknown(f);
    });
  },
  answer(c) {
    const r = Labels.reviews.get("face:" + c.id);
    if (r) return r;
    if (!this.anchors) {
      this.anchors = new Map();
      for (const [ref, e] of Labels.reviews) if (ref.startsWith("face:") && e.anchor) this.anchors.set(e.anchor, e);
    }
    return this.anchors.get(this.key(c.faces[0])) || null;
  },
  isOpen(c) {
    const r = this.answer(c);
    return !r || r.verdict === "open";
  },
  openCount() {
    this.anchors = null;
    return this.list.filter((c) => this.isOpen(c) && this.faces(c).length >= 3).length;
  },
  // A name merged into another (event ref "name:<from>", verdict merge, to)
  // reads as that other name everywhere: People, Search, suggestions. Chains
  // are followed; a loop stops where it would repeat.
  canon(name) {
    const seen = new Set();
    let n = name;
    for (;;) {
      const e = Labels.reviews.get("name:" + n);
      if (!e || e.verdict !== "merge" || !e.to || seen.has(n)) return n;
      seen.add(n);
      n = e.to;
    }
  },
  merges() {
    const out = [];
    for (const [ref, e] of Labels.reviews) if (ref.startsWith("name:") && e.verdict === "merge") out.push([ref.slice(5), e.to]);
    return out.sort((a, b) => a[0].localeCompare(b[0]));
  },
  merge(from, to) {
    Labels.add({ h: "", p: "" }, "review", { ref: "name:" + from, verdict: "merge", to });
  },
  unmerge(from) {
    Labels.add({ h: "", p: "" }, "review", { ref: "name:" + from, verdict: "open" });
  },

  // The photos with a face of this person: every face of each group named
  // so (or by a name merged into it), except the faces marked as not this person.
  photosOf(name) {
    this.anchors = null;
    name = this.canon(name);
    const out = new Set();
    for (const c of this.list) {
      const rv = this.answer(c);
      if (!rv || rv.verdict !== "person" || this.canon(rv.name) !== name) continue;
      const wrong = new Set(rv.wrong || []);
      for (const f of c.faces) if (!wrong.has(this.key(f)) && !this.faceName(f) && !this.isUnknown(f)) out.add(f[0]);
    }
    for (const [h, s] of Labels.state) {
      for (const n of s.people) if (this.canon(n) === name) out.add(h);
      if (s.faces) for (const n of s.faces.values()) if (this.canon(n) === name) out.add(h);
    }
    return out;
  },
  // The people tagged by hand in one photo (canonical names), but those already named by a face.
  handIn(h) {
    const s = Labels.get(h);
    if (!s || !s.people.size) return [];
    const faced = new Set(this.namesIn(h));
    return Array.from(new Set(Array.from(s.people, (n) => this.canon(n)))).filter((n) => !faced.has(n)).sort((a, b) => a.localeCompare(b));
  },
  // hash -> [[cluster, face]], built once per face file.
  byPhoto() {
    if (this._bp && this._bpList === this.list) return this._bp;
    const m = new Map();
    for (const c of this.list || []) for (const f of c.faces) {
      if (!m.has(f[0])) m.set(f[0], []);
      m.get(f[0]).push([c, f]);
    }
    for (const f of this.loose || []) {
      if (!m.has(f[0])) m.set(f[0], []);
      m.get(f[0]).push([null, f]);
    }
    this._bp = m;
    this._bpList = this.list;
    return m;
  },
  // The faces found in one photo, each with what its group was answered:
  // named (label = the name), open (not answered yet), wrong (marked not that
  // person), mixed, not_face.
  // A name given to the face itself wins; loose faces (in no group) are open,
  // marked small under the grouping size.
  facesIn(h) {
    return (this.byPhoto().get(h) || []).map(([c, f]) => {
      if (this.isUnknown(f)) return { f, state: "unknown", label: "unknown person" };
      const own = this.faceName(f);
      if (own) return { f, state: "named own", label: this.canon(own) };
      if (!c) return { f, state: "open loose" + (f[6] < 32 ? " small" : ""), label: "?" };
      const rv = this.answer(c);
      if (!rv || rv.verdict === "open") return { f, state: "open", label: "?" };
      if (rv.verdict === "person") {
        if ((rv.wrong || []).includes(this.key(f))) return { f, state: "wrong", label: "? (not " + this.canon(rv.name) + ")" };
        return { f, state: "named", label: this.canon(rv.name) };
      }
      // A group answered "unknown" (D37 for a whole group): real faces of no one known;
      // the faces marked wrong in it are left open.
      if (rv.verdict === "unknown") {
        if ((rv.wrong || []).includes(this.key(f))) return { f, state: "open", label: "?" };
        return { f, state: "unknown", label: "unknown person" };
      }
      return { f, state: rv.verdict, label: rv.verdict === "mixed" ? "several" : "not a face" };
    });
  },
  // The people named in one photo (from the answered face groups), sorted.
  namesIn(h) {
    const out = new Set();
    for (const x of this.facesIn(h)) if (x.state.startsWith("named")) out.add(x.label);
    return Array.from(out).sort((a, b) => a.localeCompare(b));
  },
  // Names by use: how many groups were given each (merged names counted as their target).
  nameUse() {
    const n = new Map();
    for (const [ref, e] of Labels.reviews) {
      if (!ref.startsWith("face:") || e.verdict !== "person" || !e.name) continue;
      const k = this.canon(e.name);
      n.set(k, (n.get(k) || 0) + 1);
    }
    for (const s of Labels.state.values()) {
      for (const p of s.people) { const k = this.canon(p); n.set(k, (n.get(k) || 0) + 1); }
      if (s.faces) for (const p of s.faces.values()) { const k = this.canon(p); n.set(k, (n.get(k) || 0) + 1); }
    }
    return n;
  },
  // Up to 8 names for what is typed: names starting with it first, then names
  // with a word starting with it, then any containing it; most used first in each.
  suggest(typed) {
    const use = this.nameUse();
    const t = typed.trim().toLowerCase();
    const rank = (n) => {
      const l = n.toLowerCase();
      if (!t || l.startsWith(t)) return 0;
      if (l.split(/[\s_-]+/).some((w) => w.startsWith(t))) return 1;
      return l.includes(t) ? 2 : 3;
    };
    return Array.from(use.keys()).filter((n) => rank(n) < 3)
      .sort((a, b) => rank(a) - rank(b) || use.get(b) - use.get(a) || a.localeCompare(b)).slice(0, 8);
  },
  names() {
    const n = new Set();
    for (const [ref, e] of Labels.reviews) if (ref.startsWith("face:") && e.verdict === "person" && e.name) n.add(this.canon(e.name));
    for (const s of Labels.state.values()) {
      for (const p of s.people) n.add(this.canon(p));
      if (s.faces) for (const p of s.faces.values()) n.add(this.canon(p));
    }
    return Array.from(n).sort((a, b) => a.localeCompare(b));
  },
  build() {
    this.anchors = null;
    const q = this.list.filter((c) => this.faces(c).length >= 3 && (this.tab === "open") === this.isOpen(c));
    if (this.tab === "done") q.sort((a, b) => this.answer(b).t.localeCompare(this.answer(a).t));
    // Random (open list only): a shuffle kept until it is turned off and on again,
    // so ‹ › walk the same order. Off: largest first, as in the file.
    else if (this.random()) {
      const seed = taskSeed("photos_pp_seed");
      q.sort((a, b) => hashString(seed + a.id) - hashString(seed + b.id));
    }
    this.queue = q;
    this.at = Math.max(0, Math.min(this.at, q.length - 1));
  },
  random() { return lsGet("photos_pp_random") === "1"; }, // off by default: largest group first
  // Photo switch (on unless turned off): a tap opens the face's photo (to tell who it is);
  // off, a tap marks the face as not this person.
  tapPhoto() { return lsGet("photos_pp_tap") !== "mark"; },
  // Faces per row, chosen on the screen and kept on this phone.
  cols() {
    const n = parseInt(lsGet("photos_pp_cols") || "4", 10);
    return n >= 2 && n <= 6 ? n : 4;
  },
  years(fs) {
    const ys = fs.map((f) => parseInt(dateOf(Index.byHash.get(f[0])), 10)).filter((y) => y > 1900).sort((a, b) => a - b);
    if (!ys.length) return "no dates";
    return ys[0] === ys[ys.length - 1] ? String(ys[0]) : ys[0] + "–" + ys[ys.length - 1];
  },

  render() {
    this.build();
    Review.badge();
    const body = $("#faces-body");
    const n = this.queue.length;
    // One row: back, which list, where in it, names, undo.
    let html = '<div class="pp-head"><button id="pp-back" aria-label="Back to the tasks">‹ Tasks</button>' +
      '<select id="pp-tab" aria-label="Show">' +
      '<option value="open"' + (this.tab === "open" ? " selected" : "") + ">Needs review</option>" +
      '<option value="done"' + (this.tab === "done" ? " selected" : "") + ">Answered</option></select>" +
      '<span class="muted small">' + (n ? (this.at + 1).toLocaleString() + "/" + n.toLocaleString() : "none") + "</span>" +
      '<button id="pp-names" class="spacer-left" aria-label="Names">Names</button>' +
      (this.last && this.tab === "open" ? '<button id="pp-undo" aria-label="Undo last">↶</button>' : "") + "</div>";
    if (!this.list.length) {
      body.innerHTML = html + '<p class="muted">No face groups yet. They appear here once the face job has uploaded them.</p>';
    } else if (!n) {
      body.innerHTML = html + '<p class="muted">' + (this.tab === "open" ? "Nothing left to review." : "Nothing answered yet.") + "</p>";
    } else {
      body.innerHTML = html + this.card(this.queue[this.at]);
      this.drawFaces();
    }
    this.wire();
  },

  card(c) {
    const rv = this.answer(c);
    const answered = rv && rv.verdict !== "open";
    const fs = this.faces(c);
    const wrong = answered ? new Set(rv.wrong || []) : this.wrong;
    const shown = fs.slice(0, this.shown);
    const photos = new Set(fs.map((f) => f[0])).size;
    const tiles = shown.map((f, i) => '<button class="face' + (wrong.has(this.key(f)) ? " wrong" : "") + '" data-face="' + i + '"' +
      (answered && !this.tapPhoto() ? " disabled" : "") + ' aria-label="Face"><canvas width="256" height="256"></canvas></button>').join("");
    const cols = this.cols();
    let html = '<div class="pp-card"><div class="pp-tools"><span class="muted small">' + fs.length.toLocaleString() + " faces · " +
      esc(this.years(fs)) + (answered ? "" : this.tapPhoto() ? " · tap to see the photo" : " · tap the wrong ones") + "</span>" +
      '<label class="switch small"><input type="checkbox" id="pp-photo"' + (this.tapPhoto() ? " checked" : "") +
        '><span class="track"></span>Photo</label>' +
      (this.tab === "open" ? '<label class="switch small"><input type="checkbox" id="pp-random"' + (this.random() ? " checked" : "") +
        '><span class="track"></span>Random</label>' : "") +
      '<select id="pp-cols" aria-label="Face size">' + [2, 3, 4, 5, 6].map((n) => '<option value="' + n + '"' + (n === cols ? " selected" : "") +
        ">" + ["", "", "Huge", "Large", "Medium", "Small", "Tiny"][n] + "</option>").join("") + "</select></div>" +
      '<div class="faces" style="grid-template-columns:repeat(' + cols + ',1fr)">' + tiles + "</div>" +
      (shown.length < fs.length ? '<p><button id="pp-more">Show ' + Math.min(FACE_PAGE, fs.length - shown.length) + " more (" +
        (fs.length - shown.length).toLocaleString() + " left)</button></p>" : "");
    if (answered) {
      const shownName = rv.name ? (this.canon(rv.name) !== rv.name ? rv.name + " → " + this.canon(rv.name) : rv.name) : "";
      html += '<div class="pp-bar"><p>' + esc(FACE_VERDICTS[rv.verdict] || rv.verdict) + (shownName ? ": <b>" + esc(shownName) + "</b>" : "") +
        (rv.wrong && rv.wrong.length ? " · " + rv.wrong.length + " faces not this person" : "") +
        ' <span class="muted small">· ' + esc(rv.by) + ", " + esc(new Date(rv.t).toLocaleString()) + "</span></p>" +
        '<div class="pp-row"><button id="pp-prev"' + (this.at ? "" : " disabled") + ' aria-label="Previous">‹</button>' +
        '<button id="pp-reopen">↶ Undo this answer</button>' +
        '<button id="pp-skip"' + (this.at < this.queue.length - 1 ? "" : " disabled") + ' aria-label="Next">›</button></div></div>';
    } else {
      // Pinned to the bottom of the screen, so it is there however far the faces scroll.
      html += '<div class="pp-bar"><div class="pp-sugg" id="pp-sugg"></div>' +
        '<form id="pp-form" class="pp-row"><input id="pp-name" placeholder="Who is this?" autocomplete="off" enterkeyhint="done">' +
        '<button type="submit" class="primary">Name it</button></form>' +
        '<div class="pp-row"><button id="pp-prev"' + (this.at ? "" : " disabled") + ' aria-label="Previous">‹</button>' +
        '<button id="pp-mixed">Several</button><button id="pp-unknown">Unknown</button><button id="pp-notface">Not faces</button>' +
        '<button id="pp-skip"' + (this.at < this.queue.length - 1 ? "" : " disabled") + ' aria-label="Skip">›</button></div></div>';
    }
    return html + "</div>";
  },

  // Each face cut from its photo's thumbnail, a square around the box.
  drawFaces() {
    const c = this.queue[this.at];
    const fs = this.faces(c).slice(0, this.shown);
    $$("#faces-body .face").forEach((b) => this.drawFace($("canvas", b), fs[parseInt(b.dataset.face, 10)]));
  },
  // One face (a row [hash, n, x, y, w, h, ...]) onto a canvas: a square around its box.
  drawFace(cv, f) {
    const img = new Image();
    img.onload = () => {
      const W = img.naturalWidth, H = img.naturalHeight;
      const side = Math.max(f[4] * W, f[5] * H) * 1.5;
      const cx = (f[2] + f[4] / 2) * W, cy = (f[3] + f[5] / 2) * H;
      const g = cv.getContext("2d"), deg = Rot.of(f[0]);
      g.setTransform(1, 0, 0, 1, 0, 0);
      g.translate(cv.width / 2, cv.height / 2);
      g.rotate(deg * Math.PI / 180);
      g.drawImage(img, cx - side / 2, cy - side / 2, side, side, -cv.width / 2, -cv.height / 2, cv.width, cv.height);
    };
    Thumbs.want(img, Index.byHash.get(f[0]), "w640h480", true);
  },
  // Every named person at once (Stats): canonical name -> {photos: Set of hashes, faces: [face rows]}.
  // The same rules as photosOf (group answers less the faces marked wrong, a face's own name,
  // hand tags without a face); photos marked to delete left out. Kept until labels or faces change.
  everyone() {
    if (this._ev && this._evList === this.list && this._evN === Labels.applied) return this._ev;
    const m = new Map();
    const get = (n) => { const k = this.canon(n); if (!m.has(k)) m.set(k, { photos: new Set(), faces: [] }); return m.get(k); };
    const ok = (h) => Index.byHash.has(h) && !(Labels.get(h) || {}).del;
    this.anchors = null;
    for (const c of this.list) {
      const rv = this.answer(c);
      const wrong = new Set(rv && rv.verdict === "person" ? rv.wrong || [] : []);
      for (const f of c.faces) {
        if (!ok(f[0]) || this.isUnknown(f)) continue;
        const own = this.faceName(f);
        const name = own || (rv && rv.verdict === "person" && rv.name && !wrong.has(this.key(f)) ? rv.name : "");
        if (!name) continue;
        const p = get(name);
        p.photos.add(f[0]);
        p.faces.push(f);
      }
    }
    for (const f of this.loose || []) {
      const own = ok(f[0]) && this.faceName(f);
      if (own) { const p = get(own); p.photos.add(f[0]); p.faces.push(f); }
    }
    for (const [h, s] of Labels.state) {
      if (!s.people.size || !ok(h)) continue;
      for (const n of s.people) get(n).photos.add(h);
    }
    this._ev = m; this._evList = this.list; this._evN = Labels.applied;
    return m;
  },

  // Names…: merge one name into another (pedro_baby into Pedro), or rename
  // by merging into a new name; the merges so far, each with Undo.
  // From Stats (pick = a name): that name is chosen, and done(new name) runs after the merge.
  namesSheet(pick, done) {
    const sheet = $("#sheet");
    const names = this.names();
    const count = (n) => this.photosOf(n).size.toLocaleString();
    const ms = this.merges();
    sheet.innerHTML = '<form class="info"><h3>Names</h3>' +
      '<p class="muted small">Merge a name into another: its groups then count as that person everywhere (People, Search). ' +
      "Type a new name to rename. Nothing is lost: Undo takes a merge back.</p>" +
      '<select name="from" aria-label="Name to merge"><option value="">Merge this name…</option>' +
      names.map((n) => '<option value="' + esc(n) + '"' + (n === pick ? " selected" : "") + ">" + esc(n) + " (" + count(n) + ")</option>").join("") + "</select>" +
      '<input name="to" list="dl-people" placeholder="' + (pick ? "New name, or a person to merge into" : "…into this one") + '" autocomplete="off">' +
      '<div class="row"><button type="submit" class="primary">Merge</button><button type="button" data-cancel>Close</button></div>' +
      (ms.length ? "<h4>Merged</h4>" + ms.map(([from, to]) => '<div class="row" style="align-items:center"><span style="flex:1">' +
        esc(from) + " → <b>" + esc(to) + '</b></span><button type="button" data-unmerge="' + esc(from) + '">↶ Undo</button></div>').join("") : "") +
      "</form>";
    const dl = $("#dl-people");
    if (dl) dl.innerHTML = names.map((n) => '<option value="' + esc(n) + '">').join("");
    sheet.hidden = false;
    const f = $("form", sheet);
    $("[data-cancel]", f).onclick = () => (sheet.hidden = true);
    // The People task redraws only when it is open (the sheet may come from Stats).
    const redraw = () => { if (UI.current === "faces") this.render(); };
    $$("[data-unmerge]", f).forEach((b) => (b.onclick = () => {
      this.unmerge(b.dataset.unmerge);
      this.namesSheet(pick, done);
      redraw();
      // Back on the name taken back when the one shown is gone (renamed and undone).
      if (done && pick) done(this.everyone().has(this.canon(pick)) ? this.canon(pick) : this.canon(b.dataset.unmerge));
    }));
    if (pick) f.to.focus();
    f.onsubmit = (ev) => {
      ev.preventDefault();
      const from = f.from.value, to = f.to.value.trim();
      if (!from || !to) return;
      if (to === from) return UI.toast("Same name");
      // Merging into a name that already leads back here would make a loop.
      if (this.canon(to) === from) return UI.toast(to + " is already merged into " + from);
      this.merge(from, to);
      UI.toast(from + " merged into " + this.canon(to));
      if (done) {
        sheet.hidden = true;
        return done(this.canon(from));
      }
      this.namesSheet();
      redraw();
    };
  },

  answerIt(verdict, name) {
    const c = this.queue[this.at];
    const fs = this.faces(c);
    const anchor = this.key(c.faces[0]);
    Labels.add(Index.byHash.get(c.faces[0][0]) || Index.byHash.get(fs[0][0]), "review", {
      ref: "face:" + c.id, verdict, name: name || "", anchor, by_machine: this.by,
      wrong: Array.from(this.wrong), seen: Math.min(this.shown, fs.length), n: c.n,
    });
    this.last = c.id;
    this.wrong = new Set();
    this.shown = FACE_PAGE;
    this.render();
  },
  reopen(id) {
    const c = this.list.find((x) => x.id === id);
    if (!c) return;
    const rv = this.answer(c);
    // The open answer goes on the ref the answer was given on, so it replaces it.
    Labels.add(Index.byHash.get(c.faces[0][0]), "review", { ref: rv ? rv.ref : "face:" + c.id, verdict: "open", anchor: this.key(c.faces[0]) });
    this.last = null;
    this.render();
  },

  wire() {
    $("#pp-back").onclick = () => UI.show("label");
    $("#pp-names").onclick = () => this.namesSheet();
    if ($("#pp-cols")) $("#pp-cols").onchange = (ev) => { lsSet("photos_pp_cols", ev.target.value); this.render(); };
    if ($("#pp-random")) $("#pp-random").onchange = (ev) => {
      lsSet("photos_pp_random", ev.target.checked ? "1" : "0");
      if (ev.target.checked) taskSeed("photos_pp_seed", true);
      this.at = 0; this.wrong = new Set(); this.shown = FACE_PAGE;
      this.render();
    };
    $("#pp-tab").onchange = (ev) => { this.tab = ev.target.value; this.at = 0; this.wrong = new Set(); this.shown = FACE_PAGE; this.render(); };
    if ($("#pp-undo")) $("#pp-undo").onclick = () => this.reopen(this.last);
    if ($("#pp-reopen")) $("#pp-reopen").onclick = () => this.reopen(this.queue[this.at].id);
    if ($("#pp-more")) $("#pp-more").onclick = () => { this.shown += FACE_PAGE; this.render(); };
    if ($("#pp-photo")) $("#pp-photo").onchange = (ev) => { lsSet("photos_pp_tap", ev.target.checked ? "photo" : "mark"); this.render(); };
    $$("#faces-body .face").forEach((b) => (b.onclick = () => {
      const fs = this.faces(this.queue[this.at]);
      const i = parseInt(b.dataset.face, 10);
      if (this.tapPhoto()) {
        // The photos of the faces on screen, so swiping walks this group.
        const rows = [], at = new Map();
        fs.slice(0, this.shown).forEach((g) => {
          const r = Index.byHash.get(g[0]);
          if (r && !at.has(r.h)) { at.set(r.h, rows.length); rows.push(r); }
        });
        if (at.has(fs[i][0])) UI.open(at.get(fs[i][0]), rows);
        return;
      }
      const f = fs[i];
      const k = this.key(f);
      this.wrong.has(k) ? this.wrong.delete(k) : this.wrong.add(k);
      b.classList.toggle("wrong", this.wrong.has(k));
    }));
    const dl = $("#dl-people");
    if (dl) dl.innerHTML = this.names().map((n) => '<option value="' + esc(n) + '">').join("");
    const sugg = $("#pp-sugg");
    if (sugg) {
      const fill = () => {
        sugg.innerHTML = this.suggest($("#pp-name").value).map((n) => '<button type="button" data-name="' + esc(n) + '">' + esc(n) + "</button>").join("");
        $$("[data-name]", sugg).forEach((b) => (b.onclick = () => { $("#pp-name").value = b.dataset.name; fill(); }));
      };
      $("#pp-name").oninput = fill;
      fill();
    }
    if ($("#pp-form")) $("#pp-form").onsubmit = (ev) => {
      ev.preventDefault();
      const name = $("#pp-name").value.trim();
      if (!name) { $("#pp-name").focus(); return; }
      this.answerIt("person", name);
    };
    if ($("#pp-mixed")) $("#pp-mixed").onclick = () => this.answerIt("mixed");
    if ($("#pp-notface")) $("#pp-notface").onclick = () => this.answerIt("not_face");
    if ($("#pp-unknown")) $("#pp-unknown").onclick = () => this.answerIt("unknown");
    const move = (d) => { this.at += d; this.wrong = new Set(); this.shown = FACE_PAGE; this.render(); $("main").scrollTop = 0; };
    if ($("#pp-prev")) $("#pp-prev").onclick = () => move(-1);
    if ($("#pp-skip")) $("#pp-skip").onclick = () => move(1);
  },
};

// -- Order task: photos put in time order by hand (D38) -------------------------
//
// Scanned photos rarely have a date, but their order is often known. A timeline is
// a list of groups, oldest at the top; a group is photos of about the same time.
// Each photo on one is a label {op: "seq", line, pos}: the photos with the same pos
// make a group, groups go by pos. Only the order is kept (no date is written): the
// dated photos on the line show the range each group must fall in.
const Order = {
  line: "",
  sel: new Set(), // hashes picked, moved together
  undo: null, // {what, list: [[row, seq before]]}
  drag: null,
  press: null,
  cur: null, // the unsorted photo in the tray
  curAt: 0,
  trayOff: false,

  newId() { return "t" + Date.now().toString(36); },
  seq(r) { return (Labels.get(r.h) || EMPTY_LABELS).seq || null; },
  // A date that can bound the groups around it: a hand date, else the photo's own unless marked 🕓?.
  known(r) {
    const s = Labels.get(r.h) || EMPTY_LABELS;
    if (s.date) return s.rel ? "" : s.date.slice(0, 10);
    if (s.baddate || !r.d) return "";
    return r.d.slice(0, 10);
  },
  // Every timeline: id -> number of photos on it.
  lines() {
    const m = new Map();
    for (const s of Labels.state.values()) if (s.seq && !s.del) m.set(s.seq.line, (m.get(s.seq.line) || 0) + 1);
    return m;
  },
  lineName(id, n) {
    const t = parseInt(id.slice(1), 36);
    return "Timeline of " + (isFinite(t) ? new Date(t).toLocaleDateString() : id) + " (" + n + ")";
  },
  // Which timeline to show: the one kept, if the bag has photos on it (or the bag is empty);
  // else the one with most of the bag's photos; else a new one.
  pickLine(bag) {
    if (this.line) return;
    const on = new Map();
    for (const r of bag) { const q = this.seq(r); if (q) on.set(q.line, (on.get(q.line) || 0) + 1); }
    const kept = lsGet("photos_or_line");
    if (kept && (on.has(kept) || (!bag.length && this.lines().has(kept)))) this.line = kept;
    else if (on.size) this.line = Array.from(on).sort((a, b) => b[1] - a[1])[0][0];
    else this.line = this.newId();
  },
  groups() {
    const by = new Map();
    for (const [h, s] of Labels.state) {
      if (!s.seq || s.seq.line !== this.line || s.del) continue;
      const r = Index.byHash.get(h);
      if (!r) continue;
      if (!by.has(s.seq.pos)) by.set(s.seq.pos, []);
      by.get(s.seq.pos).push(r);
    }
    const gs = Array.from(by, ([pos, rows]) => ({ pos, rows: rows.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true })) }))
      .sort((a, b) => a.pos - b.pos);
    // lo: the latest date known above a group; hi: the earliest below it.
    const ds = gs.map((g) => g.rows.map((r) => this.known(r)).filter(Boolean).sort());
    let run = "";
    gs.forEach((g, i) => { g.dates = ds[i]; g.lo = run; const d = ds[i][ds[i].length - 1]; if (d && d > run) run = d; });
    run = "";
    for (let i = gs.length - 1; i >= 0; i--) { gs[i].hi = run; const d = ds[i][0]; if (d && (!run || d < run)) run = d; }
    return gs;
  },
  // a before b, for dates known to different precision ("1985" is not before "1985-06").
  before(a, b) { return a < b && !b.startsWith(a); },
  short(d) { return d.slice(0, 7); },

  // One photo across, big enough to tell what it is (v115: five a row was too small).
  // Between the photos, the temporal marks: each group starts with a mark (its dates,
  // or the range the dated photos around it leave). The unsorted photos come one at a
  // time in the tray below; ⤵ Here or ＋ puts that one (or the photos picked above).
  render() {
    const box = $("#order-body");
    const bag = Bag.rows();
    this.pickLine(bag);
    const gs = this.groups();
    this.gs = gs;
    const unsorted = bag.filter((r) => { const q = this.seq(r); return !q || q.line !== this.line; });
    this.unsorted = unsorted;
    let ci = unsorted.findIndex((r) => r.h === this.cur);
    if (ci < 0) ci = Math.min(this.curAt || 0, unsorted.length - 1);
    const cur = unsorted[ci] || null;
    this.cur = cur ? cur.h : null;
    this.curAt = Math.max(0, ci);
    const lines = this.lines();
    const opts = new Map();
    for (const r of bag) { const q = this.seq(r); if (q) opts.set(q.line, lines.get(q.line)); }
    opts.set(this.line, lines.get(this.line) || 0);
    const photo = (r, g, cls) => {
      const d = this.known(r);
      const bad = g && d && ((g.lo && this.before(d, g.lo)) || (g.hi && this.before(g.hi, d)));
      return '<button class="or-t ' + cls + (this.sel.has(r.h) ? " sel" : "") + '" data-h="' + r.h + '"><img alt="">' +
        (d ? '<span class="or-d' + (bad ? " bad" : "") + '">' + (bad ? "⚠ " : "📅 ") + esc(this.short(d)) + "</span>" : "") + "</button>";
    };
    const when = (g) => {
      if (g.dates.length) {
        const a = this.short(g.dates[0]), b = this.short(g.dates[g.dates.length - 1]);
        return "📅 " + esc(a === b ? a : a + " – " + b);
      }
      return g.lo && g.hi ? esc(this.short(g.lo)) + " … " + esc(this.short(g.hi))
        : g.lo ? "after " + esc(this.short(g.lo)) : g.hi ? "before " + esc(this.short(g.hi)) : '<span class="muted">no date known</span>';
    };
    const zone = (k) => '<button class="or-zone" data-zone="' + k + '">＋ ' + (gs.length ? "new group here" : "start the timeline with the photo below") + "</button>";
    let list = zone(0);
    gs.forEach((g, i) => {
      list += '<div class="or-g" data-g="' + i + '"><div class="or-mark"><span class="or-when">' + when(g) + '</span><span class="muted small">' +
        g.rows.length + (g.rows.length === 1 ? " photo" : " photos") + "</span>" +
        '<button data-here="' + i + '" class="or-here">⤵ Here</button><button data-up="' + i + '" aria-label="Earlier"' + (i ? "" : " disabled") + ">▲</button>" +
        '<button data-down="' + i + '" aria-label="Later"' + (i < gs.length - 1 ? "" : " disabled") + ">▼</button></div>" +
        g.rows.map((r) => photo(r, g, "or-big")).join("") + "</div>" + zone(i + 1);
    });
    box.innerHTML = '<div class="or-head"><button class="rv-back" id="or-back">‹ Tasks</button><select id="or-line" aria-label="Timeline">' +
      Array.from(opts).map(([id, n]) => '<option value="' + esc(id) + '"' + (id === this.line ? " selected" : "") + ">" + esc(this.lineName(id, n || 0)) + "</option>").join("") +
      '<option value="">＋ New timeline</option></select>' +
      (this.undo ? '<button id="or-undo" aria-label="Undo">↶</button>' : "") + "</div>" +
      '<p class="muted small">Experimental. Oldest at the top; each group starts with its dates (📅) or the range the dated photos around it leave. ' +
      "⤵ Here or ＋ puts the photo in the tray below, or the photos you tap above (to move them). Hold and drag works too. Only the order is kept.</p>" +
      '<div class="or-list">' + list + "</div>" +
      '<div class="or-tray' + (this.trayOff ? " off" : "") + '"><div class="or-bar"><b id="or-what"></b>' +
      '<button id="or-prev" aria-label="Previous unsorted"' + (ci > 0 ? "" : " disabled") + ">‹</button>" +
      '<button id="or-next" aria-label="Next unsorted"' + (ci < unsorted.length - 1 ? "" : " disabled") + ">›</button>" +
      '<button id="or-out">Unsort</button><button id="or-clear">Clear</button>' +
      '<button id="or-fold" aria-label="Hide or show the tray">' + (this.trayOff ? "▴" : "▾") + "</button></div>" +
      '<div class="or-cur">' + (cur ? photo(cur, null, "or-tray-p") : '<p class="muted small">' +
        (bag.length ? "Every photo in the bag is on this timeline." : "The bag is empty: fill it from Search, then come back.") + "</p>") + "</div></div>";
    $$(".or-t", box).forEach((t) => Thumbs.want($("img", t), Index.byHash.get(t.dataset.h), "w640h480"));
    this.wire(box);
    this.selInfo();
  },

  selRows() { return Array.from(this.sel, (h) => Index.byHash.get(h)).filter(Boolean); },
  // What ⤵ Here and ＋ move: the photos picked on the timeline, else the tray's photo.
  subject() {
    if (this.sel.size) return this.selRows();
    const r = this.cur && Index.byHash.get(this.cur);
    return r ? [r] : [];
  },
  selInfo() {
    const n = this.sel.size, u = this.unsorted.length;
    $("#or-what").textContent = n ? n + " picked above" : u ? "Unsorted " + (this.curAt + 1) + " of " + u : "Unsorted: none";
    $("#or-out").hidden = !n;
    $("#or-clear").hidden = !n;
    $("#order-body").classList.toggle("picking", n > 0);
  },

  // Writes [row, fields] seq labels at once; Undo puts back what each photo had.
  write(list, what) {
    if (!list.length) return;
    this.undo = { what, list: list.map(([r]) => [r, this.seq(r)]) };
    const top = $("main").scrollTop;
    Labels.addEach(list.map(([r, f]) => [r, "seq", f]));
    lsSet("photos_or_line", this.line);
    this.sel.clear();
    this.render();
    $("main").scrollTop = top;
  },
  undoIt() {
    if (!this.undo) return;
    const list = this.undo.list;
    this.undo = null;
    Labels.addEach(list.map(([r, q]) => [r, "seq", q ? { line: q.line, pos: q.pos } : { line: "" }]));
    this.render();
  },
  into(rows, i) {
    this.write(rows.map((r) => [r, { line: this.line, pos: this.gs[i].pos }]), "into a group");
  },
  // A new group in the gap k (0 = above the first group): halfway between its neighbours,
  // or, after many splits, every group numbered again 1024 apart.
  newGroup(rows, k) {
    const gs = this.gs, moving = new Set(rows.map((r) => r.h));
    if (!gs.length) return this.write(rows.map((r) => [r, { line: this.line, pos: 0 }]), "new group");
    const a = k > 0 ? gs[k - 1].pos : gs[0].pos - 2;
    const b = k < gs.length ? gs[k].pos : gs[gs.length - 1].pos + 2;
    if (b - a > 1e-6) return this.write(rows.map((r) => [r, { line: this.line, pos: (a + b) / 2 }]), "new group");
    const list = [];
    gs.forEach((g, i) => g.rows.forEach((r) => { if (!moving.has(r.h)) list.push([r, { line: this.line, pos: (i + (i >= k ? 1 : 0)) * 1024 }]); }));
    rows.forEach((r) => list.push([r, { line: this.line, pos: k * 1024 }]));
    this.write(list, "new group");
  },
  swap(i, j) {
    const a = this.gs[i], b = this.gs[j];
    this.write(a.rows.map((r) => [r, { line: this.line, pos: b.pos }]).concat(b.rows.map((r) => [r, { line: this.line, pos: a.pos }])), "group moved");
  },
  out(rows) {
    this.write(rows.filter((r) => { const q = this.seq(r); return q && q.line === this.line; }).map((r) => [r, { line: "" }]), "unsorted");
  },
  // The photos in the order shown (timeline, then unsorted), from this one.
  openAt(h) {
    const rows = this.gs.flatMap((g) => g.rows).concat(this.unsorted);
    const i = rows.findIndex((r) => r.h === h);
    if (i >= 0) UI.open(i, rows);
  },

  wire(box) {
    $("#or-back").onclick = () => UI.show("label");
    $("#or-line").onchange = (ev) => { this.line = ev.target.value || this.newId(); lsSet("photos_or_line", this.line); this.sel.clear(); this.undo = null; this.render(); };
    if ($("#or-undo")) $("#or-undo").onclick = () => this.undoIt();
    $$(".or-t", box).forEach((t) => {
      t.onclick = () => {
        if (this.dragged) { this.dragged = false; return; }
        const h = t.dataset.h;
        // The tray's photo opens big; a photo on the timeline is picked (to move it).
        if (t.classList.contains("or-tray-p")) return this.openAt(h);
        this.sel.has(h) ? this.sel.delete(h) : this.sel.add(h);
        t.classList.toggle("sel", this.sel.has(h));
        this.selInfo();
      };
      t.oncontextmenu = (ev) => ev.preventDefault();
      t.onpointerdown = (ev) => {
        if (ev.button) return;
        clearTimeout(this.press && this.press.timer);
        const p = { x: ev.clientX, y: ev.clientY, h: t.dataset.h };
        p.timer = setTimeout(() => this.startDrag(p), 380);
        this.press = p;
      };
    });
    $$("[data-here]", box).forEach((b) => (b.onclick = () => this.into(this.subject(), +b.dataset.here)));
    $$("[data-zone]", box).forEach((b) => (b.onclick = () => this.newGroup(this.subject(), +b.dataset.zone)));
    $$("[data-up]", box).forEach((b) => (b.onclick = () => this.swap(+b.dataset.up, +b.dataset.up - 1)));
    $$("[data-down]", box).forEach((b) => (b.onclick = () => this.swap(+b.dataset.down, +b.dataset.down + 1)));
    const step = (d) => { this.curAt += d; this.cur = (this.unsorted[this.curAt] || {}).h; const top = $("main").scrollTop; this.render(); $("main").scrollTop = top; };
    $("#or-prev").onclick = () => step(-1);
    $("#or-next").onclick = () => step(1);
    $("#or-fold").onclick = () => { this.trayOff = !this.trayOff; const top = $("main").scrollTop; this.render(); $("main").scrollTop = top; };
    $("#or-clear").onclick = () => { this.sel.clear(); $$(".or-t.sel", box).forEach((t) => t.classList.remove("sel")); this.selInfo(); };
    $("#or-out").onclick = () => this.out(this.selRows());
  },

  // Hold a photo (no moving) to drag it, with the others picked if it is one of them.
  startDrag(p) {
    if (this.press !== p) return;
    this.press = null;
    if (!this.sel.has(p.h)) { this.sel.clear(); this.sel.add(p.h); }
    const rows = this.selRows();
    const g = document.createElement("div");
    g.className = "or-ghost";
    const img = $('[data-h="' + p.h + '"] img', $("#order-body"));
    g.innerHTML = '<img alt="" src="' + (img ? img.src : "") + '">' + (rows.length > 1 ? "<b>" + rows.length + "</b>" : "");
    document.body.appendChild(g);
    this.drag = { rows, ghost: g, x: p.x, y: p.y, over: null };
    $$(".or-t", $("#order-body")).forEach((t) => t.classList.toggle("sel", this.sel.has(t.dataset.h)));
    this.selInfo();
    if (navigator.vibrate) navigator.vibrate(15);
    this.moveDrag(p.x, p.y);
    const scroll = () => {
      if (!this.drag) return;
      const main = $("main"), y = this.drag.y, top = main.getBoundingClientRect().top;
      const trayTop = $(".or-tray").getBoundingClientRect().top;
      if (y < top + 60) main.scrollTop -= 10;
      else if (y > trayTop - 50 && y < trayTop) main.scrollTop += 10;
      requestAnimationFrame(scroll);
    };
    requestAnimationFrame(scroll);
  },
  moveDrag(x, y) {
    const d = this.drag;
    d.x = x; d.y = y;
    d.ghost.style.transform = "translate(" + (x - 36) + "px," + (y - 36) + "px)";
    const el = document.elementFromPoint(x, y);
    const over = el && el.closest("[data-zone], .or-g, .or-tray");
    if (over !== d.over) {
      if (d.over) d.over.classList.remove("over");
      if (over) over.classList.add("over");
      d.over = over;
    }
  },
  endDrag(drop) {
    const d = this.drag;
    this.drag = null;
    d.ghost.remove();
    if (d.over) d.over.classList.remove("over");
    this.dragged = true;
    setTimeout(() => (this.dragged = false), 400);
    if (!drop || !d.over) return;
    if (d.over.dataset.zone != null) this.newGroup(d.rows, +d.over.dataset.zone);
    else if (d.over.dataset.g != null) this.into(d.rows, +d.over.dataset.g);
    else this.out(d.rows);
  },
  // Once, at start: the moves and ends of a press or drag, wherever the finger goes.
  init() {
    window.addEventListener("pointermove", (ev) => {
      if (this.drag) return this.moveDrag(ev.clientX, ev.clientY);
      const p = this.press;
      if (p && Math.abs(ev.clientX - p.x) + Math.abs(ev.clientY - p.y) > 10) { clearTimeout(p.timer); this.press = null; }
    });
    const end = (drop) => () => {
      if (this.press) { clearTimeout(this.press.timer); this.press = null; }
      if (this.drag) this.endDrag(drop);
    };
    window.addEventListener("pointerup", end(true));
    window.addEventListener("pointercancel", end(false));
    // While dragging the page must not scroll under the finger.
    window.addEventListener("touchmove", (ev) => { if (this.drag) ev.preventDefault(); }, { passive: false });
  },
};

// -- machine claims and the Copies screen --------------------------------------
//
// A claim is made by a machine (imgrepo/dups.py): "these photos are the same
// picture". It is never a fact until a person answers it. The answer is a
// "review" event (who, when, verdict, keeper, which copies); approving also
// labels each extra photo "copy of the keeper" (dup) and "to delete" (del).
// Labels only: nothing is moved, hidden or deleted. A wrong claim is kept with
// its answer, for diagnosis and training.

const Claims = {
  list: [],
  byHash: new Map(), // photo hash -> claims that mention it
  by: "",

  async load() {
    let rev = null;
    try {
      rev = await Backend.mlRev();
    } catch (e) { /* offline: the saved copy */ }
    const cached = await Store.get("kv", "ml");
    let bytes;
    if (cached && (rev === null || cached.rev === rev)) {
      bytes = cached.bytes;
    } else if (rev === null) {
      return;
    } else {
      bytes = await Backend.mlBytes();
      await Store.put("kv", "ml", { rev, bytes });
    }
    const text = await new Response(new Blob([bytes]).stream()
      .pipeThrough(new DecompressionStream("gzip"))).text();
    const data = JSON.parse(text);
    this.list = (data.claims || []).filter((c) => c.cat === "dup");
    this.by = data.by || "";
    this.byHash = new Map();
    for (const c of this.list) for (const h of c.members) {
      if (!this.byHash.has(h)) this.byHash.set(h, []);
      this.byHash.get(h).push(c);
    }
  },
};

const VERDICTS = { same: "Same picture", different: "Different", burst: "Burst or similar, not a copy", keep: "Keep both", trash: "All trash" };

const Review = {
  tab: "open",   // "open": needs review, "done": answered
  order: "big", // big (default): most photos first; random; close: most alike first; far: least
  at: 0,
  queue: [],
  keep: null,
  diff: new Set(),
  last: null,
  bulk: null, // the claims the last "all bursts" answered, for its Undo

  rows(c) {
    return c.members.map((h) => Index.byHash.get(h)).filter(Boolean);
  },
  isOpen(c) {
    const r = Labels.reviews.get(c.id);
    return !r || r.verdict === "open";
  },
  build() {
    const far = (c) => Math.max.apply(null, Object.values(c.bits));
    const q = Claims.list.filter((c) => this.rows(c).length >= 2 && (this.tab === "open") === this.isOpen(c));
    if (this.tab === "open" && this.order === "random") {
      const seed = taskSeed("photos_rv_seed");
      q.sort((a, b) => hashString(seed + a.id) - hashString(seed + b.id));
    } else if (this.tab === "open" && this.order === "big") {
      q.sort((a, b) => this.rows(b).length - this.rows(a).length || far(a) - far(b));
    } else if (this.tab === "open") q.sort((a, b) => (this.order === "close" ? far(a) - far(b) : far(b) - far(a)));
    else q.sort((a, b) => Labels.reviews.get(b.id).t.localeCompare(Labels.reviews.get(a.id).t));
    this.queue = q;
    this.at = Math.max(0, Math.min(this.at, q.length - 1));
  },
  openCount() {
    return Claims.list.filter((c) => this.rows(c).length >= 2 && this.isOpen(c)).length;
  },
  badge() {
    const n = this.openCount() + People.openCount() + Dates.queue().length;
    // Short (3.6k), so the menu fits a phone with the bag button showing.
    $("#rvcount").textContent = n ? (n >= 1000 ? (n / 1000).toFixed(n >= 10000 ? 0 : 1) + "k" : String(n)) : "";
    if (UI.current === "label") UI.labelTasks();
  },

  kb(r) {
    return r.s >= 1048576 ? (r.s / 1048576).toFixed(1) + " MB" : Math.round(r.s / 1024) + " KB";
  },
  src(r) {
    return { exif: "camera", video: "video", name: "file name", folder: "folder", none: "unknown" }[r.ds] || r.ds;
  },

  render() {
    this.build();
    this.badge();
    const body = $("#review-body");
    const n = this.queue.length;
    let html = '<button class="rv-back" id="rv-back">‹ Tasks</button><h2 style="margin:0 0 8px">Duplicates</h2>' +
      '<div class="resultbar"><select id="rv-tab" aria-label="Show">' +
      '<option value="open"' + (this.tab === "open" ? " selected" : "") + ">Needs review</option>" +
      '<option value="done"' + (this.tab === "done" ? " selected" : "") + ">Answered</option></select>" +
      (this.tab === "open" ? '<select id="rv-order" aria-label="Order"><option value="big"' + (this.order === "big" ? " selected" : "") + '>Biggest first</option>' +
        '<option value="random"' + (this.order === "random" ? " selected" : "") + '>Random</option><option value="close"' + (this.order === "close" ? " selected" : "") +
        ">Most alike first</option><option value=\"far\"" + (this.order === "far" ? " selected" : "") + ">Least alike first</option></select>" : "") +
      '<span class="muted">' + (n ? (this.at + 1) + " of " + n : "none") + "</span>" +
      (this.bulk ? '<button id="rv-undo" class="spacer-left">↶ Undo all ' + this.bulk.length.toLocaleString() + "</button>"
        : this.last && Labels.reviews.get(this.last) && !this.isOpen(Claims.list.find((c) => c.id === this.last) || { id: this.last })
        ? '<button id="rv-undo" class="spacer-left">↶ Undo last</button>' : "") + "</div>" +
      (this.tab === "open" && n ? '<div class="rv-actions"><button id="rv-allburst">≈ All ' + n.toLocaleString() + " left are bursts</button></div>" : "");
    if (!Claims.list.length) {
      body.innerHTML = html + '<p class="muted">No machine claims yet. They appear here once the nightly job has made them.</p>';
    } else if (!n) {
      body.innerHTML = html + '<p class="muted">' + (this.tab === "open" ? "Nothing left to review." : "Nothing answered yet.") + "</p>";
    } else {
      body.innerHTML = html + this.card(this.queue[this.at]);
    }
    this.wire();
  },

  card(c) {
    const rv = Labels.reviews.get(c.id);
    const answered = rv && rv.verdict !== "open";
    const rows = this.rows(c);
    const keepH = answered ? rv.keep : (this.keep && rows.some((r) => r.h === this.keep) ? this.keep : rows[0].h);
    rows.sort((a, b) => (a.h === keepH ? -1 : b.h === keepH ? 1 : 0));
    const diff = answered ? new Set(rv.diff || []) : this.diff;
    const cells = rows.map((r, i) => {
      const isKeep = r.h === keepH;
      const s = Labels.get(r.h) || EMPTY_LABELS;
      const bits = c.bits[r.h];
      return '<div class="rv-cell' + (isKeep ? " keep" : "") + (diff.has(r.h) ? " diffcell" : "") + '">' +
        '<button class="rv-img" data-open="' + i + '" aria-label="Open"><img alt=""></button>' +
        '<div class="rv-meta"><b>' + esc(this.kb(r)) + "</b> · " + esc((dateOf(r) || "no date")) + ' <span class="muted">(' + esc(this.src(r)) + ")</span>" +
        '<div class="muted small rv-path">' + esc(r.folder) + "/<b>" + esc(r.name) + "</b></div>" +
        (s.del ? '<div class="small">🗑 already marked to delete</div>' : "") + "</div>" +
        (isKeep ? '<div class="rv-tag">★ Keeper</div>'
          : "<div class=\"rv-sub\"><span class=\"muted small\">" + (bits != null ? bits + " bit" + (bits === 1 ? "" : "s") + " apart" : "") + "</span>" +
            (answered ? (diff.has(r.h) ? '<span class="small">not the same</span>' : (rv.same || []).includes(r.h) ? '<span class="small">copy</span>' : "")
              : '<button type="button" data-keep="' + esc(r.h) + '">Make keeper</button>' +
                '<label class="check small"><input type="checkbox" data-diff="' + esc(r.h) + '"' + (diff.has(r.h) ? " checked" : "") + "> Not the same</label>") + "</div>") +
        "</div>";
    }).join("");
    let foot;
    if (answered) {
      foot = '<p>' + esc(VERDICTS[rv.verdict] || rv.verdict) + ' <span class="muted">· ' + esc(rv.by) + ", " + esc(new Date(rv.t).toLocaleString()) + "</span></p>" +
        '<div class="rv-actions"><button id="rv-reopen">↶ Undo this answer</button></div>';
    } else {
      foot = '<p class="muted small">Suggested by ' + esc(c.by) + ": " + esc(c.why) + ". The other photos get the labels copy and 🗑 (nothing is moved or deleted).</p>" +
        '<div class="rv-actions"><button id="rv-same" class="primary">✓ Same picture</button>' +
        '<button id="rv-different">✗ Different</button><button id="rv-keep">≈ Keep both</button></div>' +
        '<div class="rv-actions"><button id="rv-prev"' + (this.at ? "" : " disabled") + '>‹ Back</button>' +
        '<button id="rv-trash">🗑 All trash</button>' +
        '<button id="rv-skip"' + (this.at < this.queue.length - 1 ? "" : " disabled") + ">Skip ›</button></div>";
    }
    return '<div class="rv-card"><div class="rv-row">' + cells + "</div>" + foot + "</div>";
  },

  wire() {
    $("#rv-back").onclick = () => UI.show("label");
    $("#rv-tab").onchange = (ev) => { this.tab = ev.target.value; this.at = 0; this.keep = null; this.diff.clear(); this.render(); };
    if ($("#rv-order")) $("#rv-order").onchange = (ev) => {
      this.order = ev.target.value;
      lsSet("photos_rv_order", this.order);
      if (this.order === "random") taskSeed("photos_rv_seed", true);
      this.at = 0;
      this.render();
    };
    if ($("#rv-undo")) $("#rv-undo").onclick = () => (this.bulk ? this.reopenAll() : this.reopen(this.last));
    // Every claim still open answered "Keep both" (burst) at once: two taps, as it is many.
    let armed = 0;
    if ($("#rv-allburst")) $("#rv-allburst").onclick = (ev) => {
      if (Date.now() - armed > 5000) {
        armed = Date.now();
        ev.target.textContent = "Tap again: " + this.queue.length.toLocaleString() + " answered “Keep both”";
        setTimeout(() => { if ($("#rv-allburst") && Date.now() - armed >= 5000) ev.target.textContent = "≈ All " + this.queue.length.toLocaleString() + " left are bursts"; }, 5100);
        return;
      }
      this.allBurst();
    };
    if (!this.queue.length) return;
    const c = this.queue[this.at];
    const shown = this.rows(c);
    const rv = Labels.reviews.get(c.id);
    const answered = rv && rv.verdict !== "open";
    const keepH = answered ? rv.keep : (this.keep && shown.some((r) => r.h === this.keep) ? this.keep : shown[0].h);
    shown.sort((a, b) => (a.h === keepH ? -1 : b.h === keepH ? 1 : 0));
    $$(".rv-cell").forEach((cell, i) => Thumbs.want($("img", cell), shown[i], "w480h320"));
    $$("[data-open]").forEach((b) => (b.onclick = () => UI.open(parseInt(b.dataset.open, 10), shown)));
    $$("[data-keep]").forEach((b) => (b.onclick = () => { this.keep = b.dataset.keep; this.render(); }));
    $$("[data-diff]").forEach((b) => (b.onchange = () => (b.checked ? this.diff.add(b.dataset.diff) : this.diff.delete(b.dataset.diff))));
    if (answered) {
      $("#rv-reopen").onclick = () => this.reopen(c.id);
      return;
    }
    $("#rv-same").onclick = () => this.decide("same");
    $("#rv-different").onclick = () => this.decide("different");
    // Bursts and edits (sepia, crops...): both stay, only the answer is recorded.
    $("#rv-keep").onclick = () => this.decide("keep");
    $("#rv-trash").onclick = () => this.decide("trash");
    $("#rv-prev").onclick = () => { this.at--; this.keep = null; this.diff.clear(); this.render(); };
    $("#rv-skip").onclick = () => { this.at++; this.keep = null; this.diff.clear(); this.render(); };
  },

  decide(verdict) {
    const c = this.queue[this.at];
    const rows = this.rows(c);
    const keepH = this.keep && rows.some((r) => r.h === this.keep) ? this.keep : rows[0].h;
    const copies = rows.filter((r) => r.h !== keepH);
    const diff = copies.filter((r) => this.diff.has(r.h)).map((r) => r.h);
    const same = verdict === "same" ? copies.filter((r) => !this.diff.has(r.h)) : [];
    if (verdict === "same" && !same.length) {
      UI.toast("Every copy is marked 'not the same': use Different");
      return;
    }
    // "trash": the whole group is junk (screenshots of documents...): every photo, keeper
    // included, gets 🗑 and no copy label.
    const trashed = (verdict === "trash" ? rows : same).filter((r) => !(Labels.get(r.h) || EMPTY_LABELS).del);
    if (same.length) Labels.addMany(same, "dup", { of: keepH, ref: c.id, on: true });
    if (trashed.length) Labels.addMany(trashed, "del", { on: true, ref: c.id });
    Labels.add(Index.byHash.get(keepH), "review", {
      ref: c.id, verdict, keep: keepH, same: same.map((r) => r.h), diff, trashed: trashed.map((r) => r.h),
    });
    this.last = c.id;
    this.bulk = null;
    this.keep = null;
    this.diff.clear();
    // No toast here: it covered the buttons for 3.5 s; the count and "Undo last" show the answer.
    this.render();
  },

  // "Keep both" on every open claim: only answers, no labels; one batch, so Undo takes them all back.
  allBurst() {
    const batch = "app-" + Date.now().toString(36);
    const list = this.queue.filter((c) => this.isOpen(c)).map((c) => {
      const keepH = this.rows(c)[0].h;
      return [Index.byHash.get(keepH), "review", { ref: c.id, verdict: "keep", keep: keepH, same: [], diff: [], trashed: [], bulk: "all-burst", batch }];
    });
    Labels.addEach(list);
    this.bulk = list.map(([, , f]) => f.ref);
    this.last = null;
    this.at = 0;
    UI.toast(list.length.toLocaleString() + " groups answered “Keep both”");
    this.render();
  },
  reopenAll() {
    const ids = (this.bulk || []).filter((id) => { const rv = Labels.reviews.get(id); return rv && rv.verdict === "keep"; });
    Labels.addEach(ids.map((id) => {
      const rv = Labels.reviews.get(id);
      const c = Claims.list.find((x) => x.id === id);
      return [Index.byHash.get(rv.keep) || this.rows(c)[0], "review", { ref: id, verdict: "open", keep: rv.keep, same: [], diff: [], trashed: [] }];
    }));
    this.bulk = null;
    UI.toast(ids.length.toLocaleString() + " answers taken back");
    this.render();
  },

  // Takes back an answer: the labels it added go, and the claim is open again.
  reopen(id) {
    const rv = Labels.reviews.get(id);
    const c = Claims.list.find((x) => x.id === id);
    if (!rv || !c) return;
    const rowsOf = (hs) => (hs || []).map((h) => Index.byHash.get(h)).filter(Boolean);
    Labels.addMany(rowsOf(rv.same), "dup", { of: rv.keep, ref: id, on: false });
    Labels.addMany(rowsOf(rv.trashed), "del", { on: false, ref: id });
    Labels.add(Index.byHash.get(rv.keep) || this.rows(c)[0], "review", { ref: id, verdict: "open", keep: rv.keep, same: [], diff: [], trashed: [] });
    UI.toast("Answer taken back");
    this.render();
  },
};

// "Failed to fetch" is the browser's word for no connection.
function friendlyError(e) {
  return /failed to fetch|networkerror|load failed/i.test(e.message || "") ? "no connection to Dropbox" : e.message;
}

async function syncNow(loud) {
  try {
    await Labels.push();
    await Labels.pull();
    UI.tagOptions();
    UI.syncBadge();
    Review.badge();
    if ($("#viewer").hidden && !$("#view-review").hidden) Review.render();
    if ($("#viewer").hidden && !$("#view-dates").hidden) Dates.render();
    if ($("#viewer").hidden && !$("#view-order").hidden && !Order.drag && !Order.sel.size) Order.render();
    if ($("#viewer").hidden) UI.hideDeleted();
    if (!Labels.dirty) { Labels.syncError = null; Labels.failures = 0; Labels.failSince = 0; UI.syncBadge(); }
    if (loud) UI.toast("Labels up to date");
  } catch (e) {
    Labels.syncError = friendlyError(e);
    UI.syncBadge();
    if (loud) UI.toast("Sync failed: " + e.message);
  }
}

// -- loading picture ---------------------------------------------------------
//
// The app icon's stack of prints, filling up: one print lands per step done,
// and the next one keeps dropping onto the stack while its step runs. The last
// print (with the picture) lands when everything is ready.
const Loader = {
  // [x, y, angle, colour] of each print, bottom first (icon-source.svg).
  CARDS: [[32.2, 38.8, -0.5, "#f8f5ee"], [33, 36.7, 1, "#d3c7ad"], [31.5, 34.6, -1.8, "#f4efe4"],
    [33.3, 32.5, 0.6, "#ddd2bc"], [32.1, 30.4, -1.4, "#efe7d6"], [33.4, 28.3, 1.6, "#d8cdb5"],
    [31.8, 26.2, -0.8, "#f1ebde"], [33.1, 24.1, 1.2, "#e6dcc7"], [32.5, 22, -1, "#f8f5ee"]],

  // A picture on every print: [sky, sun or moon, hills], mirrored every other
  // print; the top one is the icon's own.
  SCENES: [["#f7c59f", "#fff3c4", "#7a4e3a"], ["#2c3e66", "#f4f1de", "#14213d"], ["#bfe3c0", "#ffe066", "#2f7d32"],
    ["#ffd6e0", "#ff8fab", "#6d597a"], ["#a2d2ff", "#ffffff", "#3d5a80"], ["#e9c46a", "#f4a261", "#264653"],
    ["#cdeac0", "#f9c74f", "#577590"], ["#f4a259", "#ffe8a3", "#5b3a29"], ["#9fd0e0", "#f2b84b", "#1f5a55"]],

  // The picture with `done` prints landed (of 9) and the next one dropping.
  svg(done) {
    const cards = this.CARDS.map(([x, y, a, c], i) => {
      const cx = x + 21.5, cy = y + 21.5;
      const [sky, sun, hill] = this.SCENES[i];
      const flip = i % 2 ? ' transform="translate(40 0) scale(-1 1)"' : "";
      const scene = '<svg x="' + (x + 3.87) + '" y="' + (y + 3.87) + '" width="35.26" height="32.94" viewBox="0 0 40 30" preserveAspectRatio="xMidYMid slice">' +
        '<g' + flip + '><rect width="40" height="30" fill="' + sky + '"/><circle cx="29" cy="9" r="4.5" fill="' + sun + '"/>' +
        '<path d="M0 30V21L11 12L20 20L27 15L40 25V30Z" fill="' + hill + '"/></g></svg>';
      return '<g class="card' + (i < done ? " in" : i === done ? " next" : "") + '"><g transform="rotate(' + a + " " + cx + " " + cy + ')">' +
        '<rect x="' + (x + 0.5) + '" y="' + (y + 1.3) + '" width="43" height="43" rx="1.6" fill="#0c2a27" opacity="0.32"/>' +
        '<rect x="' + x + '" y="' + y + '" width="43" height="43" rx="1.6" fill="' + c + '"/>' + scene + "</g></g>";
    }).join("");
    return '<svg class="ldr" viewBox="18 12 72 80" aria-hidden="true"><rect x="18" y="12" width="72" height="80" rx="12" fill="#2b6f6a"/>' +
      cards + "</svg>";
  },

  // Start-up screen: step i of `steps` (0-based), with what is happening below.
  step(i, steps, text) {
    const box = $("#status");
    const done = Math.min(this.CARDS.length - 1, Math.round(i * (this.CARDS.length - 1) / steps));
    if (!$(".ldr", box)) box.innerHTML = this.svg(done) + '<div class="ldr-text"></div><div class="ldr-sub muted"></div>';
    else $$(".ldr .card", box).forEach((g, k) => { g.classList.toggle("in", k < done); g.classList.toggle("next", k === done); });
    $(".ldr-text", box).textContent = text;
    $(".ldr-sub", box).textContent = "Step " + Math.min(i + 1, steps) + " of " + steps;
  },

  // Start-up failed: the message and a button to start again.
  fail(text) {
    const box = $("#status");
    box.innerHTML = '<p class="warn">' + esc(text) + '</p><button class="primary" id="ldr-retry">Try again</button>';
    $("#ldr-retry").onclick = () => location.reload();
  },
};

// -- start ---------------------------------------------------------------------

function connectScreen() {
  const box = $("#connect");
  box.hidden = false;
  const steps = [
    ["viewer", "1. Connect the photos (read only)"],
    ["labels", "2. Connect the labels folder"],
  ];
  box.innerHTML = "<h2>Connect to Dropbox</h2><p>Log in with the photos' Dropbox account. Two steps, once per phone.</p>" +
    steps.map(([k, t]) => '<p><button class="primary" data-k="' + k + '"' + (Auth[k].isLinked() ? " disabled" : "") + ">" +
      t + (Auth[k].isLinked() ? " ✓" : "") + "</button></p>").join("");
  $$("[data-k]", box).forEach((b) => (b.onclick = () => Auth[b.dataset.k].startLogin()));
}

// Chrome's "Desktop site" lays the page out 980 px wide and shrinks it: say so.
function checkDesktopMode() {
  // Compare with the screen's side in the page's own orientation: an app opened
  // in landscape is wide without being a desktop site. Checked again on resize.
  const coarse = window.matchMedia("(pointer: coarse)").matches;
  const banner = $("#desktop-mode");
  const wide = window.innerWidth > window.innerHeight;
  const side = wide ? Math.max(screen.width, screen.height) : Math.min(screen.width, screen.height);
  banner.hidden = !(coarse && window.innerWidth > 1.5 * side);
  if (banner.hidden) return;
  // Chrome keeps "Desktop site" per site (all of ramon-astudillo.github.io)
  // and applies it to apps added to the home screen too.
  banner.textContent = "Chrome shows this site as a desktop site, so everything is tiny. In Chrome: ⋮ → Settings → " +
    "Site settings → Desktop site: remove this site from the list (or turn Desktop site off), then reopen the app.";
}

async function start() {
  checkDesktopMode();
  window.addEventListener("resize", checkDesktopMode);
  Labels.init();
  Bag.load();
  if (!Backend.mock) {
    try {
      await Auth.handleRedirect();
    } catch (e) {
      UI.toast(e.message);
    }
    if (!CONFIG.VIEWER_APP_KEY || !CONFIG.LABELS_APP_KEY) {
      $("#status").textContent = "Dropbox app keys missing in config.js (webapp/README.md).";
      return;
    }
    if (!Auth.viewer.isLinked() || !Auth.labels.isLinked()) {
      $("#status").hidden = true;
      connectScreen();
      return;
    }
  }
  askName(false);
  const STEPS = 7;
  Loader.step(0, STEPS, "Checking the photo list…");
  try {
    await Index.load((msg) => Loader.step(msg.startsWith("Offline") ? 1 : 0, STEPS, msg));
  } catch (e) {
    Loader.fail("Could not load the photo list: " + friendlyError(e));
    return;
  }
  Loader.step(1, STEPS, "Looking for photos waiting to be filed…");
  try {
    await Uploads.load();
  } catch (e) {
    UI.toast("Photos waiting to be filed: " + friendlyError(e));
  }
  Loader.step(2, STEPS, "Syncing labels…");
  UI.filterOptions();
  UI.restoreFilters();
  UI.syncBadge();
  UI.bagBadge();
  UI.colPickers();
  // With the logs kept from last time the app opens on them and syncs behind;
  // the first time on a phone it waits for them.
  if (await Labels.loadCache()) {
    UI.tagOptions();
    syncNow(false).then(() => {
      if ($("#viewer").hidden && !$("#view-stats").hidden) Stats.render();
    });
  } else {
    await syncNow(false);
  }
  Review.order = lsGet("photos_rv_order") || "big";
  Loader.step(3, STEPS, "Loading duplicate checks…");
  try {
    await Claims.load();
  } catch (e) {
    UI.toast("Machine claims: " + friendlyError(e));
  }
  Loader.step(4, STEPS, "Loading face groups…");
  try {
    await People.load();
  } catch (e) {
    UI.toast("Face groups: " + friendlyError(e));
  }
  Loader.step(5, STEPS, "Getting today's photo…");
  // CLIP vectors (about 20 MB the first time): in the background, then the
  // search offers Shows / Describe, and a search that needs them runs again.
  Clip.load().then(() => {
    if (!Clip.ready) return;
    Search.drawChips();
    const f = Search.filters();
    if (f.con || f.q || [].concat(f.sim || []).some((v) => v.endsWith(":subject"))) Search.run();
  }, (e) => UI.toast("Search by meaning: " + e.message));
  Review.badge();
  UI.tagOptions();
  UI.restoreFilters();
  // The start-up screen stays until today's photo is in (or its failure is shown there).
  await UI.today();
  Loader.step(6, STEPS, "Ready");
  $("#status").hidden = true;
  $("#app").hidden = false;
  Search.run();
  UI.show(lsGet("photos_view") === "search" ? "search" : "today", "start");
}

function wire() {
  $$("nav button").forEach((b) => (b.onclick = () => {
    UI.show(b.dataset.view);
    if (b.dataset.view === "today") UI.today(true);
  }));
  $("#filters").onsubmit = (ev) => {
    ev.preventDefault();
    Search.run();
  };
  // Clear all: dates, place and the added filters (order and Random stay).
  $("#filters").onreset = () => setTimeout(() => {
    Search.extra = [];
    Search.drawChips();
    Search.drawClear();
    Search.run();
  }, 0);
  // Any change searches again (the place box on Enter or leaving it).
  ["from", "to", "place"].forEach((n) => ($("#filters")[n].onchange = () => {
    Search.drawChips();
    Search.run();
  }));
  $("#clear-dates").onclick = () => {
    $("#filters").from.value = "";
    $("#filters").to.value = "";
    Search.drawChips();
    Search.run();
  };
  $("#sort").onchange = () => Search.run();
  $("#closeness").innerHTML = CLOSENESS.map(([v, tx]) => '<option value="' + v + '">' + tx + "</option>").join("");
  $("#closeness").value = "1";
  $("#closeness").onchange = () => Search.run();
  $("#random").onchange = () => { $("#variety").hidden = !$("#random").checked; Search.run(); };
  $("#variety").onchange = () => { lsSet("photos_variety", $("#variety").value); Search.run(); };
  $("#variety").value = VARIETY[lsGet("photos_variety")] || lsGet("photos_variety") === "event" ? lsGet("photos_variety") : "";
  $("#variety").hidden = !$("#random").checked;
  $("#addf-field").onchange = (ev) => Search.addField(ev.target.value);
  $("#resample").onclick = () => ($("#random").checked ? Search.run(true) : Search.showBatch(Search.page + 1, true));
  $("#pagesize").value = String(Search.size());
  $("#pagesize").onchange = (ev) => {
    lsSet("photos_pagesize", ev.target.value);
    Search.run();
  };
  $("#batch").onchange = (ev) => Search.showBatch(parseInt(ev.target.value, 10), true);
  $("#batch-prev").onclick = () => Search.showBatch(Search.page - 1, true);
  $("#batch-next").onclick = () => Search.showBatch(Search.page + 1, true);
  $("#bagbtn").onclick = () => UI.show("bag");
  $("#bag-all").onclick = () => {
    const rows = Search.found || [];
    const k = Bag.add(rows);
    UI.toast(k ? k.toLocaleString() + " added to the bag (" + Bag.count().toLocaleString() + " in it)" : "All " + rows.length.toLocaleString() + " are in the bag already");
    $$("#grid .tile").forEach((tl) => UI.tileBadges(tl, $("#grid")._rows[tl.dataset.i]));
  };
  window.addEventListener("popstate", (ev) => UI.onBack(ev));
  // The page never scrolls (only <main> does): whatever moved it (the keyboard closing,
  // a field brought into view) is put back once no field is being typed in.
  const typing = () => { const el = document.activeElement; return !!el && /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName); };
  const unshift = () => { if (!typing() && (window.scrollY || window.scrollX)) window.scrollTo(0, 0); };
  window.addEventListener("scroll", unshift);
  document.addEventListener("focusout", () => setTimeout(unshift, 150));
  if (window.visualViewport) window.visualViewport.addEventListener("resize", () => setTimeout(unshift, 150));
  Order.init();
  $("#bag-order").onclick = () => UI.show("order");
  // Every sheet opening or closing, however it happens, keeps its history entry in step.
  new MutationObserver(() => UI.syncLayer()).observe($("#sheet"), { attributes: true, attributeFilter: ["hidden"] });
  document.addEventListener("click", (ev) => {
    if (UI.swallowClick && Date.now() < UI.swallowClick) {
      UI.swallowClick = 0;
      ev.stopPropagation();
      ev.preventDefault();
    }
  }, true);
  $("#v-bag").onclick = () => UI.toggleBag();
  $$("[data-batch]").forEach((b) => (b.onclick = () => UI.batch(b.dataset.batch, b.dataset.on === "1")));
  $("#bag-undo").onclick = () => UI.undoLast();
  $$("[data-bset]").forEach((b) => (b.onclick = () => UI.batchSet(b.dataset.bset)));
  $("#bag-del").onclick = () => UI.batchDel();
  $$("[data-flag]").forEach((b) => (b.onclick = () => UI.batchFlag(b.dataset.flag)));
  $("#bag-gif").onclick = () => Gif.sheet();
  $("#up-pick").onclick = () => $("#up-file").click();
  $("#up-file").onchange = async () => {
    const files = Array.from($("#up-file").files);
    $("#up-file").value = "";
    if (!files.length) return;
    $("#up-pick").disabled = true;
    try {
      const rows = await Uploads.add(files, (m) => ($("#up-status").textContent = m));
      UI.renderUploads(rows.length + (rows.length === 1 ? " file" : " files") + " uploaded.");
    } catch (e) {
      UI.renderUploads("Upload stopped: " + friendlyError(e));
    }
    $("#up-pick").disabled = false;
  };
  $("#up-bag").onclick = () => {
    const rows = Uploads.rows.filter((r) => !(Labels.get(r.h) || {}).del);
    const n = Bag.add(rows);
    UI.toast(n + " put in the bag: set the date, people or event on all from there.");
    UI.show("bag");
  };
  $("#bag-keep").onchange = (ev) => lsSet("photos_bag_keep", ev.target.checked ? "1" : "0");
  $("#bag-empty").onclick = () => {
    const b = $("#bag-empty");
    if (!b.classList.contains("on")) {
      b.classList.add("on");
      b.textContent = "Tap again to empty (labels stay)";
      setTimeout(() => { b.classList.remove("on"); b.textContent = "Empty bag"; }, 3000);
      return;
    }
    b.classList.remove("on");
    b.textContent = "Empty bag";
    Bag.clear();
    UI.renderBag();
  };
  $("#sync").onclick = () => syncNow(true);
  $("#v-close").onclick = () => UI.close();
  $("#v-prev").onclick = () => UI.step(-1);
  $("#v-next").onclick = () => UI.step(1);
  $("#v-fav").onclick = () => {
    const s = Labels.get(UI.list[UI.at].h);
    UI.label("fav", { on: !(s && s.fav) });
  };
  $("#v-infobtn").onclick = () => UI.info();
  $("#v-search").onclick = () => UI.searchFrom();
  $("#v-baddate").onclick = () => {
    const s = Labels.get(UI.list[UI.at].h);
    UI.label("baddate", { on: !(s && s.baddate) });
  };
  $("#v-del").onclick = () => {
    const s = Labels.get(UI.list[UI.at].h);
    UI.label("del", { on: !(s && s.del) });
  };
  // A quarter turn clockwise per tap; four taps bring it back (D36).
  $("#v-download").onclick = () => UI.download();
  $$("[data-ask]").forEach((b) => (b.onclick = () => UI.ask(b.dataset.ask)));
  document.addEventListener("keydown", (ev) => {
    if ($("#viewer").hidden || !$("#sheet").hidden) return;
    if (ev.key === "ArrowLeft") UI.step(-1);
    else if (ev.key === "ArrowRight") UI.step(1);
    else if (ev.key === "Escape") UI.close();
  });
  Zoom.wire($("#v-media"));
  window.addEventListener("online", () => syncNow(false));
  Update.check(false);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible" && !$("#app").hidden) syncNow(false);
    if (document.visibilityState === "visible" && Date.now() - Update.last > 15 * 60 * 1000) Update.check(false);
    if (document.visibilityState === "hidden") Labels.push();
  });
}

if ("serviceWorker" in navigator && !new URLSearchParams(location.search).has("mock")) {
  navigator.serviceWorker.register("sw.js").catch(() => {});
}
if (MIXED && !sessionStorage.getItem("photos_heal")) {
  // Files of different versions: start over from the server, once per session.
  sessionStorage.setItem("photos_heal", "1");
  document.body.insertAdjacentHTML("afterbegin", '<p style="padding:16px">Updating the app…</p>');
  dropOwnCaches().finally(reloadFresh);
} else {
  if (!MIXED) sessionStorage.removeItem("photos_heal");
  wire();
  start();
  if (MIXED) UI.toast("App files are of different versions: Settings → Update, or reopen the app.");
}
