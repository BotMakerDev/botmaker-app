/// <reference types="vite/client" />

interface ImportMetaEnv {
  /** The Firebase web API key, for sign-in in a plain browser only (the app reads google-services.json). */
  readonly VITE_FIREBASE_API_KEY?: string;
  readonly VITE_FIREBASE_APP_ID?: string;
  /** The test relay of a page served for development, and where it signs test users in (devAccount.ts). */
  readonly VITE_DEV_RELAY?: string;
  readonly VITE_DEV_TOKENS?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
