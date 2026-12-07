// Dropbox access for the photo app: two OAuth2 PKCE logins (no SDK).
//
//   viewer  - Full Dropbox, READ-ONLY scopes: the index, thumbnails, photos.
//   labels  - App folder, read/write: the label logs, nothing else.
//
// The page never calls a Dropbox endpoint that moves, deletes or writes
// outside the labels app folder; with the viewer token Dropbox would refuse
// it anyway. Backend (below) is what app.js uses; Mock is the same interface
// against webapp/dev_server.py, for testing without Dropbox.

function makeAuth(name, appKey) {
  const LS_REFRESH = "photos_" + name + "_refresh_token";
  const SS_VERIFIER = "photos_" + name + "_pkce_verifier";
  let token = null;
  let expiresAt = 0;

  function b64url(bytes) {
    let s = "";
    for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
    return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  }

  function isLinked() {
    return !!localStorage.getItem(LS_REFRESH);
  }

  function unlink() {
    localStorage.removeItem(LS_REFRESH);
    token = null;
    expiresAt = 0;
  }

  async function startLogin() {
    const verifier = b64url(crypto.getRandomValues(new Uint8Array(64)));
    sessionStorage.setItem(SS_VERIFIER, verifier);
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier));
    const params = new URLSearchParams({
      client_id: appKey,
      response_type: "code",
      code_challenge: b64url(new Uint8Array(digest)),
      code_challenge_method: "S256",
      redirect_uri: CONFIG.REDIRECT_URI,
      token_access_type: "offline",
      state: name,
    });
    window.location.assign("https://www.dropbox.com/oauth2/authorize?" + params);
  }

  // Exchanges ?code= when this login's state came back. The code is
  // single-use, so the URL is cleaned before the exchange.
  async function finishLogin(code) {
    const verifier = sessionStorage.getItem(SS_VERIFIER);
    sessionStorage.removeItem(SS_VERIFIER);
    const resp = await fetch("https://api.dropboxapi.com/oauth2/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        code,
        grant_type: "authorization_code",
        client_id: appKey,
        redirect_uri: CONFIG.REDIRECT_URI,
        code_verifier: verifier,
      }),
    });
    if (!resp.ok) throw new Error("Dropbox login failed: " + (await resp.text()));
    const data = await resp.json();
    localStorage.setItem(LS_REFRESH, data.refresh_token);
    token = data.access_token;
    expiresAt = Date.now() + data.expires_in * 1000;
  }

  async function getToken() {
    if (token && Date.now() < expiresAt - 60000) return token;
    const refresh = localStorage.getItem(LS_REFRESH);
    if (!refresh) throw new Error("Not connected to Dropbox (" + name + ")");
    const resp = await readFetch("https://api.dropboxapi.com/oauth2/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: refresh, client_id: appKey }),
    });
    if (!resp.ok) {
      if (resp.status === 400 || resp.status === 401) unlink();
      throw new Error("Dropbox session ended (" + name + "): " + (await resp.text()));
    }
    const data = await resp.json();
    token = data.access_token;
    expiresAt = Date.now() + data.expires_in * 1000;
    return token;
  }

  return { name, isLinked, unlink, startLogin, finishLogin, getToken };
}

const Auth = {
  viewer: makeAuth("viewer", CONFIG.VIEWER_APP_KEY),
  labels: makeAuth("labels", CONFIG.LABELS_APP_KEY),

  // Call once on load: finishes whichever login just redirected back.
  async handleRedirect() {
    const url = new URL(window.location.href);
    const code = url.searchParams.get("code");
    const state = url.searchParams.get("state");
    if (!code) return null;
    url.searchParams.delete("code");
    url.searchParams.delete("state");
    window.history.replaceState({}, "", url.pathname + url.search);
    const auth = Auth[state];
    if (!auth) throw new Error("Unknown login came back: " + state);
    await auth.finishLogin(code);
    return state;
  },
};

// -- Dropbox calls -------------------------------------------------------------

// A fetch that tries again (after 0.8 s, then 2.5 s) when the network drops the
// request before any answer ("Failed to fetch" on a phone). Only for calls that
// change nothing on Dropbox, so a repeat is harmless.
async function readFetch(url, opts) {
  const waits = [800, 2500];
  for (let i = 0; ; i++) {
    try {
      return await fetch(url, opts);
    } catch (e) {
      if (!(e instanceof TypeError) || i >= waits.length) throw e;
      await new Promise((ok) => setTimeout(ok, waits[i]));
    }
  }
}
const READ_ONLY = /^files\/(get_metadata|list_folder|list_folder\/continue|get_temporary_link|download|get_thumbnail_batch)$/;

async function rpc(auth, endpoint, args) {
  const resp = await (READ_ONLY.test(endpoint) ? readFetch : fetch)("https://api.dropboxapi.com/2/" + endpoint, {
    method: "POST",
    headers: { Authorization: "Bearer " + (await auth.getToken()), "Content-Type": "application/json" },
    body: JSON.stringify(args),
  });
  if (resp.status === 409) return { error: await resp.json() };
  if (!resp.ok) throw new Error(endpoint + " failed: " + (await resp.text()));
  return resp.json();
}

