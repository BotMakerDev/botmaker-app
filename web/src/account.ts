import { Capacitor } from "@capacitor/core";
import { FirebaseAuthentication } from "@capacitor-firebase/authentication";
import { forgetDeviceId, forgetOwnJoins } from "./accountSocket";
import { devAccounts, devBackend } from "./devAccount";
import { setDeviceFrameSource } from "./relaySocket";
import { forgetDeviceKeys, x25519Supported } from "./seal";

/*
 * Sign-in to the BotMaker account: a Firebase user of project `botmaker-pilot`, with Google or GitHub.
 *
 * In the app, the native Firebase Authentication plugin (@capacitor-firebase/authentication) signs in; it reads the
 * Android config from android/app/google-services.json, so no Firebase key is in this code. In a plain browser the
 * Firebase JS SDK does, with its web config from the build's environment (VITE_FIREBASE_API_KEY, VITE_FIREBASE_APP_ID);
 * without them a browser has no sign-in, and QR pairing is all it offers.
 *
 * "One account per email" stays on in Firebase: signing in with GitHub for an email that already has a Google account
 * (or the reverse) fails with account-exists-with-different-credential. Then the other provider signs in and the
 * first is linked to that user, so one person keeps one uid.
 *
 * Nothing here logs a token.
 */

export type Provider = "google" | "github";

/** What the sign-in screen says when this WebView cannot make the device key. QR pairing stays available. */
export const UPDATE_WEBVIEW = "Update Android System WebView to use accounts";

export const FIREBASE_PROJECT = "botmaker-pilot";

/** The sign-in calls account.ts needs, from the native plugin or the web SDK. */
export interface AuthBackend {
  currentUid?(): Promise<string | null>;
  /** What the account calls the signed-in user: a name, else an email. Only shown on this phone. */
  currentName?(): Promise<string | null>;
  /** Signs in with the provider; the signed-in uid. */
  signIn(provider: Provider): Promise<string>;
  /** Links the provider to the signed-in user, after `cause` (the collision) said it belongs to them; the uid. */
  link(provider: Provider, cause: unknown): Promise<string>;
  /** The signed-in user's Firebase ID token; a fresh one when `forceRefresh`. */
  idToken(forceRefresh: boolean): Promise<string>;
  signOut(): Promise<void>;
  /** Deletes the Firebase user (after the relay deleted the account). */
  deleteUser(): Promise<void>;
}

/** True for Firebase's "an account already exists with a different credential" (native: kebab case; web: auth/…). */
export function accountExists(e: unknown): boolean {
  const code = typeof e === "object" && e !== null ? (e as { code?: unknown }).code : undefined;
  return typeof code === "string" && /(^|\/)account-exists-with-different-credential$/.test(code);
}

const other = (p: Provider): Provider => (p === "google" ? "github" : "google");

/**
 * Signs in with `provider`. If the email already has an account through the other provider, signs in with that one
 * and links `provider` to it: one uid either way. Any other failure (a cancel, no network) is thrown as is.
 */
export async function signIn(provider: Provider, backend: AuthBackend): Promise<string> {
  try {
    return await backend.signIn(provider);
  } catch (e) {
    if (!accountExists(e)) throw e;
    await backend.signIn(other(provider));
    return backend.link(provider, e);
  }
}

/**
 * Signs out: Pilot pipes stop sending the device frame, and the device id and key are forgotten, so the next sign-in
 * registers a new device. Saved pairings stay (the screens decide which account ones to drop: accountPcs()).
 */
export async function signOut(backend: AuthBackend): Promise<void> {
  setDeviceFrameSource(null);
  await backend.signOut();
  forgetDeviceId();
  forgetOwnJoins();
  await forgetDeviceKeys().catch(() => undefined);
}

/** The text the sign-in screen shows instead of the sign-in buttons, or null when accounts work here. */
export async function accountsNotice(): Promise<string | null> {
  return (await x25519Supported()) ? null : UPDATE_WEBVIEW;
}

