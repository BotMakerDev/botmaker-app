import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

const RELAY = "ws://127.0.0.1:5198/relay/account";
const TOKENS = "http://127.0.0.1:5197";

beforeEach(() => {
  localStorage.clear();
  vi.resetModules();
  vi.stubEnv("VITE_DEV_RELAY", RELAY);
  vi.stubEnv("VITE_DEV_TOKENS", TOKENS);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("the test users", () => {
  test("are not in a build, whatever its environment names", async () => {
    vi.stubEnv("DEV", false);
    const { devAccounts, signInLabel } = await import("./devAccount");
    expect(devAccounts).toBeNull();
    expect(signInLabel("google")).toBe("Sign in with Google");
  });

  test("are not in a page served without a test relay", async () => {
    vi.stubEnv("VITE_DEV_RELAY", "");
    expect((await import("./devAccount")).devAccounts).toBeNull();
  });

  test("take the place of Google and GitHub, one account each", async () => {
    const { signInLabel } = await import("./devAccount");
    expect(signInLabel("google")).toBe("Sign in as test user 1");
    expect(signInLabel("github")).toBe("Sign in as test user 2");
    const { authBackend } = await import("./account");
    const auth = authBackend()!;
    expect(await auth.signIn("google")).toBe("test-user-1");
    expect(await auth.currentName!()).toBe("Test user 1");
    expect(await auth.signIn("github")).toBe("test-user-2");
    expect(await auth.currentUid!()).toBe("test-user-2");
    await auth.signOut();
    expect(await auth.currentUid!()).toBeNull();
    await expect(auth.idToken(false)).rejects.toThrow("not signed in");
  });

  test("get their ID token from the test relay", async () => {
    const asked = vi.fn(async () => new Response("token of one"));
    vi.stubGlobal("fetch", asked);
    const { devAccounts, devBackend } = await import("./devAccount");
    const auth = devBackend(devAccounts!);
    await auth.signIn("google");
    expect(await auth.idToken(true)).toBe("token of one");
    expect(asked).toHaveBeenCalledWith(`${TOKENS}/token/test-user-1`);
  });
});
