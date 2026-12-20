import { afterEach, describe, expect, test, vi } from "vitest";

/**
 * Sign-in: one Firebase uid per person, whichever provider they use, through the link flow; and what the sign-in
 * screen says when this WebView cannot do accounts. Firebase and the native plugin are mocked: no network.
 */

const plugin = vi.hoisted(() => ({
  signInWithGoogle: vi.fn(),
  signInWithGithub: vi.fn(),
  linkWithGoogle: vi.fn(),
  linkWithGithub: vi.fn(),
  getIdToken: vi.fn(),
  signOut: vi.fn(),
  deleteUser: vi.fn(),
}));
vi.mock("@capacitor-firebase/authentication", () => ({ FirebaseAuthentication: plugin }));

const web = vi.hoisted(() => {
  const user = { uid: "", getIdToken: vi.fn() };
  return {
    user,
    auth: { currentUser: null as null | typeof user },
    getAuth: vi.fn(),
    signInWithPopup: vi.fn(),
    linkWithCredential: vi.fn(),
    signOut: vi.fn(),
    deleteUser: vi.fn(),
    credentialFromError: vi.fn(),
  };
});
vi.mock("firebase/app", () => ({ initializeApp: vi.fn(() => ({})), getApps: () => [] }));
vi.mock("firebase/auth", () => {
  class GoogleAuthProvider {
    static credentialFromError = web.credentialFromError;
    readonly providerId = "google.com";
  }
  class GithubAuthProvider {
    static credentialFromError = web.credentialFromError;
    readonly providerId = "github.com";
  }
  return {
    getAuth: () => web.auth,
    GoogleAuthProvider,
    GithubAuthProvider,
    signInWithPopup: web.signInWithPopup,
    linkWithCredential: web.linkWithCredential,
    signOut: web.signOut,
    deleteUser: web.deleteUser,
  };
});

import {
  UPDATE_WEBVIEW, accountsNotice, nativeBackend, signIn, signOut, webBackend, type AuthBackend,
} from "./account";
import { DEVICE_ID_KEY, OWN_JOINS_KEY } from "./accountSocket";

afterEach(() => {
  vi.clearAllMocks();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const EXISTS_NATIVE = Object.assign(new Error("An account already exists"), {
  code: "account-exists-with-different-credential",
});
const EXISTS_WEB = Object.assign(new Error("Firebase: Error (auth/account-exists-with-different-credential)."), {
  code: "auth/account-exists-with-different-credential",
});

describe("linkFlowOnAccountExistsWithDifferentCredential", () => {
  test("with any backend: sign in with the other provider, then link the first: one uid", async () => {
    const calls: string[] = [];
    const backend: AuthBackend = {
      signIn: vi.fn(async (p) => {
        calls.push(`signIn:${p}`);
        if (p === "github") throw EXISTS_NATIVE;
        return "uid-1";
      }),
      link: vi.fn(async (p) => {
        calls.push(`link:${p}`);
        return "uid-1";
      }),
      idToken: vi.fn(),
      signOut: vi.fn(),
      deleteUser: vi.fn(),
    };
    expect(await signIn("github", backend)).toBe("uid-1");
    expect(calls).toEqual(["signIn:github", "signIn:google", "link:github"]);
    expect(backend.link).toHaveBeenCalledWith("github", EXISTS_NATIVE);
  });

  test("the native plugin: GitHub collides, Google signs in, GitHub is linked to the same uid", async () => {
    plugin.signInWithGithub.mockRejectedValueOnce(EXISTS_NATIVE);
    plugin.signInWithGoogle.mockResolvedValueOnce({ user: { uid: "uid-7" } });
    plugin.linkWithGithub.mockResolvedValueOnce({ user: { uid: "uid-7" } });
    expect(await signIn("github", nativeBackend())).toBe("uid-7");
    expect(plugin.linkWithGithub).toHaveBeenCalledTimes(1);
  });

  test("the web SDK: the pending GitHub credential from the error is linked after the Google sign-in", async () => {
    const pending = { providerId: "github.com" };
    web.credentialFromError.mockReturnValue(pending);
    web.signInWithPopup.mockImplementation(async (_auth, provider: { providerId: string }) => {
      if (provider.providerId === "github.com") throw EXISTS_WEB;
      web.user.uid = "uid-9";
      web.auth.currentUser = web.user;
      return { user: web.user };
    });
    web.linkWithCredential.mockImplementation(async (user: { uid: string }, cred: unknown) => {
      expect(cred).toBe(pending);
      return { user };
    });
    expect(await signIn("github", webBackend({ apiKey: "test-only", appId: "test-only" }))).toBe("uid-9");
    expect(web.linkWithCredential).toHaveBeenCalledWith(web.user, pending);
  });

  test("any other error is the sign-in's failure; nothing is linked", async () => {
    const backend: AuthBackend = {
      signIn: vi.fn(async () => {
        throw Object.assign(new Error("cancelled"), { code: "popup-closed-by-user" });
      }),
      link: vi.fn(),
      idToken: vi.fn(),
      signOut: vi.fn(),
      deleteUser: vi.fn(),
    };
    await expect(signIn("google", backend)).rejects.toThrow("cancelled");
    expect(backend.link).not.toHaveBeenCalled();
    expect(backend.signIn).toHaveBeenCalledTimes(1);
  });
});

describe("signOut", () => {
  test("forgets this phone's outstanding joins", async () => {
    localStorage.setItem(OWN_JOINS_KEY, JSON.stringify([{ pcId: "x", requestId: "y", codeShown: true, createdAt: 1 }]));
    localStorage.setItem(DEVICE_ID_KEY, "abcdefghijklmnopqrstuvwxyz");
    const backend: AuthBackend = {
      signIn: vi.fn(), link: vi.fn(), idToken: vi.fn(), signOut: vi.fn(async () => undefined), deleteUser: vi.fn(),
    };
    await signOut(backend);
    expect(backend.signOut).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem(OWN_JOINS_KEY)).toBeNull();
    expect(localStorage.getItem(DEVICE_ID_KEY)).toBeNull();
  });
});

describe("tokens", () => {
  test("the native backend asks the plugin for a forced refresh when told to", async () => {
    plugin.getIdToken.mockResolvedValue({ token: "fresh" });
    expect(await nativeBackend().idToken(true)).toBe("fresh");
    expect(plugin.getIdToken).toHaveBeenCalledWith({ forceRefresh: true });
  });
});

describe("accountsNotice", () => {
  test("none when Web Crypto has X25519", async () => {
    expect(await accountsNotice()).toBeNull();
  });

  test("the WebView text when it lacks X25519", async () => {
    vi.spyOn(crypto.subtle, "generateKey").mockRejectedValue(new DOMException("nope", "NotSupportedError"));
    expect(await accountsNotice()).toBe("Update Android System WebView to use accounts");
    expect(UPDATE_WEBVIEW).toBe("Update Android System WebView to use accounts");
  });
});
