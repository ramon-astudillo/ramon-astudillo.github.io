// Photo app settings. The two Dropbox app keys come from the Dropbox App
// Console (setup steps: webapp/README.md). Both are public by design (PKCE,
// no secret), like SharedTODO's.
const CONFIG = {
  // "Photo viewer": Full Dropbox, scopes files.metadata.read +
  // files.content.read ONLY. Dropbox itself refuses any write with it.
  VIEWER_APP_KEY: "afm54wm9v4l7hx7",

  // "Photo labels": App folder, scopes files.metadata.read/write +
  // files.content.read/write. Can only touch its own folder.
  LABELS_APP_KEY: "kmtgu7i9dmtbigo",

  // Must match a redirect URI registered on BOTH Dropbox apps.
  REDIRECT_URI: window.location.origin + window.location.pathname,

  // The photo list, rebuilt nightly by the indexing job.
  INDEX_PATH: "/Pictures/_app_index.json.gz",

  // Machine claims (imgrepo/dups.py --upload), in the labels app folder (so
  // writing them never touches /Pictures). Read with the labels token; without
  // the file the Copies screen is simply empty.
  ML_PATH: "/ml/app_ml.json.gz",

  // Face clusters (imgrepo/faces_cluster.py --upload), same folder and token:
  // the People task. Without the file the task is simply empty.
  FACES_PATH: "/ml/app_faces.json.gz",

  // CLIP vectors (imgrepo/clip.py on Pluto), same folder and token: the photo
  // vectors (int8 rows) and their list of hashes plus ready-made concepts.
  // Without them semantic search is simply not offered.
  CLIP_META_PATH: "/ml/app_clip.json.gz",
  CLIP_VEC_PATH: "/ml/app_clip.bin",
  // The text half of the same model, run in the browser (transformers.js), for typed searches.
  CLIP_TEXT_MODEL: "Xenova/clip-vit-base-patch16",
  // Its fp16 file (127 MB): matches Pluto's vectors (cosine 0.999 on the 30 concepts);
  // the 8-bit "quantized" one (65 MB) only 0.96 (worst 0.87), too loose for ranking.
  CLIP_TEXT_FILE: "text_model_fp16",
  TRANSFORMERS_JS: "https://cdn.jsdelivr.net/npm/@xenova/transformers@2.17.2/dist/transformers.min.js",

  // In the labels app folder: one append-only log per phone.
  EVENTS_DIR: "/events",

  // Photos added from a phone (D35): uploaded with the labels token into its own
  // folder; the nightly job (imgrepo/uploads.py) files them into the library.
  // Until then the app shows them from these folders (viewer token, Full Dropbox).
  UPLOADS_DIR: "/uploads",
  WAITING_FOLDERS: ["/Apps/photo-labeler/uploads", "/Pictures/_staging/manual_add"],

  // Search shows every match up to this many, a random sample above it.
  EXHAUSTIVE_LIMIT: 500,
  SAMPLE_SIZE: 120,

  // Bump with sw.js CACHE_NAME on every deploy that changes these files.
  APP_VERSION: "121",
};
