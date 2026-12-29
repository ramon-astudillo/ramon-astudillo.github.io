const Backend = new URLSearchParams(location.search).has("mock") ? MockBackend : DropboxBackend;

const SHELL_URLS = ["./", "./index.html", "./config.js", "./dropbox.js", "./app.js", "./sw.js", "./manifest.json"];
const APP_JS_VERSION = "175";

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

function takeLink() {
  const m = location.hash.match(/^#p=([0-9a-f]{64})$/);
  if (location.hash) history.replaceState(history.state, "", location.pathname + location.search);
  return m ? m[1] : "";
}
let LINK = takeLink();

async function reloadFresh() {
  const bust = "_=" + Date.now();
  await Promise.all(SHELL_URLS.map((u) => fetch(u, { cache: "reload" }).catch(() => {})));
  const mock = new URLSearchParams(location.search).has("mock");
  location.replace("./?" + (mock ? "mock&" : "") + bust + (LINK ? "#p=" + LINK : ""));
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
  try { localStorage.setItem(key, value); } catch (e) {  }
}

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

const Index = {
  rows: [],
  byHash: new Map(),
  built: "",

  fresh: null,

  freshKeys: new Set(),

  async compareWithLast(rev) {
    if (rev === null) return;
    const last = await Store.get("kv", "seen");
    if (last && last.rev === rev) {
      this.freshKeys = new Set(last.added ? last.added.split(",") : []);
      return;
    }
    let added = [];
    if (last) {
      const old = new Set(last.keys.split(","));
      added = this.rows.filter((r) => !old.has(r.h.slice(0, 12)));
      const videos = added.filter((r) => r.k === "video").length;
      if (added.length) this.fresh = { photos: added.length - videos, videos, since: last.built || "" };
    }
    this.freshKeys = new Set(added.map((r) => r.h.slice(0, 12)));
    await Store.put("kv", "seen", { rev, built: this.built, keys: this.rows.map((r) => r.h.slice(0, 12)).join(","),
      added: Array.from(this.freshKeys).join(","), since: last ? last.built || "" : "" });
  },

  freshText() {
    const f = this.fresh;
    if (!f) return "";
    const n = (k, one, many) => (k ? k + " new " + (k === 1 ? one : many) : "");
    return [n(f.photos, "photo", "photos"), n(f.videos, "video", "videos")].filter(Boolean).join(", ") +
      (f.since ? " since the list of " + f.since.slice(0, 10) : " since last time");
  },

  async load(onStatus, revP, quick) {
    let rev = null;
    const cached = await Store.get("kv", "index");
    if (quick && cached) rev = cached.rev;
    else {
      try {
        rev = await (revP || Backend.indexRev());
      } catch (e) {
        onStatus("Offline: using the saved photo list");
      }
    }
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

        ex: r[col.ex] || "", exs: r[col.exs] || "", exr: r[col.exr] || "", cam: r[col.cam] || "",
        nd: r[col.nd] || "", cm: r[col.cm] || "", op: r[col.op] || "", osrc: r[col.osrc] || "",

        ad: r[col.ad] || "",
        name: p.slice(p.lastIndexOf("/") + 1),
        folder: p.slice(0, p.lastIndexOf("/")),
      };
    });
    this.byHash = new Map(this.rows.map((r) => [r.h, r]));
    await this.compareWithLast(rev);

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

const VIDEO_EXT = /\.(mp4|mov|m4v|3gp|avi|mkv|mpg|mpeg)$/i;
const Uploads = {
  rows: [],

  async load(entriesP) {
    const entries = await (entriesP || Backend.listWaiting());
    const old = new Set(this.rows);
    Index.rows = Index.rows.filter((r) => !old.has(r));
    this.rows = entries.filter((e) => !Index.byHash.has(e.content_hash) || old.has(Index.byHash.get(e.content_hash)))
      .map((e) => this.row(e));
    old.forEach((r) => { if (Index.byHash.get(r.h) === r) Index.byHash.delete(r.h); });

    this.rows.forEach((r) => Index.byHash.set(r.h, r));
  },

  row(e) {
    const p = e.path_display;
    return { p, h: e.content_hash, s: e.size, d: "", ds: "", k: VIDEO_EXT.test(e.name) ? "video" : "photo",
      pat: "", dev: "", al: "", ex: "", exs: "", exr: "", cam: "", nd: "", cm: (e.client_modified || "").slice(0, 10),
      op: "", osrc: "", name: e.name, folder: p.slice(0, p.lastIndexOf("/")), fi: -1, up: true };
  },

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

      const r = this.row({ ...md, path_display: CONFIG.APP_FOLDER + md.path_display, name: md.name || md.path_display.split("/").pop() });
      this.rows.push(r);
      Index.byHash.set(r.h, r);
      done.push(r);
    }
    return done;
  },
};

const SIM_BANDS = { copy: [0, 4, "copies"], moment: [5, 14, "same moment"] };

const VARIETY = { copy: 4 };