async function contentCall(auth, endpoint, args, body) {
  const headers = {
    Authorization: "Bearer " + (await auth.getToken()),
    // Non-ASCII in this header must be escaped (Dropbox docs, "HTTP headers").
    "Dropbox-API-Arg": JSON.stringify(args).replace(/[\u007f-￿]/g,
      (c) => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0")),
  };
  if (body !== undefined) headers["Content-Type"] = "application/octet-stream";
  const resp = await (READ_ONLY.test(endpoint) ? readFetch : fetch)("https://content.dropboxapi.com/2/" + endpoint, { method: "POST", headers, body });
  if (resp.status === 409) return null;
  if (!resp.ok) throw new Error(endpoint + " failed: " + (await resp.text()));
  return resp;
}

// Testing on the phone over USB (adb reverse): the page is opened as
// localhost, and the photo list comes from webapp/dev_server.py instead of
// Dropbox. Photos and labels still use the real Dropbox. Never true on the
// published page.
const LOCAL_INDEX = ["localhost", "127.0.0.1"].includes(location.hostname);

const DropboxBackend = {
  mock: false,

  // The index file's revision, to skip re-downloading an unchanged one.
  async indexRev() {
    if (LOCAL_INDEX) return (await (await fetch("mock/index-rev")).text()) || null;
    const r = await rpc(Auth.viewer, "files/get_metadata", { path: CONFIG.INDEX_PATH });
    return r.error ? null : r.rev;
  },

  async indexBytes() {
    if (LOCAL_INDEX) return (await fetch("mock/index")).arrayBuffer();
    const resp = await contentCall(Auth.viewer, "files/download", { path: CONFIG.INDEX_PATH });
    if (!resp) throw new Error("No photo index on Dropbox yet (" + CONFIG.INDEX_PATH + ")");
    return resp.arrayBuffer();
  },

  // Machine claims file (imgrepo/dups.py): revision (null: no file) and bytes.
  async mlRev() {
    if (LOCAL_INDEX) return (await (await fetch("mock/ml-rev")).text()) || null;
    const r = await rpc(Auth.labels, "files/get_metadata", { path: CONFIG.ML_PATH });
    return r.error ? null : r.rev;
  },

  async mlBytes() {
    if (LOCAL_INDEX) return (await fetch("mock/ml")).arrayBuffer();
    const resp = await contentCall(Auth.labels, "files/download", { path: CONFIG.ML_PATH });
    if (!resp) throw new Error("No claims file");
    return resp.arrayBuffer();
  },

  // Face clusters file (imgrepo/faces_cluster.py): revision (null: no file) and bytes.
  async facesRev() {
    if (LOCAL_INDEX) return (await (await fetch("mock/faces-rev")).text()) || null;
    const r = await rpc(Auth.labels, "files/get_metadata", { path: CONFIG.FACES_PATH });
    return r.error ? null : r.rev;
  },

  async facesBytes() {
    if (LOCAL_INDEX) return (await fetch("mock/faces")).arrayBuffer();
    const resp = await contentCall(Auth.labels, "files/download", { path: CONFIG.FACES_PATH });
    if (!resp) throw new Error("No face clusters file");
    return resp.arrayBuffer();
  },

  // CLIP files (imgrepo/clip.py): one revision for both (null: none), then each file's bytes.
  async clipRev() {
    if (LOCAL_INDEX) return (await (await fetch("mock/clip-rev")).text()) || null;
    const a = await rpc(Auth.labels, "files/get_metadata", { path: CONFIG.CLIP_META_PATH });
    const b = await rpc(Auth.labels, "files/get_metadata", { path: CONFIG.CLIP_VEC_PATH });
    return a.error || b.error ? null : a.rev + "/" + b.rev;
  },

  async clipBytes(which) {
    if (LOCAL_INDEX) return (await fetch("mock/clip-" + which)).arrayBuffer();
    const resp = await contentCall(Auth.labels, "files/download", { path: which === "meta" ? CONFIG.CLIP_META_PATH : CONFIG.CLIP_VEC_PATH });
    if (!resp) throw new Error("No CLIP file");
    return resp.arrayBuffer();
  },

  // paths -> { path: dataURL or null }, up to 25 per call.
  async thumbs(paths, size) {
    const out = {};
    const resp = await readFetch("https://content.dropboxapi.com/2/files/get_thumbnail_batch", {
      method: "POST",
      headers: { Authorization: "Bearer " + (await Auth.viewer.getToken()), "Content-Type": "application/json" },
      body: JSON.stringify({
        entries: paths.map((path) => ({ path, format: "jpeg", size: size || "w256h256", mode: "fitone_bestfit" })),
      }),
    });
    if (!resp.ok) throw new Error("thumbnails failed: " + (await resp.text()));
    const data = await resp.json();
    data.entries.forEach((e, i) => {
      out[paths[i]] = e[".tag"] === "success" ? "data:image/jpeg;base64," + e.thumbnail : null;
    });
    return out;
  },

  // A 4-hour link to the original file (photos too big for a thumbnail, videos).
  async link(path) {
    const r = await rpc(Auth.viewer, "files/get_temporary_link", { path });
    if (r.error) throw new Error("Could not open " + path);
    return r.link;
  },

  // The original file, as a Blob (read-only token: files/download).
  async download(path) {
    const resp = await contentCall(Auth.viewer, "files/download", { path });
    if (!resp) throw new Error("not found on Dropbox");
    return resp.blob();
  },

  async listEventFiles() {
    const r = await rpc(Auth.labels, "files/list_folder", { path: CONFIG.EVENTS_DIR });
    if (r.error) return []; // folder not made yet: no labels anywhere
    let entries = r.entries;
    let page = r;
    while (page.has_more) {
      page = await rpc(Auth.labels, "files/list_folder/continue", { cursor: page.cursor });
      entries = entries.concat(page.entries);
    }
    return entries.filter((e) => e[".tag"] === "file").map((e) => ({ name: e.name, rev: e.rev }));
  },

  async readEvents(name) {
    const resp = await contentCall(Auth.labels, "files/download", { path: CONFIG.EVENTS_DIR + "/" + name });
    return resp ? resp.text() : "";
  },

  // Only this phone's own log, overwritten whole (it only ever grows).
  async writeEvents(name, text) {
    await contentCall(Auth.labels, "files/upload",
      { path: CONFIG.EVENTS_DIR + "/" + name, mode: "overwrite", mute: true }, text);
  },

  // A photo from this phone into the labels app folder (D35): never overwrites
  // (a same name gets " (1)"). Big files go in 8 MB parts. Returns Dropbox's
  // metadata (path_display, content_hash, size).
  async upload(file, onPart) {
    const path = CONFIG.UPLOADS_DIR + "/" + file.name;
    const commit = { path, mode: "add", autorename: true, mute: true,
      client_modified: new Date(file.lastModified).toISOString().replace(/\.\d+Z$/, "Z") };
    const PART = 8 * 1024 * 1024;
    let resp;
    if (file.size <= PART) {
      resp = await contentCall(Auth.labels, "files/upload", commit, file);
    } else {
      const start = await contentCall(Auth.labels, "files/upload_session/start", { close: false }, file.slice(0, PART));
      const id = (await start.json()).session_id;
      let off = PART;
      for (; off + PART < file.size; off += PART) {
        if (onPart) onPart(off / file.size);
        await contentCall(Auth.labels, "files/upload_session/append_v2",
          { cursor: { session_id: id, offset: off }, close: false }, file.slice(off, off + PART));
      }
      resp = await contentCall(Auth.labels, "files/upload_session/finish",
        { cursor: { session_id: id, offset: off }, commit }, file.slice(off));
    }
    if (!resp) throw new Error("Dropbox refused " + file.name);
    return resp.json();
  },

  // Photos waiting to be filed tonight (app uploads, _staging/manual_add), read
  // with the viewer token (Full Dropbox, read only).
  async listWaiting() {
    const out = [];
    for (const folder of CONFIG.WAITING_FOLDERS) {
      let page = await rpc(Auth.viewer, "files/list_folder", { path: folder, recursive: true });
      if (page.error) continue; // not made yet
      for (;;) {
        page.entries.filter((e) => e[".tag"] === "file").forEach((e) => out.push(e));
        if (!page.has_more) break;
        page = await rpc(Auth.viewer, "files/list_folder/continue", { cursor: page.cursor });
      }
    }
    return out;
  },
};

// Same interface, served by webapp/dev_server.py (?mock in the URL).
const MockBackend = {
  mock: true,
  async indexRev() {
    return (await (await fetch("mock/index-rev")).text()) || null;
  },
  async indexBytes() {
    return (await fetch("mock/index")).arrayBuffer();
  },
  async mlRev() {
    return (await (await fetch("mock/ml-rev")).text()) || null;
  },
  async mlBytes() {
    return (await fetch("mock/ml")).arrayBuffer();
  },
  async facesRev() {
    return (await (await fetch("mock/faces-rev")).text()) || null;
  },
  async facesBytes() {
    return (await fetch("mock/faces")).arrayBuffer();
  },
  async clipRev() {
    return (await (await fetch("mock/clip-rev")).text()) || null;
  },
  async clipBytes(which) {
    return (await fetch("mock/clip-" + which)).arrayBuffer();
  },
  async thumbs(paths) {
    const out = {};
    for (const p of paths) out[p] = "mock/thumb?p=" + encodeURIComponent(p);
    return out;
  },
  async link(path) {
    return "mock/thumb?big=1&p=" + encodeURIComponent(path);
  },
  async download(path) {
    return (await fetch(await this.link(path))).blob();
  },
  async listEventFiles() {
    return (await fetch("mock/events")).json();
  },
  async readEvents(name) {
    return (await fetch("mock/events/" + encodeURIComponent(name))).text();
  },
  async writeEvents(name, text) {
    const r = await fetch("mock/events/" + encodeURIComponent(name), { method: "PUT", body: text });
    if (!r.ok) throw new Error("mock write failed");
  },
  async upload(file) {
    throw new Error("No uploads in the mock");
  },
  async listWaiting() {
    return [];
  },
};
