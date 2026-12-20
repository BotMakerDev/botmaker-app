/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** The Firebase web API key, for sign-in in a plain browser only (the app reads google-services.json). */
  readonly VITE_FIREBASE_API_KEY?: string;
  readonly VITE_FIREBASE_APP_ID?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