function popcount32(x) {
  x -= (x >>> 1) & 0x55555555;
  x = (x & 0x33333333) + ((x >>> 2) & 0x33333333);
  return (((x + (x >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
}
const Sim = {

  dist(a, b) {
    if (a.fi < 0 || b.fi < 0) return 99;
    return popcount32(Index.fpHi[a.fi] ^ Index.fpHi[b.fi]) + popcount32(Index.fpLo[a.fi] ^ Index.fpLo[b.fi]);
  },

  band(row, key) {
    const [lo, hi] = SIM_BANDS[key] || SIM_BANDS.moment;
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
};

const Events = {};

Events.span = function (rows, dOf, keep) {
  let lo = "", hi = "";
  for (const r of rows) {
    if ((Labels.get(r.h) || EMPTY_LABELS).baddate && !(keep && keep(r))) continue;
    if (dateBound(Labels.get(r.h))) continue;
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

const GROUP_WINDOW = 300;
const GROUP_NAME = { event: "one per event", copy: "no copies", scene: "one per scene" };

const SCENE_MIN = 30, SCENE_COS = 0.85;

function minuteOf(r) {
  const d = dateOf(r);
  if (!d || d.length < 16) return null;
  const t = Date.parse(d.slice(0, 10) + "T" + d.slice(11, 16) + ":00Z");
  return isNaN(t) ? null : t / 60000;
}

function clipCos(i, j) {
  const v = Clip.vec, d = Clip.dim, a = i * d, b = j * d;
  let s = 0, na = 0, nb = 0;
  for (let k = 0; k < d; k++) { const x = v[a + k], y = v[b + k]; s += x * y; na += x * x; nb += y * y; }
  return na && nb ? s / Math.sqrt(na * nb) : 0;
}

function grouped(rows, variety, members) {
  const join = (keep, r) => { if (members) { if (!members.has(keep.h)) members.set(keep.h, [keep]); if (keep !== r) members.get(keep.h).push(r); } };
  if (variety === "event") {
    const used = new Map();
    return rows.filter((r) => {
      const s = Labels.get(r.h), id = s && s.event;
      if (!id) return true;
      if (used.has(id)) { join(used.get(id), r); return false; }
      used.set(id, r);
      join(r, r);
      return true;
    });
  }
  if (variety === "scene") {
    if (!Clip.ready) return rows;

    const out = [];
    let win = [];
    for (const r of rows) {
      const m = minuteOf(r), ci = Clip.rows.get(r.h);
      if (m === null || ci === undefined) { out.push(r); join(r, r); continue; }
      win = win.filter((w) => m - w[1] <= SCENE_MIN);
      let best = null, bc = SCENE_COS;
      for (const w of win) { const c = clipCos(w[2], ci); if (c >= bc) { bc = c; best = w[0]; } }
      if (best) join(best, r);
      else { out.push(r); join(r, r); win.push([r, m, ci]); }
    }
    return out;
  }
  const t = VARIETY[variety];
  if (t === undefined) return rows;
  const out = [];
  for (const r of rows) {
    let at = -1;
    if (r.fi >= 0) for (let i = out.length - 1, j = 0; i >= 0 && j < GROUP_WINDOW; i--) {
      if (out[i].fi < 0) continue;
      j++;
      if (Sim.dist(out[i], r) <= t) { at = i; break; }
    }
    if (at < 0) { out.push(r); join(r, r); } else join(out[at], r);
  }
  return out;
}

const CLOSENESS = [["0.05", "Closest 0.05%"], ["0.1", "Closest 0.1%"], ["0.25", "Closest 0.25%"], ["0.5", "Closest 0.5%"],
  ["1", "Closest 1%"], ["2", "Closest 2%"], ["5", "Closest 5%"], ["10", "Closest 10%"], ["25", "Closest 25%"]];

const AROUND = [[0, "same day"], [1, "1 day"], [3, "3 days"], [7, "1 week"], [14, "2 weeks"], [30, "1 month"], [90, "3 months"], [365, "1 year"]];
const CLIP_NEAR = 200;
const Clip = {
  ready: false,
  rows: null,
  vec: null,
  dim: 512,
  concepts: [],
  texts: new Map(),
  model: null,

  loading: false,
  async load(revP) {
    this.loading = true;
    try { await this.read(revP); } finally { this.loading = false; }
  },
  async read(revP) {
    let rev = null;
    try {
      rev = await (revP || Backend.clipRev());
    } catch (e) {  }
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

  scores(q) {
    const n = this.rows.size, d = this.dim, v = this.vec, out = new Float32Array(n);
    for (let i = 0, o = 0; i < n; i++, o += d) {
      let s = 0;
      for (let k = 0; k < d; k++) s += v[o + k] * q[k];
      out[i] = s;
    }
    return out;
  },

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
      this.model.catch(() => (this.model = null));
    }
    return this.model;
  },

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
    if (f.like) {

      const c = new Float32Array(this.dim);
      let k = 0;
      for (const h of Bag.set) {
        const v = this.photoVec(h);
        if (!v) continue;
        for (let j = 0; j < this.dim; j++) c[j] += v[j];
        k++;
      }
      if (k) {
        parts.push(this.unit(c));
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

const NO_ALBUM = "(no album)";

const NO_TAG = "(no tag)", NO_PERSON = "(no one)";

const SOMEONE = "(someone)", UNKNOWN_PERSON = "(unknown)";
const PERSON_ANY = [NO_PERSON, SOMEONE, UNKNOWN_PERSON];

const EMPTY_LABELS = Object.freeze({ rot: 0, fav: false, del: false, baddate: false, dateTo: "", approx: false, rel: "", tags: new Set(), albums: new Set(), event: "", people: new Set(), spots: new Map(), faces: new Map(), unknown: new Set(), date: "", place: null, move: "", dup: "", seq: null });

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
    if (!this.set.size && typeof Search !== "undefined") { Search.likeSeen = new Set(); Search.likeShown = new Set(); }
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

  rows() {
    const rows = this.hashes.map((h) => Index.byHash.get(h))
      .filter((r) => r && !(Labels.get(r.h) || {}).del);
    sortRows(rows, "old");
    return rows;
  },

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
  own: [],
  others: {},
  reviews: new Map(),
  ptags: new Map(),
  rels: new Map(),
  trules: new Map(),
  fages: new Map(),
  fpri: new Map(),
  fbunch: new Map(),
  state: new Map(),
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

  revs: {},
  async loadCache() {
    const c = await Store.get("kv", "labelfiles");
    if (!c) return false;
    this.revs = c.revs || {};
    this.others = c.others || {};
    this.replay();
    return true;
  },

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

    const names = new Set(files.map((f) => f.name));
    for (const k of Object.keys(this.others)) if (!names.has(k)) { delete this.others[k]; delete this.revs[k]; othersChanged = true; }
    if (changed.length || othersChanged) await Store.put("kv", "labelfiles", { revs: this.revs, others: this.others });
    this.lastSync = new Date();
    if (changed.length || othersChanged) this.replay();
  },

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

  addMany(rows, op, fields) {
    this.addEach(rows.map((row) => [row, op, fields]));
  },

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
    this.rels = new Map();
    this.trules = new Map();
    this.fages = new Map();
    this.fpri = new Map();
    this.fbunch = new Map();
    let all = this.own;
    for (const k in this.others) all = all.concat(this.others[k]);
    all.sort(byTime).forEach((e) => this.applyOne(e));
  },

  get(h) {
    return this.state.get(h) || null;
  },

  applyOne(e) {
    this.applied = (this.applied || 0) + 1;

    if (e.op === "review") {
      this.reviews.set(e.ref, e);
      return;
    }

    if (e.op === "ptag") {
      if (!this.ptags.has(e.name)) this.ptags.set(e.name, new Set());
      const ts = this.ptags.get(e.name);
      if (e.on) ts.add(e.tag); else ts.delete(e.tag);
      return;
    }

    if (e.op === "fbunch") {
      if (e.bunch) this.fbunch.set(e.k, e.bunch); else this.fbunch.delete(e.k);
      return;
    }
    if (e.op === "fpri") {
      if (e.pri == null) this.fpri.delete(e.k); else this.fpri.set(e.k, +e.pri);
      return;
    }
    if (e.op === "fage") {
      this.fages.set(e.a + "|" + e.b, e.rel || "");
      return;
    }

    if (e.op === "trule") {
      if (e.on) this.trules.set(e.id, { people: e.people || [], rel: e.rel, d: e.d, by: e.by, t: e.t });
      else this.trules.delete(e.id);
      return;
    }

    if (e.op === "rel") {
      this.rels.set(e.name + "\t" + e.rel + "\t" + e.to, !!e.on);
      return;
    }
    let s = this.state.get(e.h);
    if (!s) {
      s = { rot: 0, fav: false, del: false, baddate: false, dateTo: "", approx: false, rel: "", tags: new Set(), albums: new Set(), event: "", people: new Set(), spots: new Map(), faces: new Map(), unknown: new Set(), date: "", place: null, move: "", dup: "", seq: null, last: null };
      this.state.set(e.h, s);
    }
    if (e.op === "fav") s.fav = !!e.on;
    else if (e.op === "del") s.del = !!e.on;

    else if (e.op === "baddate") s.baddate = !!e.on;
    else if (e.op === "tag") e.on ? s.tags.add(e.tag) : s.tags.delete(e.tag);

    else if (e.op === "album") e.on ? s.albums.add(e.album) : s.albums.delete(e.album);

    else if (e.op === "event") { if (e.on) s.event = e.event; else if (s.event === e.event) s.event = ""; }

    else if (e.op === "person") {
      if (e.on) s.people.add(e.name); else s.people.delete(e.name);
      if (e.on && e.x != null) s.spots.set(e.name, { x: e.x, y: e.y }); else s.spots.delete(e.name);
    }

    else if (e.op === "face") {
      s.faces.delete(e.n);
      s.unknown.delete(e.n);
      if (e.on && e.unknown) s.unknown.add(e.n);
      else if (e.on && e.name) s.faces.set(e.n, e.name);
    }

    else if (e.op === "date") {
      s.date = e.d || "";
      s.rel = (e.d && (e.rel === "after" || e.rel === "before") && e.rel) || "";
      s.dateTo = (e.d && !s.rel && e.to) || "";
      s.approx = !!(e.d && e.approx);
    }

    else if (e.op === "place") s.place = placeOf(e);
    else if (e.op === "move") s.move = e.to || "";

    else if (e.op === "dup") s.dup = e.on ? e.of : "";

    else if (e.op === "rot") s.rot = (((e.deg | 0) % 360) + 360) % 360;

    else if (e.op === "seq") s.seq = e.line ? { line: e.line, pos: +e.pos || 0 } : null;

    else if (e.op === "fseq") {
      if (!s.fseq) s.fseq = new Map();
      if (e.line) s.fseq.set(e.n, { line: e.line, pos: +e.pos || 0 }); else s.fseq.delete(e.n);
    }
    s.last = e;
  },

  allTags() {
    const n = new Map();
    for (const s of this.state.values()) for (const t of s.tags) n.set(t, (n.get(t) || 0) + 1);
    for (const ts of this.ptags.values()) for (const t of ts) if (!n.has(t)) n.set(t, 0);
    return Array.from(n.keys()).sort((a, b) => n.get(b) - n.get(a) || a.localeCompare(b));
  },

  personTags(name) {
    const out = new Set(), k = People.canon(name);
    for (const [n, ts] of this.ptags) if (People.canon(n) === k) for (const t of ts) out.add(t);
    return out;
  },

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

      const parts = [s.place.country, s.place.city, s.place.addr].filter(Boolean);
      for (let i = 1; i <= parts.length; i++) n.add(parts.slice(0, i).join(" > "));
    }
    return Array.from(n).sort();
  },

  placeParts(k) {
    const n = new Set();
    for (const s of this.state.values()) if (s.place && s.place[k]) n.add(s.place[k]);
    return Array.from(n).sort();
  },
};

function byTime(a, b) {
  return a.t < b.t ? -1 : a.t > b.t ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function folderDate(p) {
  const m = p.match(/^\/Pictures\/((?:19|20)\d\d)(?:\/(0[1-9]|1[0-2]))?(?:\/|$)/i);
  return m ? [m[1], m[2] || null] : null;
}

const agrees = (date, fd) => !!(date && fd && date.slice(0, 4) === fd[0] && (!fd[1] || date.slice(5, 7) === fd[1]));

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

function dateText(s) {
  if (!s || !s.date) return "";
  return (s.approx ? "about " : "") + (s.rel ? s.rel + " " : "") + s.date + (s.dateTo ? " – " + s.dateTo : "");
}

function dateBound(s) {
  return !!(s && s.date && s.rel);
}

function dateFields(s) {
  return s && s.date ? Object.assign({ d: s.date }, s.dateTo ? { to: s.dateTo } : {}, s.rel ? { rel: s.rel } : {}, s.approx ? { approx: true } : {}) : { d: "" };
}
function dayShift(d, n) {
  const t = new Date(d + "T12:00:00Z");
  t.setUTCDate(t.getUTCDate() + n);
  return t.toISOString().slice(0, 10);
}

function placeText(p) {
  if (!p) return "";
  return [p.country, p.city, p.addr].filter(Boolean).join(" > ") || (p.lat != null ? p.lat + ", " + p.lon : "");
}

function placeOf(e) {
  let country = e.country || "", city = e.city || "", addr = e.addr || "";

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

function placeFields(p) {
  if (!p) return { place: "" };
  const o = { place: placeText(p) };
  ["country", "city", "addr"].forEach((k) => { if (p[k]) o[k] = p[k]; });
  if (p.lat != null) { o.lat = p.lat; o.lon = p.lon; }
  return o;
}
const DATE_OK = /^(18|19|20)\d\d(-(0[1-9]|1[0-2])(-(0[1-9]|[12]\d|3[01]))?)?$/;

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

const PlaceInput = {
  html(p) {
    p = p || {};
    return '<input name="country" list="dl-countries" placeholder="Country" autocomplete="off" value="' + esc(p.country || "") + '">' +
      '<input name="city" list="dl-cities" placeholder="City or town" autocomplete="off" value="' + esc(p.city || "") + '">' +
      '<input name="addr" list="dl-addrs" placeholder="Address or place (a street, a beach, a house)" autocomplete="off" value="' + esc(p.addr || "") + '">' +
      '<input name="coords" placeholder="Coordinates: 38.71, -9.13" value="' + esc(p.lat != null ? p.lat + ", " + p.lon : "") + '">' +
      '<p class="muted small">Fill in only what you know: a country alone is fine. Coordinates put it on the map.</p>';
  },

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

function dateOf(row) {
  const s = Labels.get(row.h);
  return (s && s.date) || row.d;
}

function monthOf(row) {
  const d = dateOf(row) || "";
  return d.length >= 7 ? d.slice(0, 7) : d.slice(0, 4) || "No date";
}

const FIELDS = [
  { key: "tags", name: "Tag", neg: true, multi: true },

  { key: "people", name: "Person", neg: true, multi: true },

  { key: "place", name: "Place", neg: true, text: "Place contains, e.g. Lisbon" },
  { key: "label", name: "Label", neg: true },
  { key: "album", name: "Folder", neg: true },
  { key: "kind", name: "Type" },

  { key: "like", name: "Like the bag", flag: true, clip: true },
  { key: "ev", name: "Date evidence", neg: true },
  { key: "undated", name: "Date unknown", flag: true },
  { key: "pat", name: "Name pattern", neg: true },
  { key: "dev", name: "Device", neg: true },

  { key: "added", name: "Added" },

  { key: "ym", name: "Month" },
  { key: "regex", name: "File name", neg: true, text: "Regex, e.g. ^/Pictures/2014/0[78]" },

  { key: "sim", name: "Similar to", photo: true },

  { key: "grp", name: "Group of", photo: true },

  { key: "md", name: "Day of the year", text: "MM-DD, e.g. 09-13" },

  { key: "event", name: "Event", neg: true },

  { key: "fg", name: "Faces", neg: true },

  { key: "con", name: "Shows", clip: true },
  { key: "q", name: "Describe", text: "Words, e.g. street musicians", clip: true },
];
const FIELD = new Map(FIELDS.map((x) => [x.key, x]));

const FIND_KEYS = new Set(["tags", "people", "event", "album"]);

const LABEL_TEST = {
  fav: (s) => !!(s && s.fav),
  del: (s) => !!(s && s.del),
  baddate: (s) => !!(s && s.baddate),
  date: (s) => !!(s && s.date),
  place: (s) => !!(s && s.place),
  tagged: (s) => !!(s && s.tags.size),
  none: (s) => !(s && (s.fav || s.del || s.baddate || s.tags.size || s.event || s.people.size || s.date || s.place || s.move)),
};

const EV_TEST = {
  conflict: (r) => {
    const fd = folderDate(r.p);
    return !!(fd && ((r.ex && !agrees(r.ex, fd)) || (r.nd && !agrees(r.nd, fd))));
  },
  distrusted: (r) => r.exs === "suspicious",
  folderonly: (r) => r.ds === "folder",
};

const Search = {
  extra: [],

  base(skip) {
    const f = this.filters(skip);
    if (skip >= 0 && this.extra[skip].key === "label") f.showdel = true;
    if (f.regex && !validRegex(f.regex)) return Index.rows;
    return this.match(f);
  },

  choices(key, rows) {
    rows = rows || Index.rows;
    const tally = (get) => {
      const n = new Map();
      for (const r of rows) for (const v of get(r)) if (v) n.set(v, (n.get(v) || 0) + 1);
      return n;
    };
    const most = (n) => Array.from(n).sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0])));
    const counted = (pairs, pre) => pairs.map(([v, n]) => [v, (pre || "") + v + " (" + n.toLocaleString() + ")"]);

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
      const anyTag = new Set(); for (const set of tp.values()) for (const h of set) anyTag.add(h);
      const none = rows.reduce((c, r) => c + (anyTag.has(r.h) ? 0 : 1), 0);
      return (none ? [[NO_TAG, "No tag (" + none.toLocaleString() + ")"]] : []).concat(counted(most(n)));
    }

    if (key === "people") {
      const all = rows === Index.rows, here = all ? null : new Set(rows.map((r) => r.h));
      const inRows = (set) => { if (all) return set.size; let c = 0; for (const h of set) if (here.has(h)) c++; return c; };
      const n = { [NO_PERSON]: 0, [SOMEONE]: 0, [UNKNOWN_PERSON]: 0 };
      for (const r of rows) for (const v of PERSON_ANY) if (People.anyTest(v, r.h)) n[v]++;
      return [[SOMEONE, "Someone"], [UNKNOWN_PERSON, "Unknown (faces, nobody named)"], [NO_PERSON, "No one (no face found)"]]
        .filter(([v]) => n[v]).map(([v, t]) => [v, t + " (" + n[v].toLocaleString() + ")"])

        .concat(counted(most(new Map(Array.from(People.everyone(), ([n, p]) => [n, inRows(p.photos)]).filter(([, c]) => c)))));
    }
    if (key === "label") {

      const t = (v) => (r) => { const s = lab(r); return (v === "del" || !(s && s.del)) && LABEL_TEST[v](s); };
      return fixed([["fav", "♥ Favourites"], ["del", "🗑 Marked to delete"], ["baddate", "🕓? Date looks wrong"],
        ["date", "Date set by hand"], ["place", "With a place"], ["tagged", "Tagged"], ["none", "No labels"]]
        .map(([v, tx]) => [v, tx, t(v)]));
    }
    if (key === "album") return fixed([["dated", "Dated folders only", (r) => !r.al]]).concat(counted(most(tally((r) => [r.al])), "Undated folder: "));
    if (key === "kind") return fixed([["photo", "Photos", (r) => r.k === "photo"], ["video", "Videos", (r) => r.k === "video"]]);
    if (key === "ev") return fixed([["conflict", "Camera or name date disagrees with folder", EV_TEST.conflict],
      ["distrusted", "Camera date not trusted", EV_TEST.distrusted], ["folderonly", "Date from the folder only", EV_TEST.folderonly]]);

    if (key === "sim") return this.extra.filter((x) => x.key === "sim").flatMap((x) => {
      const h = x.value.split(":")[0], r = Index.byHash.get(h);
      return Object.keys(SIM_BANDS).map((k) => [h + ":" + k, (r ? r.name : h.slice(0, 8)) + " · " + SIM_BANDS[k][2] + " (" + SIM_BANDS[k][0] + "–" + SIM_BANDS[k][1] + " bits)"])
        .concat(Clip.ready ? [[h + ":subject", (r ? r.name : h.slice(0, 8)) + " · same subject (by meaning)"]] : []);
    });
    if (key === "grp") return this.extra.filter((x) => x.key === "grp").map((x) => {
      const [h, v] = x.value.split(":"), r = Index.byHash.get(h);
      return [x.value, (r ? r.name : h.slice(0, 8)) + " · " + (GROUP_NAME[v] || v).replace(/^one per |^no /, "") + " (" + this.groupSet(x.value).size.toLocaleString() + ")"];
    });
    if (key === "con") return Clip.concepts.map((c) => [c.text, c.text]);
    if (key === "event") return counted(most(tally((r) => { const s = lab(r); return s && !s.del ? [s.event] : []; })));
    if (key === "fg") {
      const fs = People.faceSize(), size = (r) => fs.get(r.h) || 0;
      return fixed([["close", "Close-up", (r) => size(r) >= FACE_CLOSE], ["fore", "Person in the foreground", (r) => size(r) >= FACE_FORE],
        ["any", "Any face found", (r) => size(r) > 0], ["none", "No face found", (r) => !size(r)]]);
    }
    if (key === "added") {
      const latest = rows.reduce((c, r) => c + (Index.freshKeys.has(r.h.slice(0, 12)) ? 1 : 0), 0);

      const days = Array.from(tally((r) => [r.ad])).sort((a, b) => b[0].localeCompare(a[0])).slice(0, 60);
      let run = 0;
      const since = days.map(([d, n]) => ["d:" + d, "Since " + d + " (" + (run += n).toLocaleString() + ")"]);
      return (latest ? [["latest", "New in the latest list (" + latest.toLocaleString() + ")"]] : []).concat(since);
    }
    if (key === "ym") return counted(Array.from(tally((r) => [monthOf(r)])).sort((a, b) => b[0].localeCompare(a[0])));
    if (key === "pat") return counted(most(tally((r) => [r.pat])));
    if (key === "dev") return counted(most(tally((r) => [r.dev])));
    return [];
  },

  filters(skip) {
    const form = $("#filters");

    const from = isoBound(form.from.value, false), to = isoBound(form.to.value, true);
    form.from.classList.toggle("bad", from === null);
    form.to.classList.toggle("bad", to === null);
    if (from) form.from.value = from;
    if (to) form.to.value = to;
    const f = { from: from || "", to: to || "", place: "",
      sort: $("#sort").value, random: $("#sort").value === "random", variety: $("#variety").value, close: $("#closeness").value || "1" };
    this.extra.forEach((x, i) => {
      if (i === skip) return;
      const fd = FIELD.get(x.key);
      if (x.not) (f.not = f.not || []).push([x.key, x.value]);
      else if (fd.multi) (f[x.key] = f[x.key] || []).push(x.value);
      else f[x.key] = fd.flag ? true : x.value;
    });

    f.showdel = f.label === "del";
    return f;
  },

  valueControl(fd, value, onPick, rows) {
    let el;
    if (FIND_KEYS.has(fd.key)) return this.findControl(fd, value, onPick, rows);
    if (typeof rows === "function") rows = rows();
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

  findControl(fd, value, onPick, rows) {
    let list = null;
    const getList = () => list || (list = this.choices(fd.key, typeof rows === "function" ? rows() : rows));
    const bare = (t) => t.replace(/ \([\d,.\s]+\)$/, "");
    const shown = { [NO_TAG]: "No tag", [SOMEONE]: "Someone", [UNKNOWN_PERSON]: "Unknown (faces, nobody named)", [NO_PERSON]: "No one (no face found)" };
    const label = fd.key === "album" ? (value === "dated" ? "Dated folders only" : "Undated folder: " + value) : shown[value] || value;
    const wrap = document.createElement("span");
    wrap.className = "findbox";
    const inp = document.createElement("input");
    inp.placeholder = "Type to find a " + fd.name.toLowerCase() + "…";
    inp.enterKeyHint = "search";
    inp.autocomplete = "off";
    inp.value = value ? label : "";
    const box = document.createElement("div");
    box.className = "find-list";
    box.hidden = true;
    let hits = [];
    const fill = () => {
      const q = inp.value.trim().toLowerCase();
      hits = (q && !(value && inp.value === label) ? getList().filter(([, t]) => bare(t).toLowerCase().includes(q)) : getList()).slice(0, 30);
      box.innerHTML = hits.length ? hits.map(([v, t], i) => '<button type="button" data-i="' + i + '">' + esc(t) + "</button>").join("")
        : '<span class="muted small">Nothing matches</span>';
      box.hidden = false;
    };

    box.onclick = (ev) => {
      const b = ev.target.closest("[data-i]");
      if (b) { clearTimeout(hide); box.hidden = true; onPick(hits[parseInt(b.dataset.i, 10)][0]); }
    };
    let hide = 0;
    inp.onfocus = () => { clearTimeout(hide); inp.select(); fill(); };
    inp.oninput = fill;
    inp.onblur = () => { hide = setTimeout(() => { box.hidden = true; if (value) inp.value = label; }, 400); };
    inp.onkeydown = (ev) => {
      if (ev.key !== "Enter") return;
      ev.preventDefault();
      const q = inp.value.trim().toLowerCase();
      const one = hits.find(([, t]) => bare(t).toLowerCase() === q) || (hits.length === 1 ? hits[0] : null);
      if (one) { box.hidden = true; onPick(one[0]); }
    };
    wrap.append(inp, box);
    wrap.focus = () => inp.focus();
    return wrap;
  },

  drawChips() {
    const box = $("#chips");

    $("#close-home").appendChild($("#closeness"));
    let closeAt = false;
    box.innerHTML = "";
    this.extra.forEach((x, i) => {
      const fd = FIELD.get(x.key);
      const row = document.createElement("div");
      row.className = "frow" + (x.not ? " not" : "");
      row.innerHTML = '<span class="fname">' + (x.not ? "not " : "") + esc(fd.name) + "</span>";
      if (fd.flag) row.insertAdjacentHTML("beforeend", '<span style="flex:1">Yes</span>');
      else row.appendChild(this.valueControl(fd, x.value, (v) => { x.value = v; this.drawChips(); this.run(); }, () => this.base(i)));
      if (!closeAt && (fd.clip || (x.key === "sim" && String(x.value).endsWith(":subject")))) { row.appendChild($("#closeness")); closeAt = true; }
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
    this.addOptions(null);
    $("#addf-field").value = "";
    $("#addf-value").innerHTML = "";
    this.drawClear();
  },

  addOptions(rows) {
    const used = new Set(this.extra.map((x) => x.key));
    const sel = $("#addf-field");
    const n = (fd) => {
      if (!rows || fd.text || fd.flag) return -1;
      if (fd.key === "people") {
        const here = new Set(rows.map((r) => r.h));
        let c = 0;
        for (const p of People.everyone().values()) for (const h of p.photos) if (here.has(h)) { c++; break; }
        return c;
      }
      return this.choices(fd.key, rows).filter(([v]) => v !== NO_TAG && !PERSON_ANY.includes(v)).length;
    };
    sel.innerHTML = '<option value="">＋ Add photo filter</option>' +
      FIELDS.filter((fd) => !fd.photo && (!fd.clip || Clip.ready) && (fd.multi || !used.has(fd.key))).map((fd) => {
        const c = n(fd);
        return '<option value="' + fd.key + '"' + (c === 0 ? " disabled" : "") + ">" + esc(fd.name) + (c >= 0 ? " (" + c.toLocaleString() + ")" : "") + "</option>";
      }).join("");
    sel.value = "";
    this.addCounted = rows;
  },

  setAround(day, days) {
    const form = $("#filters");
    const t = Date.UTC(+day.slice(0, 4), +day.slice(5, 7) - 1, +day.slice(8, 10));
    const iso = (ms) => new Date(ms).toISOString().slice(0, 10);
    form.from.value = iso(t - days * 864e5);
    form.to.value = iso(t + days * 864e5);
  },

  drawClear() {
    const form = $("#filters");
    const dated = !!(form.from.value || form.to.value);
    $("#clear-dates").hidden = !dated;
    $("#clear-all").hidden = !(dated || this.extra.length);
  },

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
      try { el.showPicker(); } catch (e) {  }
    }
  },

  restore(f) {
    const form = $("#filters");
    ["from", "to"].forEach((n) => (form[n].value = f[n] || ""));
    if (f.sort === "random") {
      f.sort = "old";
      f.random = true;
    }
    $("#sort").value = f.random ? "random" : f.sort === "new" ? "new" : "old";
    $("#closeness").value = CLOSENESS.some(([v]) => v === f.close) ? f.close : "1";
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
    if (f.regex) re = new RegExp(f.regex, "i");

    const from = f.from || "";
    const to = f.to || "";
    const place = f.place.toLowerCase();

    const people = (f.people || []).map((n) => {
      if (PERSON_ANY.includes(n)) return (h) => People.anyTest(n, h);
      const set = People.photosOf(n);
      return (h) => set.has(h);
    });

    const tp = f.tags && f.tags.length ? Labels.tagPhotos() : null;
    let anyTag = null;
    if (tp && f.tags.includes(NO_TAG)) { anyTag = new Set(); for (const set of tp.values()) for (const h of set) anyTag.add(h); }
    const tagSets = tp ? f.tags.map((t) => (t === NO_TAG ? [anyTag, false] : [tp.get(t) || new Set(), true])) : null;
    const fsize = f.fg ? People.faceSize() : null;

    const nots = (f.not || []).map(([k, v]) => new Set(this.match({ from: "", to: "", place: "", showdel: true,
      [k]: FIELD.get(k).multi ? [v] : v }).map((r) => r.h)));
    const grp = f.grp ? this.groupSet(f.grp) : null;
    const sims = [].concat(f.sim || []).filter((v) => v.split(":")[1] !== "subject")
      .map((v) => Sim.band(Index.byHash.get(v.split(":")[0]), v.split(":")[1] || "moment"));
    return Index.rows.filter((r) => {
      const s = Labels.get(r.h);
      const d = dateOf(r);
      if (f.md && (dateBound(s) || (d || "").slice(5, 10) !== f.md)) return false;
      if (f.event && !(s && s.event === f.event)) return false;
      if (grp && !grp.has(r.h)) return false;
      if (f.fg) {
        const v = fsize.get(r.h) || 0;
        if (f.fg === "none" ? v > 0 : v < ({ close: FACE_CLOSE, fore: FACE_FORE }[f.fg] || 1e-9)) return false;
      }
      if (f.undated) {
        if (d) return false;
      } else if (from || to) {
        if (!d) return false;

        const b = dateBound(s) ? s.rel : "", start = (d.slice(0, 10) + "-01-01").slice(0, 10);
        const first = b === "after" ? dayShift(lastDay(d.slice(0, 10)), 1) : b === "before" ? "0000-01-01" : start;
        const last = b === "after" ? "9999-12-31" : b === "before" ? dayShift(start, -1)
          : lastDay(((s && s.date && s.dateTo) || d).slice(0, 10));
        if (from && first < from) return false;
        if (to && last > to) return false;
      }
      if (f.album === "dated" && r.al) return false;
      if (f.album && f.album !== "dated" && r.al !== f.album) return false;
      if (f.pat && r.pat !== f.pat) return false;
      if (f.dev && r.dev !== f.dev) return false;
      if (f.kind && r.k !== f.kind) return false;
      if (f.added && !(f.added === "latest" ? Index.freshKeys.has(r.h.slice(0, 12))
        : f.added.startsWith("d:") && r.ad >= f.added.slice(2))) return false;
      if (f.ym && monthOf(r) !== f.ym) return false;
      if (tagSets && !tagSets.every(([set, inIt]) => set.has(r.h) === inIt)) return false;
      if (people.length && !people.every((t) => t(r.h))) return false;
      if (sims.length && !sims.every((set) => set.has(r.h))) return false;
      if (f.ev && EV_TEST[f.ev] && !EV_TEST[f.ev](r)) return false;
      if (place && !(s && s.place && s.place.place.toLowerCase().includes(place))) return false;
      if (f.label && LABEL_TEST[f.label] && !LABEL_TEST[f.label](s)) return false;

      if (s && s.del && !f.showdel) return false;
      if (re && !re.test(r.p)) return false;
      if (nots.some((set) => set.has(r.h))) return false;
      return true;
    });
  },

  groupSets: new Map(),
  groupSet(value) {
    if (this.groupSets.has(value)) return this.groupSets.get(value);
    const [h, v] = value.split(":"), row = Index.byHash.get(h), out = new Set([h]);
    const ev = v === "event" && (Labels.get(h) || EMPTY_LABELS).event;
    const m0 = row && v === "scene" && Clip.ready ? minuteOf(row) : null, c0 = row && Clip.ready ? Clip.rows.get(h) : undefined;
    if (m0 !== null && c0 !== undefined) for (const r of Index.rows) {
      const m = minuteOf(r), ci = Clip.rows.get(r.h);
      if (m !== null && ci !== undefined && Math.abs(m - m0) <= SCENE_MIN && clipCos(c0, ci) >= SCENE_COS) out.add(r.h);
    }
    else if (row) for (const r of Index.rows) {
      if (ev ? (Labels.get(r.h) || EMPTY_LABELS).event === ev : VARIETY[v] !== undefined && row.fi >= 0 && Sim.dist(row, r) <= VARIETY[v]) out.add(r.h);
    }
    this.groupSets.set(value, out);
    return out;
  },

  openGroup(r) {
    const v = $("#variety").value, rows = (this.groupOf && this.groupOf.get(r.h)) || [r];
    const value = r.h + ":" + v;
    this.groupSets.set(value, new Set(rows.map((x) => x.h)));
    this.extra = this.extra.filter((x) => x.key !== "grp");
    this.extra.push({ key: "grp", value });
    this.drawChips();
    this.run();
    $("main").scrollTop = 0;
  },

  likeSeen: new Set(),
  likeShown: new Set(),
  likeActive: false,

  size() {
    const n = parseInt(lsGet("photos_pagesize") || "450", 10);
    return [1, 2, 3, 6, 10, 12, 20, 30, 60, 120, 240, 450, 480].includes(n) ? n : 450;
  },

  run() {
    const f = this.filters();

    const sem = (f.con || f.q || f.like || [].concat(f.sim || []).some((v) => v.endsWith(":subject")));
    this.bestMatch(!!sem);
    f.sort = $("#sort").value;
    f.random = f.sort === "random";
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
        qv.wait.then(() => { if (JSON.stringify(this.filters()) === key) this.run(); },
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

    if (qv) {
      const sc = Clip.scores(qv);
      const pct = parseFloat(f.close || "1");
      const sorted = Float32Array.from(sc).sort();
      const cutAt = sorted[Math.max(0, Math.min(sorted.length - 1, Math.floor(sorted.length * (1 - pct / 100))))];
      found = found.filter((r) => Clip.rows.has(r.h) && !(f.like && (Bag.has(r.h) || this.likeSeen.has(r.h)))).map((r) => [r, sc[Clip.rows.get(r.h)]])
        .filter(([, v]) => v >= cutAt).sort((a, b) => b[1] - a[1]).map(([r]) => r);
    }
    this.matched = found;

    const all = found.length;
    this.groupOf = null;
    if (GROUP_NAME[f.variety] && !f.grp) {
      let ordered = found;

      if (!qv || f.variety === "scene") { ordered = found.filter((r) => dateOf(r)); sortRows(ordered, "old"); found.forEach((r) => dateOf(r) || ordered.push(r)); }
      this.groupOf = new Map();
      const keep = new Set(grouped(ordered, f.variety, this.groupOf));
      found = found.filter((r) => keep.has(r));
    }
    this.groupNote = f.variety === "scene" && !f.grp && !Clip.ready ? " · scene grouping needs the photo vectors (not loaded yet)" :
      found.length < all ? " · " + GROUP_NAME[f.variety] + ", " + (all - found.length).toLocaleString() + " of " + all.toLocaleString() + " left out" : "";
    this.found = found;

    $("#bag-all").hidden = !found.length;
    $("#like-again").hidden = !f.like;
    this.likeActive = !!f.like;
    if (!f.like) { this.likeSeen = new Set(); this.likeShown = new Set(); }
    this.emptyNote = !(f.like && !found.length) ? "" : "Nothing: " + Bag.count() + " in the bag, the closest " + (f.close || "1") + "% of the library, other filters kept: " +
      (Search.extra.filter((x) => x.key !== "like").map((x) => x.key + (x.value ? "=" + x.value : "")).join(", ") || "none");
    $("#bag-all").title = "Put all " + found.length.toLocaleString() + " in the bag (not only those shown)";
    lsSet("photos_filters", JSON.stringify(f));

    const key = JSON.stringify(f);
    let rows = found.slice();
    if (f.sort === "random") {
      if (!this.shuf || this.shuf.key !== key) this.shuf = { key, rank: new Map() };
      const rk = this.shuf.rank, r0 = (h) => { if (!rk.has(h)) rk.set(h, Math.random()); return rk.get(h); };
      rows.sort((a, b) => r0(a.h) - r0(b.h));
    } else if (f.sort !== "score") {
      rows = found.filter((r) => dateOf(r));
      sortRows(rows, f.sort);
      found.forEach((r) => dateOf(r) || rows.push(r));
    }
    this.rank = qv ? new Map(found.map((r, i) => [r.h, i])) : null;
    const same = this.lastKey === key;
    this.lastKey = key;
    this.batches(rows, f.sort, same ? this.page : 0);
  },

  bestMatch(on) {
    for (const [id, text] of [["#sort", "best match"], ["#show", "best match first"]]) {
      const sel = $(id), opt = sel.querySelector('option[value="score"]');
      if (on && !opt) { sel.insertAdjacentHTML("beforeend", '<option value="score">' + text + "</option>"); sel.value = "score"; }
      if (!on && opt) { const was = sel.value === "score"; opt.remove(); if (was) sel.value = "random"; }
    }
  },

  batches(rows, how, at) {
    const n = this.size();
    this.pages = [];
    for (let i = 0; i < rows.length; i += n) this.pages.push(rows.slice(i, i + n));
    const day = (r) => dateOf(r).slice(0, 10) || "no date";

    const span = (a, b) => (a === b ? a : a + "–" + b);
    $("#batch").innerHTML = this.pages.map((pg, i) => {
      const nums = (i * n + 1) + "–" + (i * n + pg.length);
      if (how === "score") return '<option value="' + i + '">Best ' + nums + "</option>";
      if (how === "random") return '<option value="' + i + '">Random ' + nums + "</option>";
      return '<option value="' + i + '">' + esc(span(day(pg[0]), day(pg[pg.length - 1]))) + "</option>";
    }).join("");
    $(".batchnav").hidden = this.pages.length < 2;
    this.showBatch(at || 0);
  },

  showBatch(i, scroll) {
    const pages = this.pages || [];
    if (!pages.length) {
      $("#result-count").textContent = this.emptyNote || "0 photos";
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
    $("#result-count").textContent = total.toLocaleString() + (total === 1 ? " photo" : " photos") +
      (pages.length > 1 ? " · " + pages.length + " batches of " + this.size() : "") + (this.groupNote || "");
    $("#show-k").textContent = pages[i].length.toLocaleString();
    if (this.likeActive) pages[i].forEach((r) => this.likeShown.add(r.h));
    if (this.likeActive) {
      const n = new Set(Array.from(this.likeSeen).concat(Array.from(this.likeShown)).filter((h) => !Bag.set.has(h))).size;
      if (n) $("#result-count").textContent += " · the next round leaves out these " + n.toLocaleString() + " shown, not bagged";
    }

    const how = $("#show").value;
    let shown = pages[i].slice();

    if (how === "random") { const rk = this.showRank || (this.showRank = new Map()), r0 = (h) => (rk.has(h) ? rk.get(h) : rk.set(h, Math.random()).get(h)); shown.sort((a, b) => r0(a.h) - r0(b.h)); }
    else if (how === "score" && this.rank) shown.sort((a, b) => this.rank.get(a.h) - this.rank.get(b.h));
    else sortRows(shown, how === "new" ? "new" : "old");
    UI.grid(shown);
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

const Update = {
  version: null,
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

    await Promise.race([Labels.push(), new Promise((ok) => setTimeout(ok, 4000))]);
    try {
      await dropOwnCaches();
    } finally {
      await reloadFresh();
    }
  },
};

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

    const cat = cats[0].key === "day" && seed % 3 !== 0 ? cats[0] : cats[seed % cats.length];
    const rows = cat.rows.slice().sort((a, b) => (a.p < b.p ? -1 : 1));
    return { cat, row: rows[hashString(today + cat.key) % rows.length], all: cats };
  },
};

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

const Gif = {
  palette() {
    const p = new Uint8Array(256 * 3);
    let i = 0;
    for (let r = 0; r < 6; r++) for (let g = 0; g < 7; g++) for (let b = 0; b < 6; b++) {
      p[i++] = Math.round(r * 255 / 5); p[i++] = Math.round(g * 255 / 6); p[i++] = Math.round(b * 255 / 5);
    }
    return p;
  },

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

  encode(frames, w, h, delay) {
    const b = [];
    const u16 = (v) => b.push(v & 255, (v >> 8) & 255);
    for (const c of "GIF89a") b.push(c.charCodeAt(0));
    u16(w); u16(h); b.push(0xf7, 0, 0);
    for (const v of this.palette()) b.push(v);
    b.push(0x21, 0xff, 11); for (const c of "NETSCAPE2.0") b.push(c.charCodeAt(0)); b.push(3, 1, 0, 0, 0);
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

  load(row) {
    return new Promise((ok) => {
      const img = new Image();
      const t = setTimeout(() => ok(null), 30000);
      img.onload = () => { clearTimeout(t); ok(img); };
      img.onerror = () => { clearTimeout(t); ok(null); };
      Thumbs.want(img, row, "w640h480");
    });
  },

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

      const w = Math.min(want, imgs[0].naturalWidth);
      const h = Math.max(1, Math.round(w * imgs[0].naturalHeight / imgs[0].naturalWidth));
      const cv = document.createElement("canvas");
      cv.width = w; cv.height = h;
      const g = cv.getContext("2d", { willReadFrequently: true });
      const frames = [];
      for (let i = 0; i < imgs.length; i++) {
        out.innerHTML = '<p class="muted small">Frame ' + (i + 1) + " of " + imgs.length + "…</p>";
        await new Promise((r) => setTimeout(r, 0));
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

const EVENT_COLOURS = ["#e8590c", "#1c7ed6", "#2f9e44", "#ae3ec9", "#f59f00", "#d6336c", "#0c8599", "#7048e8"];

const Stats = {
  year: null,
  byDay: null,
  person: null,
  sel: null,
  undo: null,
  shownFaces: 60,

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

    const evDay = new Map(), evStart = new Map();
    const evs = [];
    for (const [name, rs] of Events.members()) {
      const sp = Events.span(rs);
      if (!sp || sp[1].slice(0, 4) < this.year || sp[0].slice(0, 4) > this.year) continue;
      evs.push([name, sp[0].slice(0, 10), sp[1].slice(0, 10)]);
    }
    evs.sort((a, b) => a[1].localeCompare(b[1]));
    const cols = this.evColours();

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

    const first = new Date(y, 0, 1);
    const monday = new Date(y, 0, 1 - ((first.getDay() + 6) % 7));
    let rows = "", prevMonth = -1;

    const monthOf = (w) => {
      const thu = new Date(w); thu.setDate(thu.getDate() + 3);
      return thu.getFullYear() < y ? 0 : thu.getFullYear() > y ? 11 : thu.getMonth();
    };
    const yStr = String(y);

    const frame = (d, i, upGap, downGap, cls, col, inRun, edge, width) => {
      const sh = (n) => { const x = new Date(d); x.setDate(x.getDate() + n); return iso(x); };
      const nb = [sh(-7), i < 6 ? sh(1) : null, sh(7), i > 0 ? sh(-1) : null];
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

        const evl = evDay.get(k) || [];
        const ev = evl[0], ev2 = evl[1];
        for (const [nm] of evl) if (evStart.get(nm) === k) starts.push(nm);
        const inSel = this.sel && this.sel.a && k === this.sel.a;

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

      for (const [name, a] of evs) if (!starts.includes(name) && evStart.get(name) && evStart.get(name) >= iso(w) &&
        evStart.get(name) <= iso(new Date(w.getFullYear(), w.getMonth(), w.getDate() + 6))) starts.push(name);
      const names = evs.length ? '<span class="he">' + starts.map((n) => '<button data-event="' + esc(n) + '" style="color:' + colourOf.get(n) + '">' + esc(n) + "</button>").join("") + "</span>" : "";
      rows += '<div class="hw' + (newMonth && prevMonth !== -1 ? " gap" : "") + '"><span class="hm">' +
        (newMonth ? "<b>" + MON[m] + "</b>" : "") + ' <span class="muted">' + (w.getFullYear() === y && w.getMonth() === m ? w.getDate() : "") + "</span></span>" + cells + names + "</div>";
      prevMonth = m;
    }

    const c = this.cuts;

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

    const keep = (f) => { const top = $("main").scrollTop; f(); this.render(); $("main").scrollTop = top; };
    if ($("#st-mark")) $("#st-mark").onclick = () => keep(() => (this.sel = {}));
    if ($("#st-mark-cancel")) $("#st-mark-cancel").onclick = () => keep(() => (this.sel = null));
    $$("[data-event]", box).forEach((b) => (b.onclick = () => this.search("", [{ key: "event", value: b.dataset.event }])));
    this.wireTabs(box);
  },

  search(day, extra, to, place) {
    this.calScroll = $("main").scrollTop;
    this.lastDays = day ? [day, to || day] : null;
    const form = $("#filters");
    form.from.value = day;
    form.to.value = to || day;
    Search.extra = place ? extra.concat([{ key: "place", value: place }]) : extra;
    $("#sort").value = "old";
    $("#show").value = "old";
    Search.drawChips();
    UI.show("search");
    Search.run();
    $("main").scrollTop = 0;
  },

  showDay(d, dTo) {
    const day = d.slice(0, 10);
    let span = null;
    if (day.length === 10) span = [day, dTo && dTo.slice(0, 10) > day ? dTo.slice(0, 10) : day];
    else if (day.length === 7) span = [day + "-01", lastDay(day)];
    lsSet("photos_stats_tab", "calendar");
    lsSet("photos_stats_evonly", "0");
    this.person = null;
    this.sel = null;
    this.year = day.slice(0, 4);
    this.lastDays = span;
    UI.show("stats");
    const cell = span && $('#stats-body [data-day="' + span[0] + '"]');
    if (cell) cell.scrollIntoView({ block: "center" });
    else $("main").scrollTop = 0;
  },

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

    if ((!v || v === "calendar") && lsGet("photos_stats_evonly") === "1") return "events";
    return ["events", "people", "tags", "map"].includes(v) ? v : "calendar";
  },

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

  finds: {},
  findHtml(what) {
    return '<div class="st-find"><input type="search" id="st-find" placeholder="Find ' + what + '…" autocomplete="off" value="' +
      esc(this.finds[this.tab()] || "") + '"><span id="st-found" class="muted small"></span></div>';
  },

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

  renderTags() {
    const box = $("#stats-body");
    const m = new Map();
    const tagged = new Set();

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

  renderMap() {
    const box = $("#stats-body");
    const places = new Map();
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

    const v = this.mapView || (this.mapView = { cx: 180, cy: 79, z: 1 });
    const svg = $("#st-svg", box);
    const draw = () => {
      const w = 360 / v.z, hgt = 142 / v.z;
      v.cx = Math.min(360 - w / 2, Math.max(w / 2, v.cx));
      v.cy = Math.min(150 - hgt / 2, Math.max(8 + hgt / 2, v.cy));
      svg.setAttribute("viewBox", (v.cx - w / 2) + " " + (v.cy - hgt / 2) + " " + w + " " + hgt);

      $$("circle", svg).forEach((c) => c.setAttribute("r", ((1.6 + Math.sqrt(dots[c.dataset.dot].n) * 0.5) / v.z).toFixed(3)));
    };
    draw();
    const zoom = (f) => { v.z = Math.min(64, Math.max(1, v.z * f)); draw(); };
    $("#st-zin", box).onclick = () => zoom(2);
    $("#st-zout", box).onclick = () => zoom(0.5);
    $("#st-zfit", box).onclick = () => { v.cx = 180; v.cy = 79; v.z = 1; draw(); };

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

      if (p.faces.length) {
        const dt = (f) => dateOf(Index.byHash.get(f[0])) || "";
        const dated = p.faces.filter((f) => dt(f));
        const pool = dated.length ? dated : p.faces;
        People.drawFace($("canvas", b), pool.reduce((a, f) => {
          const c = dated.length ? dt(f).localeCompare(dt(a)) : 0;
          return c > 0 || (c === 0 && f[4] * f[5] > a[4] * a[5]) ? f : a;
        }));
      }
      b.onclick = () => {
        this.person = n;
        this.shownFaces = 60;
        this.scrollBack = $("main").scrollTop;
        UI.push({ view: "stats", person: n });
        this.renderPerson();
        $("main").scrollTop = 0;
      };
    });
  },

  familyHtml() {
    const fam = People.family(this.person);
    const KIND = { parent: "Parent", spouse: "Spouse", child: "Child", sibling: "Sibling" };
    const chips = [];
    for (const kind of ["parent", "spouse", "child", "sibling"]) {
      for (const n of Array.from(fam[kind]).sort((a, b) => a.localeCompare(b))) {
        chips.push('<span class="chip fam"><button class="fam-go" data-go="' + esc(n) + '">' +
          (People.faceOf(n) ? '<canvas width="96" height="96"></canvas>' : "") +
          '<span><small>' + KIND[kind] + "</small>" + esc(n) + "</span></button>" +
          (kind === "sibling" ? "" : '<button data-unrel="' + kind + '" data-who="' + esc(n) + '" aria-label="Remove ' + esc(n) + '">✕</button>') + "</span>");
      }
    }
    return '<div class="row" style="align-items:center;margin:10px 0 4px"><h4 style="margin:0;flex:1">Family</h4>' +
      (chips.length ? '<button id="fam-tree">🌳 Tree</button>' : "") + "</div>" + (chips.length ? '<div class="pt-row">' + chips.join("") + "</div>" : "") +
      '<form id="fam-form" class="pt-add"><select name="k" aria-label="Relation"><option value="parent">Parent</option>' +
      '<option value="spouse">Spouse</option><option value="child">Child</option></select>' +
      '<input name="n" placeholder="Name" autocomplete="off" enterkeyhint="done"><button>＋ Add</button></form>' +
      '<div class="pp-sugg" id="fam-sugg"></div>';
  },
  wireFamily(box) {
    const go = (n) => {
      this.person = n;
      this.shownFaces = 60;
      UI.push({ view: "stats", person: n });
      this.renderPerson();
      $("main").scrollTop = 0;
    };
    $$("[data-go]", box).forEach((b) => {
      const cv = $("canvas", b);
      if (cv) People.drawFace(cv, People.faceOf(b.dataset.go));
      b.onclick = () => go(b.dataset.go);
    });
    $$("[data-unrel]", box).forEach((b) => (b.onclick = () => {
      People.unrelate(this.person, b.dataset.unrel, b.dataset.who);
      this.renderPerson();
    }));
    if ($("#fam-tree", box)) $("#fam-tree", box).onclick = () => Tree.show(this.person);
    const f = $("#fam-form", box), sugg = $("#fam-sugg", box);
    const fill = () => People.fillSugg(sugg, f.n.value, (n) => { f.n.value = n; f.requestSubmit(); });
    f.n.oninput = fill;
    f.n.onfocus = fill;
    f.onsubmit = (ev) => {
      ev.preventDefault();
      const typed = f.n.value.trim();
      if (!typed) return;

      const n = People.names().find((x) => x.toLowerCase() === typed.toLowerCase());
      if (!n) return UI.toast("No one named " + typed + " yet");
      if (People.canon(n) === People.canon(this.person)) return UI.toast("That is " + this.person);
      People.relate(this.person, f.k.value, n);
      this.renderPerson();
    };
  },

  renderPerson() {
    const box = $("#stats-body");
    const p = People.everyone().get(this.person);
    if (!p) { this.person = null; return this.render(); }
    const newest = (a, b) => (b || "").localeCompare(a || "") || (!a) - (!b);
    const fs = p.faces.slice().sort((a, b) => newest(dateOf(Index.byHash.get(a[0])), dateOf(Index.byHash.get(b[0]))));
    const shown = fs.slice(0, this.shownFaces);
    const withFace = new Set(fs.map((f) => f[0]));
    const handOnly = Array.from(p.photos).filter((h) => !withFace.has(h)).map((h) => Index.byHash.get(h)).filter(Boolean)
      .sort((a, b) => newest(dateOf(a), dateOf(b)));
    const rows = [];
    const seen = new Set();
    for (const f of fs) if (!seen.has(f[0])) { seen.add(f[0]); rows.push(Index.byHash.get(f[0])); }
    box.innerHTML = '<button class="rv-back" id="st-back">‹ People</button>' +
      '<div class="row" style="align-items:center"><h2 style="margin:4px 0;flex:1">' + esc(this.person) + '</h2><button id="st-all">🔍 All photos</button><button id="st-order">⇅ Order</button><button id="st-rename">✎ Rename</button></div>' +
      '<div class="pt-row">' + Array.from(Labels.personTags(this.person)).sort().map((t) => '<span class="chip">' + esc(t) +
        ' <button data-untag="' + esc(t) + '" aria-label="Remove tag ' + esc(t) + '">✕</button></span>').join("") +
        '<form id="pt-form" class="pt-add"><input name="t" list="dl-tags" placeholder="Add a tag, e.g. family" autocomplete="off"><button>＋ Tag</button></form></div>' +
      '<p class="muted small">These tags are on the person: searching one finds every photo of them.</p>' +
      this.familyHtml() +
      '<p class="muted small">' + p.photos.size.toLocaleString() + " photos · " + fs.length.toLocaleString() + " faces, newest first · tap a face for its photo</p>" +
      '<div class="faces" style="grid-template-columns:repeat(4,1fr)">' + shown.map((f, i) => '<button class="face" data-sf="' + i + '" aria-label="Face"><canvas width="200" height="200"></canvas></button>').join("") + "</div>" +
      (shown.length < fs.length ? '<p><button id="st-more">Show ' + Math.min(60, fs.length - shown.length) + " more (" + (fs.length - shown.length).toLocaleString() + " left)</button></p>" : "") +
      (handOnly.length ? '<p><button id="st-hand">' + handOnly.length.toLocaleString() + " more tagged by hand (no face)</button></p>" : "");
    $$("[data-sf]", box).forEach((b) => {
      const f = shown[parseInt(b.dataset.sf, 10)];
      People.drawFace($("canvas", b), f);
      b.onclick = () => UI.open(rows.findIndex((r) => r.h === f[0]), rows);
    });
    $("#st-back").onclick = () => history.back();

    $("#st-all").onclick = () => this.search("", [{ key: "people", value: this.person }]);
    $("#st-order").onclick = () => { Order.person = People.canon(this.person); Order.undo = null; Order.shown = 120; UI.show("order"); };

    $("#st-rename").onclick = () => People.namesSheet(this.person, (to) => {
      this.person = to;
      if (history.state && history.state.person) history.replaceState(Object.assign({}, history.state, { person: to }), "");
      this.renderPerson();
    });

    $("#pt-form").onsubmit = (ev) => {
      ev.preventDefault();
      const t = ev.target.t.value.trim();
      if (!t || Labels.personTags(this.person).has(t)) return;
      Labels.add({ h: "", p: "" }, "ptag", { name: this.person, tag: t, on: true });
      UI.tagOptions();
      this.renderPerson();
    };
    $$("[data-untag]", box).forEach((b) => (b.onclick = () => {

      const k = People.canon(this.person), t = b.dataset.untag;
      for (const [n, ts] of Labels.ptags) if (People.canon(n) === k && ts.has(t)) Labels.add({ h: "", p: "" }, "ptag", { name: n, tag: t, on: false });
      UI.tagOptions();
      this.renderPerson();
    }));
    this.wireFamily(box);
    if ($("#st-more")) $("#st-more").onclick = () => { this.shownFaces += 60; this.renderPerson(); };
    if ($("#st-hand")) $("#st-hand").onclick = () => UI.open(0, handOnly);
  },
};

function lastDay(d) {
  if (d.length >= 10) return d.slice(0, 10);
  if (d.length === 7) return d + "-" + String(new Date(Date.UTC(+d.slice(0, 4), +d.slice(5, 7), 0)).getUTCDate()).padStart(2, "0");
  return d.slice(0, 4) + "-12-31";
}

function byDate(rows) {
  return rows.slice().sort((a, b) => (dateOf(a) || "9").localeCompare(dateOf(b) || "9") || a.p.localeCompare(b.p));
}

const Rot = {
  memo: new Map(),

  of(h) { return (Labels.get(h) || EMPTY_LABELS).rot || 0; },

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

  pt(x, y, deg) {
    if (deg === 90) return [1 - y, x];
    if (deg === 180) return [1 - x, 1 - y];
    if (deg === 270) return [y, 1 - x];
    return [x, y];
  },

  back(x, y, deg) { return this.pt(x, y, (360 - deg) % 360); },

  box(x, y, w, h, deg) {
    if (deg === 90) return [1 - y - h, x, h, w];
    if (deg === 180) return [1 - x - w, 1 - y - h, w, h];
    if (deg === 270) return [y, 1 - x - w, h, w];
    return [x, y, w, h];
  },
};

const Thumbs = {
  queue: new Map(),
  timer: null,
  memo: new Map(),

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

const UI = {
  list: [],
  at: -1,
  observer: null,

  toast(msg) {
    const t = $("#toast");
    t.textContent = msg;
    t.classList.toggle("top", !$("#sheet").hidden);
    t.hidden = false;
    clearTimeout(this.toastTimer);
    this.toastTimer = setTimeout(() => (t.hidden = true), msg.length > 90 ? 6000 : 3500);
  },

  show(view, how) {
    if (how === "start") {
      history.replaceState({ view }, "");
      this.top = { view };
    } else if (how !== "back" && view !== this.current) {
      this.push({ view });
    }
    this.current = view;
    $$(".view").forEach((v) => (v.hidden = v.id !== "view-" + view));

    const tab = view === "review" || view === "faces" || view === "dates" || view === "uploads" || view === "order" ? "label" : view === "tree" ? "stats" : view;
    $$("nav button").forEach((b) => b.classList.toggle("on", b.dataset.view === tab));
    lsSet("photos_view", view);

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
    if (view === "order") { Order.sel.clear(); Order.render(); }
    if (view === "tree" && how === "back") { Tree.person = this.top && this.top.person; Tree.render(); }
    if (view === "stats") {

      Stats.person = how === "back" && this.top ? this.top.person || null : null;
      Stats.render();

      if (how === "back" && !Stats.person && Stats.calScroll != null) $("main").scrollTop = Stats.calScroll;
    }
  },

  syncBadge() {
    const b = $("#sync");
    b.hidden = !Labels.stuck();
    b.title = Labels.syncError ? "Labels not saved (" + Labels.syncError + "): tap to try again" : "";
    if (this.current === "settings") this.settings();
  },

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
      '<button class="srow" data-task="order"><span class="k">Order in time<small>Drag a person\'s faces into age order, youngest first; ' +
      "dated photos then bound the rest, so scans get a range.</small></span><span class=\"v\">⇅</span></button>" +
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

      const grp = g.id === "grid" && Search.groupOf && Search.groupOf.get(r.h);
      if (grp && grp.length > 1) tile.insertAdjacentHTML("beforeend", '<span class="badge grp" title="Show all ' + grp.length + ' photos of this group">⧉ ' + grp.length.toLocaleString() + "</span>");
      const pick = () => {
        this.sel.has(r.h) ? this.sel.delete(r.h) : this.sel.add(r.h);
        tile.classList.toggle("sel", this.sel.has(r.h));
        this.drawSelbar();
      };
      tile.onclick = (ev) => {

        if (this.selMode !== g.id && ev.target.closest(".badge.bag")) {
          Bag.remove([rows[i]]);
          this.refreshTile(rows[i]);
          if (g.id === "bag-grid") this.renderBag();
          return this.toast("Taken out of the bag (" + Bag.count().toLocaleString() + " in it)");
        }
        if (this.selMode !== g.id && ev.target.closest(".badge.grp")) return Search.openGroup(rows[i]);
        if (this.selMode !== g.id) return this.open(i, rows);
        pick();
      };

      let timer = null, x0 = 0, y0 = 0;
      const cancel = () => clearTimeout(timer);
      tile.onpointerdown = (ev) => {
        x0 = ev.clientX;
        y0 = ev.clientY;
        timer = setTimeout(() => {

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
    const pickGrid = id !== "bag-grid";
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

    let pick = "";
    if (!on) {
      const n = new Map();
      for (const r of rows) {
        const s = Labels.get(r.h) || EMPTY_LABELS;
        const vals = op === "event" ? (s.event ? [s.event] : []) : op === "person" ? Array.from(new Set(Array.from(s.people).map((x) => People.canon(x)))) : Array.from(s[K.set]);
        vals.forEach((x) => n.set(x, (n.get(x) || 0) + 1));
      }
      const list = Array.from(n).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
      pick = list.length
        ? '<select name="v">' + list.map(([x, c]) => '<option value="' + esc(x) + '">' + esc(x) + " (" + c + " of " + rows.length + ")</option>").join("") + "</select>"
        : '<p class="muted">None of these photos has ' + (op === "event" ? "an event" : op === "person" ? "a person tagged by hand" : "a " + noun) + '.</p><input name="v" type="hidden" value="">';
    }
    sheet.innerHTML = '<form><h3>' + esc((on ? K.add : "Remove " + noun + " from all ") + rows.length + " photos") + "</h3>" +
      (on ? '<input name="v" list="' + K.dl + '" placeholder="' + K.ph + '" autocomplete="off">' : pick) +
      '<p class="muted small">One label change per photo; “Undo” in the bag reverses it.' +
      (op === "person" ? " Hand tags only (the whole photo, no spot): faces named in Tasks → People stay." : "") + "</p>" +
      '<div class="row"><button type="submit" class="primary">' + (on ? "Add" : "Remove") + "</button>" +
      '<button type="button" data-cancel>Cancel</button></div></form>';
    this.datalists();
    sheet.hidden = false;
    const f = $("form", sheet);
    if (on) $("input", f).focus();
    if (!on && !f.v.value) $("button[type=submit]", f).disabled = true;
    $("[data-cancel]", f).onclick = () => (sheet.hidden = true);
    f.onsubmit = (ev) => {
      ev.preventDefault();
      let v = f.v.value.trim();
      if (!v) return;
      if (op === "tag" && on) v = v.toLowerCase();

      const names = (r) => Array.from((Labels.get(r.h) || EMPTY_LABELS).people).filter((n) => People.canon(n) === People.canon(v));
      if (op === "person") return this.batchPerson(rows, v, on, names);
      const has = (r) => {
        const s = Labels.get(r.h);
        return !!(s && (op === "event" ? s.event === v : s[K.set].has(v)));
      };

      const change = rows.filter((r) => has(r) !== on);
      const fields = { [op]: v, on };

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

      const full = days.filter((d) => d.length === 10);
      if (f.dataset.force !== key && !fields.rel && full.length > 1 && fields.d.length >= 10) {
        f.dataset.force = key;
        return warn("These photos are from " + full.length + " different days (" + full[0] + " to " + full[full.length - 1] + "); all will show " + fields.d + ".", "Set anyway");
      }
      apply(fields, "set the date " + dateText({ date: fields.d, dateTo: fields.to, rel: fields.rel, approx: fields.approx }));
    };
  },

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

  refreshTile(r) {
    ["#grid", "#bag-grid", "#up-grid"].forEach((id) => {
      const g = $(id);
      $$(".tile", g).forEach((tile) => {
        if (g._rows && g._rows[tile.dataset.i].h === r.h) this.tileBadges(tile, r);
      });
    });
  },

  hideDeleted() {
    this.bagBadge();
    const showdel = Search.filters().showdel;
    $$("#grid .tile").forEach((tile) => {
      const s = this.gridRows && Labels.get(this.gridRows[tile.dataset.i].h);
      tile.hidden = !!(s && s.del && !showdel);
    });

    const gone = (r) => (Labels.get(r.h) || {}).del;
    if (this.delChanged || (this.todayRows || []).some(gone)) {
      this.delChanged = false;
      this.today(false);
    }
    if (!$("#view-bag").hidden && $("#bag-grid")._rows && $("#bag-grid")._rows.some(gone)) this.bagChanged = true;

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

  push(state) {

    if (this.layer) {
      this.layer = false;
      history.replaceState(state, "");
    } else {
      history.pushState(state, "");
    }
    this.top = state;
  },

  layer: false,
  skipPop: false,
  overlay() { return !$("#sheet").hidden || !!this.selMode; },
  syncLayer() {
    const open = this.overlay();
    if (open && !this.layer) {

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

    if (this.layer) {
      this.layer = false;
      if (!$("#sheet").hidden) $("#sheet").hidden = true;
      else this.endSelect();
      return;
    }

    if (!$("#sheet").hidden) $("#sheet").hidden = true;
    if (this.selMode) this.endSelect();
    this.top = st;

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

    else if (st.view === "stats" && (st.person || null) !== Stats.person) {
      Stats.person = st.person || null;
      Stats.render();
      if (!Stats.person && Stats.scrollBack != null) $("main").scrollTop = Stats.scrollBack;
    }
  },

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
        const v = $("video", media);

        const cannot = () => {
          if (this.list[this.at] !== r) return;
          const ext = (r.p.match(/\.([^./]+)$/) || ["", "this"])[1].toUpperCase();
          media.innerHTML = '<div class="loading">This phone\'s browser cannot play ' + esc(ext) +
            ' videos.<br><br><button id="v-orig">Download the video</button>' +
            '<br><span class="small">It opens in a video app such as VLC.</span></div>';
          $("#v-orig").onclick = () => window.open(link, "_blank");
        };
        v.onerror = cannot;
        v.onloadedmetadata = () => { if (!v.videoWidth) cannot(); };
        v.src = link;
      } catch (e) {
        media.innerHTML = '<div class="loading">' + esc(e.message) + "</div>";
      }
      return;
    }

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
    try { await img.decode(); } catch (e) {  }
    if (this.list[this.at] !== r) return;
    media.innerHTML = "";
    media.appendChild(img);
    Zoom.reset();

    const nx = this.list[this.at + 1];
    if (nx && nx.k !== "video") this.bigUrl(nx);
  },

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

  unperson(name) {
    const s = Labels.get(this.list[this.at].h);
    for (const n of s ? Array.from(s.people) : []) if (People.canon(n) === name) this.label("person", { name: n, on: false });
  },

  label(op, fields) {
    const r = this.list[this.at];
    Labels.add(r, op, fields);

    if (op === "date" && fields.d && (Labels.get(r.h) || EMPTY_LABELS).baddate) Labels.add(r, "baddate", { on: false });
    this.drawInfo();
    this.refreshTile(r);
    if (op === "rot") this.rotated(r);
    if (op === "del") {
      this.delChanged = true;
      this.bagBadge();
    }
  },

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

    if (sheet.hidden) FigZoom.st = null;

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
      '<div class="ph-fig" id="ph-fig"><div class="ph-zoom"><img alt="">' + boxes + spots + "</div></div>" +
      '<div class="ph-tools"><span class="muted small" id="ph-hint">Boxes: faces found (yellow: not named yet). Tap a box to name that face. Dashed rings: people placed by hand. Pinch, Ctrl + wheel or ＋ to zoom.</span>' +
      '<button type="button" id="ph-zout" aria-label="Zoom out">−</button><button type="button" id="ph-zin" aria-label="Zoom in">＋</button>' +
      '<button type="button" id="ph-add">+ Person here</button></div>' +
      "<h4>Labels</h4><div class=\"edit\">" +
      ed("Date", esc(dateText(s) || d || "unknown") + (s.date ? ' <span class="muted">(set by hand)</span>' : ""),
        '<span class="btns">' + btn("date", "Edit") + (dateOf(r) ? '<button type="button" data-cal title="This day on the Notes calendar">📅</button>' : "") + "</span>") +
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

    if ($("[data-rot]", f)) $("[data-rot]", f).onclick = () => { this.label("rot", { deg: (Rot.of(r.h) + 90) % 360 }); this.info(); };
    Thumbs.want($("#ph-fig img", f), r, "w640h480");
    FigZoom.wire($("#ph-fig", f), r, $("#ph-zin", f), $("#ph-zout", f));

    $("#ph-add", f).onclick = () => {
      const fig = $("#ph-fig", f), on = !fig.classList.contains("picking");
      fig.classList.toggle("picking", on);
      $("#ph-hint", f).textContent = on ? "Tap where the person is (their face, or where it would be)." : "";
      $("#ph-add", f).textContent = on ? "Cancel" : "+ Person here";
    };
    $("#ph-fig", f).onclick = (ev) => {
      const fig = $("#ph-fig", f);
      if (FigZoom.swallow > Date.now()) return;
      if (!fig.classList.contains("picking")) {
        const box = ev.target.closest("[data-face]");
        if (box) this.ask("face", () => this.info(), { n: parseInt(box.dataset.face, 10) });
        return;
      }
      const b = $("img", fig).getBoundingClientRect();

      const [ux, uy] = Rot.back(Math.min(1, Math.max(0, (ev.clientX - b.left) / b.width)),
        Math.min(1, Math.max(0, (ev.clientY - b.top) / b.height)), deg);
      const x = Math.round(ux * 1000) / 1000, y = Math.round(uy * 1000) / 1000;
      this.ask("person", () => this.info(), { x, y });
    };

    $$("[data-edit]", f).forEach((b) => (b.onclick = () => this.ask(b.dataset.edit, () => this.info())));
    if ($("[data-cal]", f)) $("[data-cal]", f).onclick = () => this.calendarFrom();
    $$("[data-i-untag]", f).forEach((b) => (b.onclick = () => { this.label("tag", { tag: b.dataset.iUntag, on: false }); this.info(); }));
    $$("[data-i-unevent]", f).forEach((b) => (b.onclick = () => { this.label("event", { event: b.dataset.iUnevent, on: false }); this.info(); }));
    $$("[data-i-unperson]", f).forEach((b) => (b.onclick = () => { this.unperson(b.dataset.iUnperson); this.info(); }));
    $$("[data-fix]", f).forEach((b) => (b.onclick = () => {
      this.label("date", { d: b.dataset.fix });
      sheet.hidden = true;
      UI.toast("Date set to " + b.dataset.fix);
    }));
  },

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
    sheet.innerHTML = '<form class="info"><h3>Search from this photo</h3>' +
      (d ? '<p><button type="button" data-cal>📅 ' + (d.length === 10 ? "This day" : d.length === 7 ? "This month" : "This year") + " on the calendar</button></p>" : "") +
      '<div class="sf-opts">' +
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
    if ($("[data-cal]", f)) $("[data-cal]", f).onclick = () => this.calendarFrom();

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
      Search.extra = who.map((n) => ({ key: "people", value: n }));
      if (atPlace) Search.extra.push({ key: "place", value: lab.place.place });
      tg.forEach((t) => Search.extra.push({ key: "tags", value: t }));

      if (every) Search.extra.unshift({ key: "md", value: d.slice(5) });
      $$("[data-hevent]", f).filter((b) => b.checked).forEach((b) => Search.extra.push({ key: "event", value: b.dataset.hevent }));
      if (pick === "around") Search.setAround(d, parseInt(f.days.value, 10));
      if (sim) Search.extra.unshift({ key: "sim", value: r.h + ":" + sim });
      Search.drawChips();
      sheet.hidden = true;

      this.photoReturn = { list: this.list, at: this.at };
      this.closeNow();
      this.show("search");
      Search.run();
    };
  },

  calendarFrom() {
    const r = this.list[this.at];
    const s = Labels.get(r.h);
    const d = dateOf(r) || "";
    if (!d) return UI.toast("No date known for this photo");
    $("#sheet").hidden = true;
    this.photoReturn = { list: this.list, at: this.at };
    this.closeNow();
    Stats.showDay(d, s && s.date && s.dateTo);
  },

  async shareLink() {
    const r = this.list[this.at];
    const url = new URL("./", location.href).href + "#p=" + r.h;
    if (navigator.share) {
      navigator.share({ title: r.name, url }).catch(() => {});
      return;
    }
    try {
      await navigator.clipboard.writeText(url);
      UI.toast("Link copied: whoever has the app opens this photo with it");
    } catch (e) {
      UI.toast("Could not copy the link: " + url);
    }
  },
  openLink(h) {
    LINK = "";
    const row = Index.byHash.get(h);
    if (row) this.open(0, [row]);
    else UI.toast("The shared photo is not in the photo list here (yet): the list refreshes nightly.");
  },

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
      const fill = () => People.fillSugg(sugg, $("input", f).value, (n) => { $("input", f).value = n; f.requestSubmit(); });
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

  filterOptions() {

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

  tagOptions() {
    const a = document.activeElement;
    if (!$("#addf-value").childElementCount && !(a && $("#chips").contains(a))) Search.drawChips();
  },

  restoreFilters() {
    let f = null;
    try { f = JSON.parse(lsGet("photos_filters") || "null"); } catch (e) { f = null; }
    if (f) Search.restore(f);

    $("#sort").value = "random";
    $("#variety").hidden = false;
  },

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
    let i = cur.i, r, pos;
    if (rnd) {

      const order = all.slice().sort((x, z) => hashString(x.p + "#" + t) - hashString(z.p + "#" + t));
      const n = order.length, was = order.findIndex((x) => x.p === cur.p);
      i = advance === false && was >= 0 ? was : was >= 0 ? (was + 1) % n : Math.max(0, i) % n;
      r = order[i];
      pos = (i + 1) + " of " + n;
    } else {
      let round = roundOf(cur.e);
      const at = (n) => { const k = n % round.ys.length, rows = round.per[k]; return rows[Math.floor(n / round.ys.length) % rows.length]; };

      if (!(advance === false && i >= 0 && i < round.n && at(i).p === cur.p)) {
        i += 1;
        if (i >= round.n) { cur.e += 1; i = 0; round = roundOf(cur.e); }
      }
      r = at(i);
      const yRows = round.per[i % round.ys.length];
      pos = "year " + (i % round.ys.length + 1) + " of " + round.ys.length + ", photo " + (Math.floor(i / round.ys.length) % yRows.length + 1) + " of " + yRows.length;
    }
    cur.i = i;
    cur.p = r.p;
    lsSet(key, JSON.stringify(cur));
    const year = dateOf(r).slice(0, 4);
    this.dayPick.set(year, r);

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
      this.dailyLabels(r) +
      '<div class="daily-bar"><label class="switch"><input type="checkbox" id="daily-random"' + (rnd ? " checked" : "") +
      '><span class="track"></span>Random order</label><span class="muted small">' + esc(pos) + "</span>" +
      '<button id="daily-next" title="Next photo" aria-label="Next photo">↻</button></div>';
    $("#daily-random", box).onchange = (ev) => { lsSet("todayRandom", ev.target.checked ? "1" : "0"); this.today(false); };
    $("#daily-next", box).onclick = () => this.today(true);
    await this.dailyPhoto(box, r);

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

  dailyLabels(r) {
    const s = Labels.get(r.h) || EMPTY_LABELS;
    const chips = (s.fav ? '<span class="chip">★ favourite</span>' : "") +
      People.namesIn(r.h).concat(People.handIn(r.h)).map((n) => '<span class="chip person">👤 ' + esc(n) + "</span>").join("") +
      (s.event ? '<span class="chip event">🎉 ' + esc(s.event) + "</span>" : "") +
      (s.place ? '<span class="chip">📍 ' + esc(s.place.place) + "</span>" : "") +
      Array.from(s.tags).sort().map((t) => '<span class="chip">' + esc(t) + "</span>").join("");
    return chips ? '<div class="chips daily-chips">' + chips + "</div>" : "";
  },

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
        row("Data fields<small>What the app knows about each photo, and where it is kept</small>", '<button id="s-fields">Show</button>') +
        row("Data map<small>Where the data lives and who may change it</small>", '<button id="s-map">Show</button>')) +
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
    $("#s-fields").onclick = () => this.docSheet("fields.html");
    $("#s-map").onclick = () => this.docSheet("map.html");
    const man = $("#s-dropbox");
    if (man) man.onclick = () => this.dropboxSheet();
  },

  async docSheet(name) {
    const sheet = $("#sheet");
    sheet.innerHTML = '<form class="info doc"><p class="muted">Loading…</p></form>';
    sheet.hidden = false;
    let text = "";
    try { text = await Backend.readDoc(name); } catch (e) { text = ""; }
    const live = name === "fields.html"
      ? '<p class="muted small">This phone: ' + Index.rows.length.toLocaleString() + " photos in the list (built " +
        esc(String(Index.built).replace("T", " ").slice(0, 16)) + "), " + Labels.own.length.toLocaleString() + " label events from here, " +
        Object.keys(Labels.others).length + " other logs.</p>" : "";
    sheet.innerHTML = '<form class="info doc">' + (text || '<p class="muted">Not found: run <code>python -m imgrepo.app_docs</code> on a computer.</p>') +
      live + '<div class="row"><button type="button" data-cancel>Close</button></div></form>';
    $("[data-cancel]", sheet).onclick = () => (sheet.hidden = true);
  },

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

const FigZoom = {
  st: null,
  swallow: 0,
  wire(fig, r, zin, zout) {
    const inner = $(".ph-zoom", fig), img = $("img", fig);
    if (!this.st || this.st.h !== r.h) this.st = { h: r.h, s: 1, x: 0, y: 0 };
    const z = this.st;
    let big = false, g = null;
    const apply = () => {
      if (img.naturalWidth) fig.style.setProperty("--ar", img.naturalWidth / img.naturalHeight);
      const w = fig.clientWidth;

      if (!w && z.s > 1) { fig.style.height = ""; inner.style.width = ""; requestAnimationFrame(() => fig.isConnected && apply()); return; }

      const h0 = img.naturalWidth ? w * img.naturalHeight / img.naturalWidth : fig.clientHeight;
      fig.style.height = z.s > 1 ? h0 + "px" : "";
      fig.classList.toggle("zoomed", z.s > 1);
      inner.style.width = z.s > 1 ? w * z.s + "px" : "";
      if (z.s === 1) { z.x = 0; z.y = 0; }

      if (img.naturalWidth) {
        z.x = Math.min(0, Math.max(w - w * z.s, z.x));
        z.y = Math.min(0, Math.max(h0 - h0 * z.s, z.y));
      }
      inner.style.transform = z.s > 1 ? "translate(" + z.x + "px," + z.y + "px)" : "";
      zout.disabled = z.s === 1;
      zin.disabled = z.s >= 8;
      if (z.s > 1 && !big && r.k !== "video") {
        big = true;
        UI.bigUrl(r).then((url) => { if (url && img.isConnected) img.src = url; });
      }
    };

    const zoomAt = (s, m) => {
      s = Math.max(1, Math.min(8, s));
      const k = s / z.s;
      z.x = m.x - (m.x - z.x) * k;
      z.y = m.y - (m.y - z.y) * k;
      z.s = s;
      apply();
    };
    const mid = () => ({ x: fig.clientWidth / 2, y: fig.clientHeight / 2 });
    zin.onclick = () => zoomAt(z.s * 1.6, mid());
    zout.onclick = () => zoomAt(z.s / 1.6 < 1.15 ? 1 : z.s / 1.6, mid());
    const pt = (t) => { const b = fig.getBoundingClientRect(); return { x: t.clientX - b.left, y: t.clientY - b.top }; };
    const begin = (e) => {
      const ts = Array.from(e.touches).map(pt);
      if (ts.length >= 2) g = { pinch: true, d: Math.hypot(ts[0].x - ts[1].x, ts[0].y - ts[1].y), s: z.s, x: z.x, y: z.y,
        m: { x: (ts[0].x + ts[1].x) / 2, y: (ts[0].y + ts[1].y) / 2 } };
      else if (ts.length === 1 && z.s > 1) g = { pinch: false, m: ts[0], x: z.x, y: z.y, moved: false };
      else g = null;
    };
    fig.addEventListener("touchstart", begin, { passive: true });
    fig.addEventListener("touchmove", (e) => {
      if (!g) return;
      e.preventDefault();
      const ts = Array.from(e.touches).map(pt);
      if (g.pinch && ts.length >= 2) {
        const d = Math.hypot(ts[0].x - ts[1].x, ts[0].y - ts[1].y);
        const m = { x: (ts[0].x + ts[1].x) / 2, y: (ts[0].y + ts[1].y) / 2 };

        z.s = g.s; z.x = g.x + m.x - g.m.x; z.y = g.y + m.y - g.m.y;
        zoomAt(g.s * d / g.d, m);
      } else if (!g.pinch && ts.length === 1) {
        if (Math.hypot(ts[0].x - g.m.x, ts[0].y - g.m.y) > 8) g.moved = true;
        z.x = g.x + ts[0].x - g.m.x;
        z.y = g.y + ts[0].y - g.m.y;
        apply();
      }
    }, { passive: false });
    fig.addEventListener("touchend", (e) => {
      if (!g) return;
      if (g.pinch || g.moved) this.swallow = Date.now() + 400;
      if (e.touches.length) begin(e);
      else g = null;
    });

    fig.addEventListener("wheel", (e) => {
      if (e.ctrlKey) {
        e.preventDefault();
        zoomAt(z.s * (e.deltaY < 0 ? 1.25 : 0.8), pt(e));
      } else if (z.s > 1) {
        e.preventDefault();
        z.x -= e.deltaX;
        z.y -= e.deltaY;
        apply();
      }
    }, { passive: false });

    img.addEventListener("load", apply);
    apply();
  },
};

const Zoom = {
  s: 1, x: 0, y: 0,
  img() { return $("#v-media img"); },
  reset() { this.s = 1; this.x = 0; this.y = 0; this.apply(); },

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

  rel(t) {
    const r = $("#v-media").getBoundingClientRect();
    return { x: t.clientX - r.left - r.width / 2, y: t.clientY - r.top - r.height / 2 };
  },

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
      if (e.touches.length) { begin(e); return; }
      st = null;
      if (was.mode === "swipe" && was.moved) {
        const dx = was.p.x - was.m.x;
        if (Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(was.p.y - was.m.y)) UI.step(dx < 0 ? 1 : -1);
        return;
      }
      if (was.mode === "pinch" || was.moved) return;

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

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const Dates = {
  at: 0,
  last: null,
  undo: null,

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

  random() { return lsGet("photos_dt_random") === "1"; },

  numbered(name) {
    const m = name.match(/^(.*?)(\d{3,})\D*$/);
    return m ? [m[1].toLowerCase(), parseInt(m[2], 10)] : null;
  },

  neighbours(r) {
    const me = this.numbered(r.name);
    if (!me || !r.cam) return [];
    const near = [];
    for (const x of Index.rows) {
      if (x === r || x.cam !== r.cam) continue;
      const s = Labels.get(x.h);
      if (s && s.baddate) continue;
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
    this.render();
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

const FACE_VERDICTS = { person: "Named", mixed: "Several people", not_face: "Not faces", unknown: "Unknown people" };
const FACE_PAGE = 30;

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

  async load(revP, quick) {
    let rev = null;
    const cached = await Store.get("kv", "faces");
    if (quick && cached) rev = cached.rev;
    else {
      try {
        rev = await (revP || Backend.facesRev());
      } catch (e) {  }
    }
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

    this.loose = data.loose || [];
  },

  faceName(f) {
    const s = Labels.get(f[0]);
    return (s && s.faces && s.faces.get(f[1])) || "";
  },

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

  isUnknown(f) {
    const s = Labels.get(f[0]);
    return !!(s && s.unknown && s.unknown.has(f[1]));
  },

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

  handIn(h) {
    const s = Labels.get(h);
    if (!s || !s.people.size) return [];
    const faced = new Set(this.namesIn(h));
    return Array.from(new Set(Array.from(s.people, (n) => this.canon(n)))).filter((n) => !faced.has(n)).sort((a, b) => a.localeCompare(b));
  },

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

      if (rv.verdict === "unknown") {
        if ((rv.wrong || []).includes(this.key(f))) return { f, state: "open", label: "?" };
        return { f, state: "unknown", label: "unknown person" };
      }
      return { f, state: rv.verdict, label: rv.verdict === "mixed" ? "several" : "not a face" };
    });
  },

  namesIn(h) {
    const out = new Set();
    for (const x of this.facesIn(h)) if (x.state.startsWith("named")) out.add(x.label);
    return Array.from(out).sort((a, b) => a.localeCompare(b));
  },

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

  family(name) {
    const k = this.canon(name);
    const out = { parent: new Set(), child: new Set(), spouse: new Set(), sibling: new Set() };
    const links = [];
    for (const [key, on] of Labels.rels) {
      if (!on) continue;
      const [a, rel, b] = key.split("\t");
      links.push([this.canon(a), rel, this.canon(b)]);
    }
    for (const [a, rel, b] of links) {
      if (a === b) continue;
      if (rel === "parent") { if (a === k) out.parent.add(b); if (b === k) out.child.add(a); }
      if (rel === "spouse") { if (a === k) out.spouse.add(b); if (b === k) out.spouse.add(a); }
    }
    for (const [a, rel, b] of links) if (rel === "parent" && out.parent.has(b) && a !== k) out.sibling.add(a);
    return out;
  },

  relate(name, kind, other) {
    if (kind === "child") Labels.add({ h: "", p: "" }, "rel", { name: other, rel: "parent", to: name, on: true });
    else Labels.add({ h: "", p: "" }, "rel", { name, rel: kind, to: other, on: true });
  },

  unrelate(name, kind, other) {
    const k = this.canon(name), o = this.canon(other);
    const off = [];
    for (const [key, on] of Labels.rels) {
      if (!on) continue;
      const [a, rel, b] = key.split("\t");
      const ca = this.canon(a), cb = this.canon(b);
      const hit = kind === "parent" ? rel === "parent" && ca === k && cb === o
        : kind === "child" ? rel === "parent" && ca === o && cb === k
        : rel === "spouse" && ((ca === k && cb === o) || (ca === o && cb === k));
      if (hit) off.push([{ h: "", p: "" }, "rel", { name: a, rel, to: b, on: false }]);
    }
    Labels.addEach(off);
  },

  faceOf(name) {
    const p = this.everyone().get(this.canon(name));
    if (!p || !p.faces.length) return null;
    let best = p.faces[0];
    for (const f of p.faces) if (f[4] * f[5] > best[4] * best[5]) best = f;
    return best;
  },

  fillSugg(box, typed, pick) {
    const names = this.suggest(typed);
    box.innerHTML = names.map((n) => '<button type="button" data-name="' + esc(n) + '">' +
      (this.faceOf(n) ? '<canvas width="128" height="128"></canvas>' : "") + esc(n) + "</button>").join("");
    $$("[data-name]", box).forEach((b) => {
      const cv = $("canvas", b);
      if (cv) this.drawFace(cv, this.faceOf(b.dataset.name));
      b.onclick = () => pick(b.dataset.name);
    });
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

    else if (this.random()) {
      const seed = taskSeed("photos_pp_seed");
      q.sort((a, b) => hashString(seed + a.id) - hashString(seed + b.id));
    }
    this.queue = q;
    this.at = Math.max(0, Math.min(this.at, q.length - 1));
  },
  random() { return lsGet("photos_pp_random") === "1"; },

  tapPhoto() { return lsGet("photos_pp_tap") !== "mark"; },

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

      html += '<div class="pp-bar"><div class="pp-sugg" id="pp-sugg"></div>' +
        '<form id="pp-form" class="pp-row"><input id="pp-name" placeholder="Who is this?" autocomplete="off" enterkeyhint="done">' +
        '<button type="submit" class="primary">Name it</button></form>' +
        '<div class="pp-row"><button id="pp-prev"' + (this.at ? "" : " disabled") + ' aria-label="Previous">‹</button>' +
        '<button id="pp-mixed">Several</button><button id="pp-unknown">Unknown</button><button id="pp-notface">Not faces</button>' +
        '<button id="pp-skip"' + (this.at < this.queue.length - 1 ? "" : " disabled") + ' aria-label="Skip">›</button></div></div>';
    }
    return html + "</div>";
  },

  drawFaces() {
    const c = this.queue[this.at];
    const fs = this.faces(c).slice(0, this.shown);
    $$("#faces-body .face").forEach((b) => this.drawFace($("canvas", b), fs[parseInt(b.dataset.face, 10)]));
  },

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

  anyTest(v, h) {
    const face = this.faceSize().has(h), named = this.anyonePhotos().has(h);
    if (v === SOMEONE) return face || named;
    if (v === UNKNOWN_PERSON) return face && !named;
    return !face && !named;
  },

  anyonePhotos() {
    const m = this.everyone();
    if (this._any && this._anyOf === m) return this._any;
    const out = new Set();
    for (const p of m.values()) for (const h of p.photos) out.add(h);
    this._any = out; this._anyOf = m;
    return out;
  },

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

    const redraw = () => { if (UI.current === "faces") this.render(); };
    $$("[data-unmerge]", f).forEach((b) => (b.onclick = () => {
      this.unmerge(b.dataset.unmerge);
      this.namesSheet(pick, done);
      redraw();

      if (done && pick) done(this.everyone().has(this.canon(pick)) ? this.canon(pick) : this.canon(b.dataset.unmerge));
    }));
    if (pick) f.to.focus();
    f.onsubmit = (ev) => {
      ev.preventDefault();
      const from = f.from.value, to = f.to.value.trim();
      if (!from || !to) return;
      if (to === from) return UI.toast("Same name");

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
      const fill = () => this.fillSugg(sugg, $("#pp-name").value, (n) => { $("#pp-name").value = n; fill(); });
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

const Tree = {
  person: null,
  NW: 96, NH: 112, GAP: 18, ROW: 170,

  graph(name) {
    const root = People.canon(name);
    const parents = new Map(), children = new Map(), spouses = new Map();
    const add = (m, a, b) => { if (!m.has(a)) m.set(a, new Set()); m.get(a).add(b); };
    for (const [key, on] of Labels.rels) {
      if (!on) continue;
      const [x, rel, y] = key.split("\t");
      const a = People.canon(x), b = People.canon(y);
      if (a === b) continue;
      if (rel === "parent") { add(parents, a, b); add(children, b, a); }
      if (rel === "spouse") { add(spouses, a, b); add(spouses, b, a); }
    }
    const gen = new Map([[root, 0]]);
    const order = [root];
    for (let i = 0; i < order.length; i++) {
      const n = order[i], g = gen.get(n);
      const step = (m, d) => { for (const o of m.get(n) || []) if (!gen.has(o)) { gen.set(o, g + d); order.push(o); } };
      step(spouses, 0); step(parents, -1); step(children, 1);
    }
    return { root, gen, order, parents, children, spouses };
  },

  layout(G) {
    const { NW, GAP } = this;
    const rows = new Map();
    for (const n of G.order) { const g = G.gen.get(n); if (!rows.has(g)) rows.set(g, []); rows.get(g).push(n); }
    const gens = Array.from(rows.keys()).sort((a, b) => a - b);
    const units = new Map();
    for (const g of gens) {
      const seen = new Set(), us = [];
      for (const n of rows.get(g)) {
        if (seen.has(n)) continue;
        const u = [n];
        seen.add(n);
        for (let i = 0; i < u.length; i++) for (const s of G.spouses.get(u[i]) || []) if (!seen.has(s) && G.gen.get(s) === g) { seen.add(s); u.push(s); }
        us.push(u);
      }
      units.set(g, us);
    }
    const x = new Map();
    const width = (u) => u.length * NW + (u.length - 1) * GAP;
    const put = (u, left) => u.forEach((n, i) => x.set(n, left + i * (NW + GAP) + NW / 2));
    for (const g of gens) { let left = 0; for (const u of units.get(g)) { put(u, left); left += width(u) + 2 * GAP; } }
    const mean = (ns) => ns.reduce((s, n) => s + x.get(n), 0) / ns.length;
    const centre = (u) => (x.get(u[0]) + x.get(u[u.length - 1])) / 2;
    const sweep = (g, near) => {
      const us = units.get(g);
      const want = us.map((u) => {
        const ns = [];
        for (const n of u) for (const o of near.get(n) || []) if (x.has(o) && G.gen.get(o) !== g) ns.push(o);
        return ns.length ? mean(ns) : centre(u);
      });
      const idx = us.map((u, i) => i).sort((a, b) => want[a] - want[b]);
      let right = -Infinity, shift = 0;
      const lefts = [];
      for (const i of idx) {
        const left = Math.max(want[i] - width(us[i]) / 2, right + 2 * GAP);
        lefts.push(left);
        shift += left + width(us[i]) / 2 - want[i];
        right = left + width(us[i]);
      }
      shift /= idx.length;
      idx.forEach((i, j) => put(us[i], lefts[j] - shift));
      units.set(g, idx.map((i) => us[i]));
    };
    for (let it = 0; it < 4; it++) {
      for (const g of gens.slice(1)) sweep(g, G.parents);
      for (const g of gens.slice(0, -1).reverse()) sweep(g, G.children);
    }
    const y = new Map(G.order.map((n) => [n, (G.gen.get(n) - gens[0]) * this.ROW]));
    return { x, y };
  },
  render() {
    const box = $("#tree-body");
    const G = this.graph(this.person);
    this.person = G.root;
    const head = '<div class="row tr-head"><button class="rv-back" id="tr-back">‹ ' + esc(G.root) + '</button>' +
      '<span style="flex:1"></span><button id="tr-out" aria-label="Zoom out">−</button><button id="tr-in" aria-label="Zoom in">＋</button>' +
      '<button id="tr-fit">Fit</button></div>';
    if (G.order.length < 2) {
      box.innerHTML = head + '<p class="muted">No family linked to ' + esc(G.root) + " yet: add parents, spouses or children on their page.</p>";
      return this.wireHead();
    }
    const P = this.layout(G);
    const { NW, NH } = this;
    const xs = G.order.map((n) => P.x.get(n)), ys = G.order.map((n) => P.y.get(n));
    const x0 = Math.min(...xs) - NW / 2 - 20, y0 = Math.min(...ys) - 20;
    const W = Math.max(...xs) + NW / 2 + 20 - x0, H = Math.max(...ys) + NH + 20 - y0;
    const L = (n) => P.x.get(n) - x0, T = (n) => P.y.get(n) - y0;

    const lines = [];
    const drawn = new Set();
    for (const n of G.order) for (const s of G.spouses.get(n) || []) {
      const k = [n, s].sort().join("\t");
      if (drawn.has(k) || !P.x.has(s)) continue;
      drawn.add(k);
      lines.push('<path class="tr-sp" d="M' + L(n) + " " + (T(n) + 38) + "L" + L(s) + " " + (T(s) + 38) + '"/>');
    }
    const fams = new Map();
    for (const c of G.order) {
      const ps = Array.from(G.parents.get(c) || []).filter((p) => P.x.has(p)).sort();
      if (!ps.length) continue;
      const k = ps.join("\t");
      if (!fams.has(k)) fams.set(k, { ps, cs: [] });
      fams.get(k).cs.push(c);
    }
    let lane = 0;
    for (const { ps, cs } of fams.values()) {
      const ax = ps.reduce((s, p) => s + L(p), 0) / ps.length;
      const ay = Math.max(...ps.map((p) => T(p))) + (ps.length > 1 ? 38 : NH);
      const top = Math.min(...cs.map((c) => T(c)));
      const bus = top - 16 - (lane++ % 3) * 8;
      let d = "M" + ax + " " + ay + "V" + bus;
      const lx = Math.min(ax, ...cs.map(L)), rx = Math.max(ax, ...cs.map(L));
      d += "M" + lx + " " + bus + "H" + rx;
      for (const c of cs) d += "M" + L(c) + " " + bus + "V" + T(c);
      lines.push('<path class="tr-pc" d="' + d + '"/>');
    }
    const nodes = G.order.map((n) => '<button class="tr-n' + (n === G.root ? " root" : "") + '" data-n="' + esc(n) + '" style="left:' + (L(n) - NW / 2) + "px;top:" + T(n) + 'px">' +
      (People.faceOf(n) ? '<canvas width="144" height="144"></canvas>' : '<span class="tr-none">?</span>') + "<span>" + esc(n) + "</span></button>");
    box.innerHTML = head + '<div id="tr-wrap"><div id="tr-world" style="width:' + W + "px;height:" + H + 'px">' +
      '<svg width="' + W + '" height="' + H + '">' + lines.join("") + "</svg>" + nodes.join("") + "</div></div>";
    this.W = W; this.H = H;
    $$(".tr-n", box).forEach((b) => {
      const cv = $("canvas", b);
      if (cv) People.drawFace(cv, People.faceOf(b.dataset.n));
      b.onclick = () => { if (!this.moved) this.open(b.dataset.n); };
    });
    this.wireHead();
    this.wirePan($("#tr-wrap"));
    this.fit(G.root, P, x0, y0);
  },
  wireHead() {
    $("#tr-back").onclick = () => history.back();
    const zoomBy = (f) => { const w = $("#tr-wrap"); if (w) this.zoom(f, w.clientWidth / 2, w.clientHeight / 2); };
    $("#tr-in").onclick = () => zoomBy(1.3);
    $("#tr-out").onclick = () => zoomBy(1 / 1.3);
    $("#tr-fit").onclick = () => this.fit();
  },

  fit() {
    const w = $("#tr-wrap");
    if (!w) return;
    const s = Math.min(1, (w.clientWidth - 16) / this.W, (w.clientHeight - 16) / this.H);
    this.v = { s: Math.max(s, 0.15), x: 0, y: 0 };
    this.v.x = (w.clientWidth - this.W * this.v.s) / 2;
    this.v.y = Math.max(8, (w.clientHeight - this.H * this.v.s) / 2);
    this.apply();
  },
  apply() {
    const wd = $("#tr-world");
    if (wd) wd.style.transform = "translate(" + this.v.x + "px," + this.v.y + "px) scale(" + this.v.s + ")";
  },

  zoom(f, px, py) {
    const s = Math.min(3, Math.max(0.1, this.v.s * f));
    const k = s / this.v.s;
    this.v.x = px - (px - this.v.x) * k;
    this.v.y = py - (py - this.v.y) * k;
    this.v.s = s;
    this.apply();
  },
  wirePan(w) {
    const pts = new Map();
    let last = null;
    const state = () => {
      const ps = Array.from(pts.values());
      if (ps.length === 1) return { x: ps[0].x, y: ps[0].y, d: 0 };
      return { x: (ps[0].x + ps[1].x) / 2, y: (ps[0].y + ps[1].y) / 2, d: Math.hypot(ps[0].x - ps[1].x, ps[0].y - ps[1].y) };
    };
    const at = (ev) => { const r = w.getBoundingClientRect(); return { x: ev.clientX - r.left, y: ev.clientY - r.top }; };
    w.onpointerdown = (ev) => {
      pts.set(ev.pointerId, at(ev));
      if (pts.size === 1) { this.moved = false; this.travel = 0; }
      last = state();
    };
    w.onpointermove = (ev) => {
      if (!pts.has(ev.pointerId)) return;
      pts.set(ev.pointerId, at(ev));
      const now = state();
      if (pts.size > 2) return;
      this.travel += Math.abs(now.x - last.x) + Math.abs(now.y - last.y);
      if (this.travel > 10 || pts.size === 2) {
        if (!this.moved) { this.moved = true; for (const id of pts.keys()) if (w.setPointerCapture) w.setPointerCapture(id); }
        this.v.x += now.x - last.x;
        this.v.y += now.y - last.y;
        if (pts.size === 2 && last.d && now.d) this.zoom(now.d / last.d, now.x, now.y);
        else this.apply();
      }
      last = now;
    };
    const up = (ev) => {
      pts.delete(ev.pointerId);
      last = pts.size ? state() : null;

      if (!pts.size && this.moved) setTimeout(() => (this.moved = false), 50);
    };
    w.onpointerup = up;
    w.onpointercancel = up;
    w.onwheel = (ev) => {
      ev.preventDefault();
      const p = at(ev);
      this.zoom(Math.exp(-ev.deltaY / 400), p.x, p.y);
    };
  },

  open(n) {
    UI.show("stats");
    Stats.person = n;
    Stats.shownFaces = 60;
    history.replaceState({ view: "stats", person: n }, "");
    UI.top = { view: "stats", person: n };
    Stats.renderPerson();
    $("main").scrollTop = 0;
  },

  show(name) {
    this.person = People.canon(name);
    UI.show("tree");
    history.replaceState({ view: "tree", person: this.person }, "");
    UI.top = { view: "tree", person: this.person };
    this.render();
    $("main").scrollTop = 0;
  },
};

const TRules = {

  all() {
    const ev = People.everyone();
    const out = [];
    for (const [id, r] of Labels.trules) {
      const ps = r.people.map((n) => ev.get(People.canon(n)));
      let hs = [];
      if (ps.length && ps.every(Boolean)) {
        const [first, ...rest] = ps.slice().sort((a, b) => a.photos.size - b.photos.size);
        hs = Array.from(first.photos).filter((h) => rest.every((q) => q.photos.has(h)));
      }
      const rows = hs.map((h) => Index.byHash.get(h)).filter((x) => x && !(Labels.get(x.h) || EMPTY_LABELS).del);
      out.push(Object.assign({ id, rows, broken: rows.filter((x) => this.breaks(r, x)) }, r));
    }
    return out.sort((a, b) => (b.t || "").localeCompare(a.t || ""));
  },

  known(x) {
    const s = Labels.get(x.h) || EMPTY_LABELS;
    if (s.date) return s.rel ? "" : s.date.slice(0, 10);
    return s.baddate || !x.d ? "" : x.d.slice(0, 10);
  },

  breaks(r, x) {
    const d = this.known(x);
    if (!d) return false;
    return r.rel === "after" ? lastDay(d) <= r.d : (d + "-01-01").slice(0, 10) >= r.d;
  },

  index() {
    const m = new Map();
    for (const r of this.all()) for (const x of r.rows) {
      if (!m.has(x.h)) m.set(x.h, { lo: "", hi: "", broken: [] });
      const b = m.get(x.h);
      if (r.rel === "after" && r.d > b.lo) b.lo = r.d;
      if (r.rel === "before" && (!b.hi || r.d < b.hi)) b.hi = r.d;
      if (r.broken.includes(x)) b.broken.push(r);
    }
    return m;
  },
  text(r) { return "Photos with " + r.people.join(" + ") + " were taken " + r.rel + " " + r.d; },

  parse(text, rel) {
    const t = text.trim();
    if (/^(18|19|20)\d\d$/.test(t)) return rel === "after" ? t + "-12-31" : t + "-01-01";
    if (/^(18|19|20)\d\d-\d\d$/.test(t)) return rel === "after" ? lastDay(t) : t + "-01";
    return /^(18|19|20)\d\d-\d\d-\d\d$/.test(t) ? t : null;
  },
  add(people, rel, d) {
    Labels.add({ h: "", p: "" }, "trule", { id: "r" + Date.now().toString(36), people, rel, d, on: true });
  },
  remove(id) { Labels.add({ h: "", p: "" }, "trule", { id, on: false }); },
};

const Order = {
  person: "",
  sel: new Set(),
  selecting: false,
  selInfo() { return this.selecting ? (this.sel.size ? this.sel.size + " selected · hold one to drag them" : "tap faces to select") : ""; },
  undo: null,
  drag: null,
  press: null,
  shown: 120,
  extraYears: new Set(),

  row(f) { return Index.byHash.get(f[0]); },

  yearOf(k) { return (this.known(this.byKey.get(k)) || "").slice(0, 4); },

  known(f) {
    const r = this.row(f);
    const s = Labels.get(f[0]) || EMPTY_LABELS;
    if (s.date) return s.rel ? "" : s.date.slice(0, 10);
    if (s.baddate || !r || !r.d) return "";
    return r.d.slice(0, 10);
  },

  before(a, b) { return a < b && !b.startsWith(a); },
  short(d) { return d.slice(0, 7); },

  choices() {
    return Array.from(People.everyone()).filter(([, p]) => p.faces.length >= 2)
      .sort((a, b) => b[1].faces.length - a[1].faces.length || a[0].localeCompare(b[0]));
  },

  pick(all) {
    if (this.person && all.some(([n]) => n === this.person)) return;
    const kept = People.canon(lsGet("photos_or_person") || "");
    this.person = all.some(([n]) => n === kept) ? kept : all.length ? all[0][0] : "";
  },
  pairKey(a, b) { return a < b ? a + "|" + b : b + "|" + a; },

  links() {
    const older = new Map(), younger = new Map(), moved = new Set();
    const link = (m, x, y) => { if (!m.has(x)) m.set(x, new Set()); m.get(x).add(y); };
    for (const [pk, rel] of Labels.fages) {
      if (rel !== "younger" && rel !== "older") continue;
      const [a, b] = pk.split("|");
      if (!this.byKey.has(a) || !this.byKey.has(b)) continue;
      const [y, o] = rel === "younger" ? [a, b] : [b, a];
      link(older, y, o); link(younger, o, y);
      moved.add(a); moved.add(b);
    }
    return { older, younger, moved };
  },

  reach(m, k) {
    const seen = new Set(), todo = [k];
    while (todo.length) for (const x of m.get(todo.pop()) || []) if (!seen.has(x)) { seen.add(x); todo.push(x); }
    return seen;
  },

  sequence(fs, L) {
    const base = fs.slice().sort((a, b) => !!this.known(a) - !!this.known(b) || (this.known(a) || "").localeCompare(this.known(b) || "") ||
      a[0].localeCompare(b[0]) || a[1] - b[1]).map((f) => People.key(f));

    const at = new Map(base.map((k, i) => [k, L.moved.has(k) && Labels.fpri.has(k) ? Labels.fpri.get(k) : i]));
    this.at = at;
    const need = new Map();
    for (const [o, ys] of L.younger) need.set(o, ys.size);
    const heap = [];
    const push = (k) => {
      heap.push(k);
      let i = heap.length - 1;
      while (i) { const p = (i - 1) >> 1; if (at.get(heap[p]) <= at.get(heap[i])) break; [heap[p], heap[i]] = [heap[i], heap[p]]; i = p; }
    };
    const pop = () => {
      const top = heap[0], last = heap.pop();
      if (heap.length) {
        heap[0] = last;
        let i = 0;
        for (;;) {
          const l = 2 * i + 1, r = l + 1;
          let m = i;
          if (l < heap.length && at.get(heap[l]) < at.get(heap[m])) m = l;
          if (r < heap.length && at.get(heap[r]) < at.get(heap[m])) m = r;
          if (m === i) break;
          [heap[m], heap[i]] = [heap[i], heap[m]]; i = m;
        }
      }
      return top;
    };
    for (const k of base) if (!need.get(k)) push(k);
    const out = [], done = new Set();
    while (heap.length) {
      const k = pop();
      out.push(k); done.add(k);
      for (const o of L.older.get(k) || []) { need.set(o, need.get(o) - 1); if (!need.get(o)) push(o); }
    }

    for (const k of base) if (!done.has(k)) out.push(k);
    return out;
  },

  bounds(L, k) {
    const ds = (s) => Array.from(s, (x) => this.known(this.byKey.get(x))).filter(Boolean).sort();
    const lo = ds(this.reach(L.younger, k)), hi = ds(this.reach(L.older, k));
    return { lo: lo.length ? lo[lo.length - 1] : "", hi: hi.length ? hi[0] : "" };
  },

  render() {
    const box = $("#order-body");
    const all = this.choices();
    this.pick(all);
    const p = People.everyone().get(this.person);
    const fs = p ? p.faces.filter((f) => this.row(f)) : [];
    this.byKey = new Map(fs.map((f) => [People.key(f), f]));
    const L = this.links();
    this.rules = TRules.index();

    const order = this.sequence(fs, L);
    const groups = new Map();
    for (const k of order) { const y = this.yearOf(k); if (!groups.has(y)) groups.set(y, []); groups.get(y).push(k); }
    const ys = Array.from(groups.keys()).filter(Boolean).concat(Array.from(this.extraYears)).map(Number);
    const years = [""];
    if (ys.length) for (let y = Math.min(...ys); y <= Math.max(...ys); y++) years.push(String(y));
    this.seq = [].concat(...years.map((y) => groups.get(y) || []));
    const shown = this.seq.slice(0, this.shown);
    this.bunchName = new Map();
    for (const k of this.seq) {
      const b = Labels.fbunch.get(k);
      if (b && !this.bunchName.has(b)) { const n = this.bunchName.size; this.bunchName.set(b, n < 26 ? String.fromCharCode(65 + n) : String(n + 1)); }
    }
    const tile = (k) => {

      const d = this.known(this.byKey.get(k)), moved = Labels.fpri.has(k) && L.moved.has(k);
      let bd = L.moved.has(k) ? this.bounds(L, k) : null;

      const rb = this.rules.get(k.split(":")[0]);
      if (rb && (rb.lo || rb.hi)) {
        bd = bd ? Object.assign({}, bd) : { lo: "", hi: "" };
        if (rb.lo && (!bd.lo || rb.lo > bd.lo)) bd.lo = rb.lo;
        if (rb.hi && (!bd.hi || rb.hi < bd.hi)) bd.hi = rb.hi;
      }
      const bad = (bd && d && ((bd.lo && this.before(d, bd.lo)) || (bd.hi && this.before(bd.hi, d)))) || (d && rb && rb.broken.length);
      let tag = "";
      if (d) tag = '<span class="or-d' + (bad ? " bad" : "") + '">' + (bad ? "⚠ " : "📅 ") + esc(this.short(d)) + "</span>";
      else if (bd && (bd.lo || bd.hi)) tag = '<span class="or-d range">' + (bd.lo && bd.hi ? esc(this.short(bd.lo)) + "…" + esc(this.short(bd.hi))
        : bd.lo ? "after " + esc(this.short(bd.lo)) : "before " + esc(this.short(bd.hi))) + "</span>";
      const b = Labels.fbunch.get(k);
      if (b) tag += '<span class="of-b" title="Cannot tell which is older in this bunch">≈' + esc(this.bunchName.get(b)) + "</span>";
      return '<button class="of-t' + (moved ? " moved" : "") + (this.sel.has(k) ? " sel" : "") + '" data-k="' + esc(k) + '"><canvas width="168" height="168"></canvas>' + tag + "</button>";
    };
    box.innerHTML = '<div class="or-head"><button class="rv-back" id="or-back">‹ Tasks</button><select id="or-person" aria-label="Person">' +
      (all.length ? all.map(([n, q]) => '<option value="' + esc(n) + '"' + (n === this.person ? " selected" : "") + ">" + esc(n) + " (" +
        q.faces.length.toLocaleString() + " faces)</option>").join("") : '<option value="">No one named yet</option>') + "</select>" +
      (this.undo ? '<button id="or-undo" aria-label="Undo">↶</button>' : "") + "</div>" +
      '<p class="muted small">Experimental. One band per year, earliest first; faces with no date in No year. Hold a face and drop it where it belongs: ' +
      "in its band it is then older than the face before it and younger than the one after; in another year's band its photo gets that year " +
      "(a photo that already has a date asks first). Framed faces were moved; the place of the others in a band means nothing. " +
      "Tap a face for its photo. A long press picks a face (Select turns on); then taps pick more and holding one drags them all, in their order; " +
      "≈ Can't tell marks the picked faces as a bunch whose order cannot be told (a tap then picks the whole bunch). " + this.seq.filter((k) => Labels.fpri.has(k) && L.moved.has(k)).length.toLocaleString() + " moved.</p>" +
      '<div class="of-bar"><label class="switch small"><input type="checkbox" id="of-select"' + (this.selecting ? " checked" : "") +
        '><span class="track"></span>Select</label><span class="muted small" id="of-count">' + this.selInfo() + "</span>" +
        '<span class="of-acts"><button id="of-bunch" hidden>≈ Can\'t tell</button><button id="of-unbunch" hidden>✕ Unbunch</button>' +
        '<button id="of-clear"' + (this.sel.size ? "" : " hidden") + ">Clear</button></span></div>" +
      '<div class="of-forget">Drop here to take back its place</div>' +
      this.bandsHtml(years, groups, new Set(shown), tile) +
      (this.seq.length > this.shown ? '<p><button id="of-more">Show ' + Math.min(120, this.seq.length - this.shown) + " more (" +
        (this.seq.length - this.shown).toLocaleString() + " left)</button></p>" : "") +
      '<form id="of-year" class="pt-add"><input name="y" inputmode="numeric" placeholder="Add a year band, e.g. 1985" autocomplete="off"><button>＋ Year</button></form>' +
      this.rulesHtml();
    $$(".of-t", box).forEach((t) => People.drawFace($("canvas", t), this.byKey.get(t.dataset.k)));
    this.wire(box);
  },

  rulesHtml() {
    const rs = TRules.all();
    return '<h4 style="margin:16px 0 4px">Time rules</h4><p class="muted small">What you know without dates, e.g. every photo with two people ' +
      "was taken after they met. Undated faces get the bound; dated photos against a rule get ⚠ (their date or the rule is wrong).</p>" +
      rs.map((r) => '<div class="of-rule"><span>' + esc(TRules.text(r)) + ' <span class="muted small">· ' + r.rows.length.toLocaleString() + " photos" +
        (r.broken.length ? ' · <b class="warn">' + r.broken.length + " break it</b>" : "") + "</span></span>" +
        (r.broken.length ? '<button data-rshow="' + esc(r.id) + '">Show</button>' : "") +
        '<button data-rdel="' + esc(r.id) + '" aria-label="Remove rule">✕</button></div>').join("") +
      '<form id="of-rule" class="of-rform"><input name="p" list="dl-people" placeholder="People, comma separated" value="' + esc(this.person) + '" autocomplete="off">' +
      '<select name="rel" aria-label="When"><option value="after">taken after</option><option value="before">taken before</option></select>' +
      '<input name="d" placeholder="2005-12-31 or 2005" autocomplete="off"><button>＋ Rule</button></form>';
  },
  wireRules(box) {
    $("#dl-people").innerHTML = People.names().map((n) => '<option value="' + esc(n) + '">').join("");
    $$("[data-rdel]", box).forEach((b) => (b.onclick = () => { TRules.remove(b.dataset.rdel); this.keep(() => this.render()); }));
    $$("[data-rshow]", box).forEach((b) => (b.onclick = () => {
      const r = TRules.all().find((x) => x.id === b.dataset.rshow);
      if (r && r.broken.length) UI.open(0, r.broken);
    }));
    $("#of-rule", box).onsubmit = (ev) => {
      ev.preventDefault();
      const f = ev.target;
      const names = People.names();
      const people = [];
      for (const typed of f.p.value.split(",").map((x) => x.trim()).filter(Boolean)) {
        const n = names.find((x) => x.toLowerCase() === typed.toLowerCase());
        if (!n) return UI.toast("No one named " + typed + " yet");
        if (!people.some((x) => People.canon(x) === People.canon(n))) people.push(People.canon(n));
      }
      if (!people.length) return UI.toast("Name at least one person");
      const d = TRules.parse(f.d.value, f.rel.value);
      if (!d) return UI.toast("A date: 2005, 2005-12 or 2005-12-31");
      TRules.add(people, f.rel.value, d);
      this.keep(() => this.render());
    };
  },
  keep(fn) { const top = $("main").scrollTop; fn(); $("main").scrollTop = top; },

  bandsHtml(years, groups, shown, tile) {
    let last = 0;
    years.forEach((y, i) => { if ((groups.get(y) || []).some((k) => shown.has(k))) last = i; });
    return '<div class="of-bands">' + years.slice(0, last + 1).map((y) => {
      const ks = (groups.get(y) || []).filter((k) => shown.has(k));
      if (!ks.length && !y) return "";
      return '<div class="of-band' + (ks.length ? "" : " empty") + '" data-y="' + y + '"><div class="of-y">' + (y || "No year") +
        (ks.length ? "<small>" + (groups.get(y) || []).length + "</small>" : "") + "</div>" +
        (ks.length ? '<div class="of-seq">' + ks.map(tile).join("") + "</div>" : '<div class="of-drop">drop here: ' + y + "</div>") + "</div>";
    }).join("") + "</div>";
  },

  openAt(k) {
    const rows = [], at = new Map();
    for (const x of this.seq.slice(0, this.shown)) {
      const r = this.row(this.byKey.get(x));
      if (r && !at.has(r.h)) { at.set(r.h, rows.length); rows.push(r); }
    }
    const f = this.byKey.get(k);
    if (f && at.has(f[0])) UI.open(at.get(f[0]), rows);
  },

  write(list, pris, bunches = [], dates = []) {
    if (!list.length && !pris.length && !bunches.length && !dates.length) return;
    this.undo = { dates, list: list.map(([pk]) => [pk, Labels.fages.get(pk) || ""]),
      pris: pris.map(([k]) => [k, Labels.fpri.has(k) ? Labels.fpri.get(k) : null]),
      bunches: bunches.map(([k]) => [k, Labels.fbunch.get(k) || ""]) };
    this.put(list, pris, bunches);
  },
  put(list, pris, bunches = []) {
    const top = $("main").scrollTop;
    const rowOf = (x) => this.row(this.byKey.get(x)) || Index.byHash.get(x.split(":")[0]);
    Labels.addEach(list.map(([pk, rel]) => {
      const [a, b] = pk.split("|");
      return [rowOf(a), "fage", { a, b, rel }];
    }).concat(pris.map(([k, pri]) => [rowOf(k), "fpri", { k, pri }]), bunches.map(([k, bunch]) => [rowOf(k), "fbunch", { k, bunch }])));
    lsSet("photos_or_person", this.person);
    this.sel.clear();
    this.render();
    $("main").scrollTop = top;
  },
  undoIt() {
    if (!this.undo) return;
    const u = this.undo;
    this.undo = null;
    Labels.addEach([].concat(...(u.dates || []).map(([r, f, bad]) => [[r, "date", f]].concat(bad ? [[r, "baddate", { on: true }]] : []))));
    this.put(u.list, u.pris, u.bunches);
  },

  place(ks, at, dates = []) {
    const moving = new Set(ks);
    const block = this.seq.filter((x) => moving.has(x));
    const band = this.seq.filter((x) => !moving.has(x) && this.yearOf(x) === at.y);
    const i = at.k ? band.indexOf(at.k) : -1;
    const j = i < 0 ? band.length : i + (at.after ? 1 : 0);
    const shown = new Set(this.seq.slice(0, this.shown));
    const prev = band[j - 1], next = shown.has(band[j]) ? band[j] : undefined;
    const want = new Map();
    for (const [pk, rel] of Labels.fages) {
      if (!rel) continue;
      const [a, b] = pk.split("|");
      if (moving.has(a) !== moving.has(b)) want.set(pk, "");
    }
    const rel = (a, b, r) => { const pk = this.pairKey(a, b); want.set(pk, a < b ? r : r === "younger" ? "older" : "younger"); };
    for (const k of block) {
      if (prev) rel(k, prev, "older");
      if (next) rel(k, next, "younger");
    }
    const list = Array.from(want).filter(([pk, r]) => (Labels.fages.get(pk) || "") !== r);

    const p = (x) => this.at.get(x);
    const lo = prev ? p(prev) : next ? p(next) - 1 : 0, hi = next ? p(next) : lo + 1;
    this.write(list, block.map((k, n) => [k, lo + (hi - lo) * (n + 1) / (block.length + 1)]), [], dates);
  },

  drop(ks, at) {
    const off = ks.filter((k) => this.yearOf(k) !== at.y);
    if (!at.y && off.length) return UI.toast("A dated face cannot go to No year: mark its photo's date wrong (🕓?) first");
    const rows = new Map();
    for (const k of off) { const r = this.row(this.byKey.get(k)); if (r) rows.set(r.h, r); }
    const dated = Array.from(rows.values()).filter((r) => this.known([r.h]));
    const go = () => {
      const dates = Array.from(rows.values()).map((r) => { const s = Labels.get(r.h) || EMPTY_LABELS; return [r, dateFields(s), s.baddate]; });
      Labels.addEach([].concat(...dates.map(([r, , bad]) => [[r, "date", { d: at.y }]].concat(bad ? [[r, "baddate", { on: false }]] : []))));
      if (dates.length) this.render();
      this.place(ks, at, dates);
    };
    if (!dated.length) return go();
    const ds = dated.map((r) => this.short(this.known([r.h])));
    this.ask((dated.length === 1 ? "This photo is dated " + ds[0] : dated.length + " photos already have dates (" + Array.from(new Set(ds)).slice(0, 4).join(", ") + ")") +
      ": set " + (dated.length === 1 ? "it" : "them") + " to " + at.y + "?", go);
  },

  ask(text, go) {
    const old = $(".of-ask");
    if (old) old.remove();
    const b = document.createElement("div");
    b.className = "of-ask";
    b.innerHTML = "<span>" + esc(text) + '</span><button class="primary">Set</button><button>Cancel</button>';
    $("#order-body").appendChild(b);
    const [yes, no] = $$("button", b);
    yes.onclick = () => { b.remove(); go(); };
    no.onclick = () => b.remove();
  },

  bunch(ks) {
    const id = "b" + Date.now().toString(36);
    const inside = new Set(ks);
    const list = [];
    for (const [pk, rel] of Labels.fages) if (rel && pk.split("|").every((x) => inside.has(x))) list.push([pk, ""]);
    this.write(list, [], ks.map((k) => [k, id]));
  },
  unbunch(ks) {
    this.write([], [], ks.filter((k) => Labels.fbunch.has(k)).map((k) => [k, ""]));
  },

  toggle(k) {
    const b = Labels.fbunch.get(k), box = $("#order-body");
    const ks = b ? this.seq.filter((x) => Labels.fbunch.get(x) === b) : [k];
    const on = !this.sel.has(k);
    for (const x of ks) {
      on ? this.sel.add(x) : this.sel.delete(x);
      const el = $('.of-t[data-k="' + CSS.escape(x) + '"]', box);
      if (el) el.classList.toggle("sel", on);
    }
    this.selBar();
  },

  selBar() {
    const ks = Array.from(this.sel);
    $("#of-count").textContent = this.selInfo();
    $("#of-clear").hidden = !ks.length;
    $("#of-bunch").hidden = ks.length < 2;
    $("#of-unbunch").hidden = !ks.some((k) => Labels.fbunch.has(k));
  },
  forget(ks) {
    const moving = new Set(ks);
    const list = [];
    for (const [pk, rel] of Labels.fages) if (rel && pk.split("|").some((x) => moving.has(x))) list.push([pk, ""]);
    this.write(list, ks.map((k) => [k, null]));
  },

  wire(box) {
    $("#or-back").onclick = () => UI.show("label");
    $("#or-person").onchange = (ev) => {
      this.person = ev.target.value;
      lsSet("photos_or_person", this.person);
      this.undo = null; this.shown = 120; this.sel.clear(); this.extraYears.clear();
      this.render();
      $("main").scrollTop = 0;
    };
    if ($("#or-undo")) $("#or-undo").onclick = () => this.undoIt();
    if ($("#of-more")) $("#of-more").onclick = () => { this.shown += 120; const top = $("main").scrollTop; this.render(); $("main").scrollTop = top; };
    $("#of-select").onchange = (ev) => { this.selecting = ev.target.checked; if (!this.selecting) this.sel.clear(); this.render(); };
    if ($("#of-clear")) $("#of-clear").onclick = () => { this.sel.clear(); this.render(); };
    $("#of-bunch").onclick = () => this.bunch(this.seq.filter((k) => this.sel.has(k)));
    $("#of-unbunch").onclick = () => this.unbunch(Array.from(this.sel));
    this.wireRules(box);
    $("#of-year").onsubmit = (ev) => {
      ev.preventDefault();
      const y = ev.target.y.value.trim();
      if (!/^(18|19|20)\d\d$/.test(y)) return UI.toast("A year, e.g. 1985");
      this.extraYears.add(y);
      const top = $("main").scrollTop;
      this.render();
      $("main").scrollTop = top;
    };
    this.selBar();
    $$(".of-t", box).forEach((t) => {
      t.onclick = () => {
        if (this.dragged) { this.dragged = false; return; }
        if (!this.selecting) return this.openAt(t.dataset.k);
        this.toggle(t.dataset.k);
      };
      t.oncontextmenu = (ev) => ev.preventDefault();
      t.onpointerdown = (ev) => {
        if (ev.button) return;
        clearTimeout(this.press && this.press.timer);
        const p = { x: ev.clientX, y: ev.clientY, k: t.dataset.k };
        p.timer = setTimeout(() => this.startDrag(p), 380);
        this.press = p;
      };
    });
  },

  startDrag(p) {
    if (this.press !== p) return;
    this.press = null;
    const ks = this.sel.has(p.k) ? this.seq.filter((k) => this.sel.has(k)) : [p.k];
    const g = document.createElement("div");
    g.className = "or-ghost";
    g.innerHTML = '<canvas width="128" height="128"></canvas>' + (ks.length > 1 ? "<b>" + ks.length + "</b>" : "");
    People.drawFace($("canvas", g), this.byKey.get(p.k));
    document.body.appendChild(g);
    const srcs = ks.map((k) => $('.of-t[data-k="' + CSS.escape(k) + '"]', $("#order-body"))).filter(Boolean);
    srcs.forEach((t) => t.classList.add("lifted"));
    $("#order-body").classList.add("dragging");
    this.drag = { ks, moving: new Set(ks), ghost: g, x: p.x, y: p.y, x0: p.x, y0: p.y, at: null, mark: null, srcs, k: p.k };
    if (navigator.vibrate) navigator.vibrate(15);
    this.moveDrag(p.x, p.y);
    const scroll = () => {
      if (!this.drag) return;
      const main = $("main"), y = this.drag.y, rc = main.getBoundingClientRect();
      if (y < rc.top + 60) main.scrollTop -= 12;
      else if (y > rc.bottom - 60) main.scrollTop += 12;
      requestAnimationFrame(scroll);
    };
    requestAnimationFrame(scroll);
  },

  moveDrag(x, y) {
    const d = this.drag;
    d.x = x; d.y = y;
    d.ghost.style.transform = "translate(" + (x - 36) + "px," + (y - 36) + "px)";
    const el = document.elementFromPoint(x, y);
    const t = el && el.closest(".of-t"), fz = el && el.closest(".of-forget");
    let at = null, mark = null, side = "";

    if (!(t && t.dataset.k === d.k) || Math.abs(x - d.x0) + Math.abs(y - d.y0) > 60) d.away = true;

    if (t && d.moving.has(t.dataset.k)) at = null;
    else if (fz) { at = "forget"; mark = fz; side = "over"; }
    else if (t && !d.moving.has(t.dataset.k)) {
      const r = t.getBoundingClientRect(), after = x > r.left + r.width / 2;
      at = { y: this.yearOf(t.dataset.k), k: t.dataset.k, after };
      mark = t; side = after ? "drop-after" : "drop-before";
    } else if (el && el.closest(".of-band")) {

      const b = el.closest(".of-band");
      at = { y: b.dataset.y, k: null, after: true };
      mark = b; side = "over";
    }
    if (d.mark && (d.mark !== mark || d.side !== side)) d.mark.classList.remove("drop-before", "drop-after", "over");
    if (mark) mark.classList.add(side);
    d.at = at; d.mark = mark; d.side = side;
  },
  endDrag(drop) {
    const d = this.drag;
    this.drag = null;
    d.ghost.remove();
    if (d.mark) d.mark.classList.remove("drop-before", "drop-after", "over");
    d.srcs.forEach((t) => t.classList.remove("lifted"));
    $("#order-body").classList.remove("dragging");
    this.dragged = true;
    setTimeout(() => (this.dragged = false), 400);

    if (drop && !d.away) {
      if (!this.selecting) { this.selecting = true; $("#of-select").checked = true; }
      return this.toggle(d.k);
    }
    if (!drop || d.at === null) return;
    if (d.at === "forget") this.forget(d.ks);
    else this.drop(d.ks, d.at);
  },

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

    window.addEventListener("touchmove", (ev) => { if (this.drag) ev.preventDefault(); }, { passive: false });
  },
};

const Claims = {
  list: [],
  byHash: new Map(),
  by: "",

  async load(revP, quick) {
    let rev = null;
    const cached = await Store.get("kv", "ml");
    if (quick && cached) rev = cached.rev;
    else {
      try {
        rev = await (revP || Backend.mlRev());
      } catch (e) {  }
    }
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

const VERDICTS = { same: "Keep ★ (the rest are copies)", different: "Different", burst: "Burst", keep: "Burst", trash: "All trash" };

const Review = {
  tab: "open",
  order: "big",
  at: 0,
  queue: [],
  keep: null,
  diff: new Set(),
  last: null,
  bulk: null,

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
        '<div class="rv-actions"><button id="rv-same" class="primary">★ Keep ★</button>' +
        '<button id="rv-burst">≈ Burst</button><button id="rv-different">✗ Different</button></div>' +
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

    let armed = 0;
    if ($("#rv-allburst")) $("#rv-allburst").onclick = (ev) => {
      if (Date.now() - armed > 5000) {
        armed = Date.now();
        ev.target.textContent = "Tap again: " + this.queue.length.toLocaleString() + " answered “Burst”";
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

    $("#rv-burst").onclick = () => this.decide("burst");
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

    this.render();
  },

  allBurst() {
    const batch = "app-" + Date.now().toString(36);
    const list = this.queue.filter((c) => this.isOpen(c)).map((c) => {
      const keepH = this.rows(c)[0].h;
      return [Index.byHash.get(keepH), "review", { ref: c.id, verdict: "burst", keep: keepH, same: [], diff: [], trashed: [], bulk: "all-burst", batch }];
    });
    Labels.addEach(list);
    this.bulk = list.map(([, , f]) => f.ref);
    this.last = null;
    this.at = 0;
    UI.toast(list.length.toLocaleString() + " groups answered “Burst”");
    this.render();
  },
  reopenAll() {
    const ids = (this.bulk || []).filter((id) => { const rv = Labels.reviews.get(id); return rv && (rv.verdict === "burst" || rv.verdict === "keep"); });
    Labels.addEach(ids.map((id) => {
      const rv = Labels.reviews.get(id);
      const c = Claims.list.find((x) => x.id === id);
      return [Index.byHash.get(rv.keep) || this.rows(c)[0], "review", { ref: id, verdict: "open", keep: rv.keep, same: [], diff: [], trashed: [] }];
    }));
    this.bulk = null;
    UI.toast(ids.length.toLocaleString() + " answers taken back");
    this.render();
  },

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

const Loader = {

  CARDS: [[32.2, 38.8, -0.5, "#f8f5ee"], [33, 36.7, 1, "#d3c7ad"], [31.5, 34.6, -1.8, "#f4efe4"],
    [33.3, 32.5, 0.6, "#ddd2bc"], [32.1, 30.4, -1.4, "#efe7d6"], [33.4, 28.3, 1.6, "#d8cdb5"],
    [31.8, 26.2, -0.8, "#f1ebde"], [33.1, 24.1, 1.2, "#e6dcc7"], [32.5, 22, -1, "#f8f5ee"]],

  SCENES: [["#f7c59f", "#fff3c4", "#7a4e3a"], ["#2c3e66", "#f4f1de", "#14213d"], ["#bfe3c0", "#ffe066", "#2f7d32"],
    ["#ffd6e0", "#ff8fab", "#6d597a"], ["#a2d2ff", "#ffffff", "#3d5a80"], ["#e9c46a", "#f4a261", "#264653"],
    ["#cdeac0", "#f9c74f", "#577590"], ["#f4a259", "#ffe8a3", "#5b3a29"], ["#9fd0e0", "#f2b84b", "#1f5a55"]],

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

  step(i, steps, text) {
    const box = $("#status");
    const done = Math.min(this.CARDS.length - 1, Math.round(i * (this.CARDS.length - 1) / steps));
    if (!$(".ldr", box)) box.innerHTML = this.svg(done) + '<div class="ldr-text"></div><div class="ldr-sub muted"></div><div class="ldr-new"></div>';
    else $$(".ldr .card", box).forEach((g, k) => { g.classList.toggle("in", k < done); g.classList.toggle("next", k === done); });
    $(".ldr-text", box).textContent = text;
    $(".ldr-sub", box).textContent = "Step " + Math.min(i + 1, steps) + " of " + steps;
    $(".ldr-new", box).textContent = Index.freshText();
  },

  fail(text) {
    const box = $("#status");
    box.innerHTML = '<p class="warn">' + esc(text) + '</p><button class="primary" id="ldr-retry">Try again</button>';
    $("#ldr-retry").onclick = () => location.reload();
  },
};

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

function checkDesktopMode() {

  const coarse = window.matchMedia("(pointer: coarse)").matches;
  const banner = $("#desktop-mode");
  const wide = window.innerWidth > window.innerHeight;
  const side = wide ? Math.max(screen.width, screen.height) : Math.min(screen.width, screen.height);
  banner.hidden = !(coarse && window.innerWidth > 1.5 * side);
  if (banner.hidden) return;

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

  const resume = Resume.recent();

  const pre = { index: Backend.indexRev(), ml: Backend.mlRev(), faces: Backend.facesRev(), clip: Backend.clipRev(),
    waiting: Backend.listWaiting() };
  Object.values(pre).forEach((p) => p.catch(() => {}));
  Loader.step(0, STEPS, resume ? "Opening where you were…" : "Checking the photo list…");
  try {
    await Index.load((msg) => Loader.step(msg.startsWith("Offline") ? 1 : 0, STEPS, msg), pre.index, resume);
  } catch (e) {
    Loader.fail("Could not load the photo list: " + friendlyError(e));
    return;
  }
  Loader.step(1, STEPS, "Looking for photos waiting to be filed…");
  const waiting = Uploads.load(pre.waiting).catch((e) => UI.toast("Photos waiting to be filed: " + friendlyError(e)));
  if (!resume) await waiting;
  Loader.step(2, STEPS, "Syncing labels…");
  UI.filterOptions();
  UI.restoreFilters();
  UI.syncBadge();
  UI.bagBadge();
  UI.colPickers();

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
    await Claims.load(pre.ml, resume);
  } catch (e) {
    UI.toast("Machine claims: " + friendlyError(e));
  }
  Loader.step(4, STEPS, "Loading face groups…");
  try {
    await People.load(pre.faces, resume);
  } catch (e) {
    UI.toast("Face groups: " + friendlyError(e));
  }
  Loader.step(5, STEPS, "Getting today's photo…");

  Clip.load(pre.clip).then(() => {
    if (!Clip.ready) return;
    Search.drawChips();
    const f = Search.filters();
    if (f.con || f.q || f.variety === "scene" || [].concat(f.sim || []).some((v) => v.endsWith(":subject"))) Search.run();
  }, (e) => UI.toast("Search by meaning: " + e.message));
  Review.badge();
  UI.tagOptions();
  UI.restoreFilters();

  if (resume) UI.today(false);
  else await UI.today();
  Loader.step(6, STEPS, "Ready");
  $("#status").hidden = true;
  if (Index.fresh) UI.toast(Index.freshText() + " · Search → Added to see them");
  $("#app").hidden = false;
  Search.run();
  if (resume) {
    Resume.restore();
    Resume.recheck(pre);
  } else {
    UI.show(lsGet("photos_view") === "search" ? "search" : "today", "start");
  }
  if (LINK) UI.openLink(LINK);
}

const RESUME_MS = 30 * 60 * 1000;
const RESUME_VIEWS = ["today", "search", "label", "stats", "bag", "settings", "review", "faces", "dates", "uploads", "order"];
const Resume = {
  save() {
    if ($("#app").hidden) return;
    const g = $("#grid");
    const viewer = !$("#viewer").hidden && UI.list && UI.list[UI.at];
    lsSet("photos_resume", JSON.stringify({
      t: Date.now(), view: UI.current, scroll: $("main").scrollTop,
      filters: JSON.stringify(Search.filters()), note: $("#result-count").textContent,
      grid: (g._rows || []).slice(0, 500).map((r) => r.h), open: viewer ? viewer.h : "",
    }));
  },
  state() {
    let st = null;
    try { st = JSON.parse(lsGet("photos_resume") || "null"); } catch (e) { st = null; }
    return st && Date.now() - st.t < RESUME_MS ? st : null;
  },
  recent() { return !!this.state(); },
  restore() {
    const st = this.state();
    const view = st && RESUME_VIEWS.includes(st.view) ? st.view : "today";

    if (st && st.grid.length && Search.filters().random && st.filters === JSON.stringify(Search.filters())) {
      const rows = st.grid.map((h) => Index.byHash.get(h)).filter(Boolean);
      if (rows.length) { UI.grid(rows); $("#result-count").textContent = st.note; }
    }
    UI.show(view, "start");
    if (st) requestAnimationFrame(() => ($("main").scrollTop = st.scroll || 0));
    const row = st && st.open && Index.byHash.get(st.open);
    if (row) {
      const rows = $("#grid")._rows || [];
      const i = view === "search" ? rows.indexOf(row) : -1;
      if (i >= 0) UI.open(i, rows);
      else UI.open(0, [row]);
    }
  },

  async recheck(pre) {
    const cached = await Store.get("kv", "index");
    let rev = null;
    try { rev = await pre.index; } catch (e) { rev = null; }
    if (rev !== null && (!cached || cached.rev !== rev)) {
      const bytes = await Backend.indexBytes();
      await Store.put("kv", "index", { rev, bytes });
      UI.toast("A new photo list is in: it shows the next time the app starts (close it and open it again).");
    }
    await Claims.load(pre.ml).catch(() => {});
    await People.load(pre.faces).catch(() => {});
    Review.badge();
  },
};

function wire() {
  $$("nav button").forEach((b) => (b.onclick = () => {
    UI.show(b.dataset.view);
    if (b.dataset.view === "today") UI.today(true);
  }));
  $("#filters").onsubmit = (ev) => {
    ev.preventDefault();
    Search.run();
  };

  $("#filters").onreset = () => setTimeout(() => {
    Search.extra = [];
    Search.drawChips();
    Search.drawClear();
    Search.run();
  }, 0);

  ["from", "to"].forEach((n) => ($("#filters")[n].onchange = () => {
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
  $("#show").onchange = () => Search.showBatch(Search.page || 0);

  $("#variety").onchange = () => Search.run();
  $("#variety").value = "";
  $("#addf-field").onchange = (ev) => Search.addField(ev.target.value);

  const countAdd = () => { if (Search.matched && Search.addCounted !== Search.matched) Search.addOptions(Search.matched); };
  $("#addf-field").addEventListener("pointerdown", countAdd);
  $("#addf-field").addEventListener("focus", countAdd);
  $("#addf-field").addEventListener("keydown", countAdd);
  $("#pagesize").value = String(Search.size());
  $("#pagesize").onchange = (ev) => {
    lsSet("photos_pagesize", ev.target.value);
    Search.run();
  };
  $("#batch").onchange = (ev) => Search.showBatch(parseInt(ev.target.value, 10), true);
  $("#batch-prev").onclick = () => Search.showBatch(Search.page - 1, true);
  $("#batch-next").onclick = () => Search.showBatch(Search.page + 1, true);
  $("#bagbtn").onclick = () => UI.show("bag");

  const likeBag = (fromBag) => {
    if (!Clip.ready) return UI.toast("Search by meaning is not ready yet (the photo vectors come from Pluto).");
    if (!Bag.count()) return UI.toast("The bag is empty: put some photos in it first.");

    Search.likeShown.forEach((h) => Search.likeSeen.add(h));
    Search.likeShown = new Set();
    const withVec = Array.from(Bag.set).filter((h) => Clip.photoVec(h)).length;
    if (!withVec) return UI.toast("None of the " + Bag.count() + " bagged photos has a meaning vector yet (new photos, videos).");

    if (fromBag) { Search.extra = [{ key: "like" }]; $("#closeness").value = "1"; }
    else if (!Search.extra.some((x) => x.key === "like")) Search.extra.push({ key: "like" });
    UI.toast(withVec + " of " + Bag.count() + " bagged photos used" + (fromBag ? "" : "; other filters kept"));
    Search.drawChips();
    UI.show("search");
    Search.run();
    $("main").scrollTop = 0;
  };
  $("#bag-like").onclick = () => likeBag(true);
  $("#like-again").onclick = () => likeBag(false);
  $("#bag-all").onclick = () => {
    const rows = Search.found || [];
    const k = Bag.add(rows);
    UI.toast(k ? k.toLocaleString() + " added to the bag (" + Bag.count().toLocaleString() + " in it)" : "All " + rows.length.toLocaleString() + " are in the bag already");
    $$("#grid .tile").forEach((tl) => UI.tileBadges(tl, $("#grid")._rows[tl.dataset.i]));
  };
  window.addEventListener("popstate", (ev) => UI.onBack(ev));

  const typing = () => { const el = document.activeElement; return !!el && /^(INPUT|TEXTAREA|SELECT)$/.test(el.tagName); };
  const unshift = () => { if (!typing() && (window.scrollY || window.scrollX)) window.scrollTo(0, 0); };
  window.addEventListener("scroll", unshift);
  document.addEventListener("focusout", () => setTimeout(unshift, 150));
  if (window.visualViewport) window.visualViewport.addEventListener("resize", () => setTimeout(unshift, 150));

  if (window.visualViewport) {
    const vp = document.querySelector('meta[name="viewport"]');
    const unzoom = () => {
      if (window.visualViewport.scale <= 1.02 || !vp) return;
      const keep = vp.content;
      vp.content = "width=device-width, initial-scale=1, minimum-scale=1, maximum-scale=1, user-scalable=no";
      setTimeout(() => { vp.content = keep; window.scrollTo(0, 0); }, 100);
    };
    window.visualViewport.addEventListener("resize", () => setTimeout(unzoom, 300));
  }
  Order.init();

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

  $("#v-download").onclick = () => UI.download();
  $("#v-share").onclick = () => UI.shareLink();

  window.addEventListener("hashchange", () => {
    const h = takeLink();
    if (!h) return;
    LINK = h;
    if (!$("#app").hidden) UI.openLink(h);
  });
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
    if (document.visibilityState === "hidden") { Labels.push(); Resume.save(); }
  });
  window.addEventListener("pagehide", () => Resume.save());
}

if ("serviceWorker" in navigator && !new URLSearchParams(location.search).has("mock")) {
  navigator.serviceWorker.register("sw.js").catch(() => {});
}
if (MIXED && !sessionStorage.getItem("photos_heal")) {

  sessionStorage.setItem("photos_heal", "1");
  document.body.insertAdjacentHTML("afterbegin", '<p style="padding:16px">Updating the app…</p>');
  dropOwnCaches().finally(reloadFresh);
} else {
  if (!MIXED) sessionStorage.removeItem("photos_heal");
  wire();
  start();
  if (MIXED) UI.toast("App files are of different versions: Settings → Update, or reopen the app.");
}
