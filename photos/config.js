const CONFIG = {

  VIEWER_APP_KEY: "afm54wm9v4l7hx7",

  LABELS_APP_KEY: "kmtgu7i9dmtbigo",

  REDIRECT_URI: window.location.origin + window.location.pathname,

  INDEX_PATH: "/Pictures/_app_index.json.gz",

  ML_PATH: "/ml/app_ml.json.gz",

  FACES_PATH: "/ml/app_faces.json.gz",

  CLIP_META_PATH: "/ml/app_clip.json.gz",
  CLIP_VEC_PATH: "/ml/app_clip.bin",

  CLIP_TEXT_MODEL: "Xenova/clip-vit-base-patch16",

  CLIP_TEXT_FILE: "text_model_fp16",
  TRANSFORMERS_JS: "https://cdn.jsdelivr.net/npm/@xenova/transformers@2.17.2/dist/transformers.min.js",

  DOCS_DIR: "/docs",

  EVENTS_DIR: "/events",

  UPLOADS_DIR: "/uploads",
  APP_FOLDER: "/Apps/photo-labeler",
  WAITING_FOLDERS: ["/Apps/photo-labeler/uploads", "/Pictures/_staging/manual_add"],

  EXHAUSTIVE_LIMIT: 500,
  SAMPLE_SIZE: 120,

  APP_VERSION: "167",
};