function uidOf(result: { user: { uid: string } | null }): string {
  if (!result.user?.uid) throw new Error("not signed in");
  return result.user.uid;
}

/** The native plugin (Android). */
export function nativeBackend(): AuthBackend {
  return {
    async currentUid() {
      return (await FirebaseAuthentication.getCurrentUser()).user?.uid ?? null;
    },
    async currentName() {
      const { user } = await FirebaseAuthentication.getCurrentUser();
      return user?.displayName || user?.email || null;
    },
    async signIn(provider) {
      return uidOf(
        provider === "google"
          ? await FirebaseAuthentication.signInWithGoogle()
          : await FirebaseAuthentication.signInWithGithub(),
      );
    },
    async link(provider) {
      return uidOf(
        provider === "google"
          ? await FirebaseAuthentication.linkWithGoogle()
          : await FirebaseAuthentication.linkWithGithub(),
      );
    },
    async idToken(forceRefresh) {
      return (await FirebaseAuthentication.getIdToken({ forceRefresh })).token;
    },
    async signOut() {
      await FirebaseAuthentication.signOut();
    },
    async deleteUser() {
      await FirebaseAuthentication.deleteUser();
    },
  };
}

/** The web SDK's config: the API key and app id come from the build environment, never from this source. */
export interface WebConfig {
  apiKey: string;
  appId?: string;
}

/** The Firebase JS SDK in a plain browser, loaded only when used. */
export function webBackend(config: WebConfig): AuthBackend {
  const load = async () => {
    const app = await import("firebase/app");
    const auth = await import("firebase/auth");
    const instance = app.getApps()[0] ?? app.initializeApp({
      apiKey: config.apiKey,
      appId: config.appId,
      projectId: FIREBASE_PROJECT,
      authDomain: `${FIREBASE_PROJECT}.firebaseapp.com`,
    });
    return { sdk: auth, auth: auth.getAuth(instance) };
  };
  const providerClass = async (p: Provider) => {
    const { sdk } = await load();
    return p === "google" ? sdk.GoogleAuthProvider : sdk.GithubAuthProvider;
  };
  return {
    async currentUid() {
      const { auth } = await load();
      await auth.authStateReady();
      return auth.currentUser?.uid ?? null;
    },
    async currentName() {
      const { auth } = await load();
      return auth.currentUser?.displayName || auth.currentUser?.email || null;
    },
    async signIn(provider) {
      const { sdk, auth } = await load();
      const P = await providerClass(provider);
      return uidOf(await sdk.signInWithPopup(auth, new P()));
    },
    async link(provider, cause) {
      const { sdk, auth } = await load();
      const P = await providerClass(provider);
      // The collision's error carries the credential of the provider that failed: link that, no second prompt.
      const pending = P.credentialFromError(cause as Parameters<typeof P.credentialFromError>[0]);
      if (!pending || !auth.currentUser) throw cause;
      return uidOf(await sdk.linkWithCredential(auth.currentUser, pending));
    },
    async idToken(forceRefresh) {
      const { auth } = await load();
      if (!auth.currentUser) throw new Error("not signed in");
      return auth.currentUser.getIdToken(forceRefresh);
    },
    async signOut() {
      const { sdk, auth } = await load();
      await sdk.signOut(auth);
    },
    async deleteUser() {
      const { sdk, auth } = await load();
      if (auth.currentUser) await sdk.deleteUser(auth.currentUser);
    },
  };
}

/** The sign-in this build can do: native in the app, the web SDK in a browser built with a key, else none. */
export function authBackend(): AuthBackend | null {
  if (devAccounts) return devBackend(devAccounts);
  if (Capacitor.isNativePlatform()) return nativeBackend();
  const apiKey = import.meta.env.VITE_FIREBASE_API_KEY;
  if (!apiKey) return null;
  return webBackend({ apiKey, appId: import.meta.env.VITE_FIREBASE_APP_ID || undefined });
}
