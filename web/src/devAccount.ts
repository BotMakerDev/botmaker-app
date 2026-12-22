import type { AuthBackend, Provider } from "./account";

/**
 * Test users in place of Google and GitHub, for the page `tools/phone.mjs` of the umbrella serves: one tap, no password,
 * and a relay on the developer's PC that alone trusts them. A build has none of it: `import.meta.env.DEV` is false there.
 */
export interface DevAccounts {
  /** The test relay's account socket. */
  url: string;
  /** Where that relay signs a test user in. */
  tokens: string;
}

export const devAccounts: DevAccounts | null =
  import.meta.env.DEV && import.meta.env.VITE_DEV_RELAY && import.meta.env.VITE_DEV_TOKENS
    ? { url: import.meta.env.VITE_DEV_RELAY, tokens: import.meta.env.VITE_DEV_TOKENS }
    : null;

const USER = "botmaker.testUser";
const USERS: Record<Provider, { uid: string; name: string }> = {
  google: { uid: "test-user-1", name: "Test user 1" },
  github: { uid: "test-user-2", name: "Test user 2" },
};

/** What a sign-in button says. */
export function signInLabel(provider: Provider): string {
  if (devAccounts) return `Sign in as ${USERS[provider].name.toLowerCase()}`;
  return provider === "google" ? "Sign in with Google" : "Sign in with GitHub";
}

/** Each provider signs a test user of its own in, so two accounts can be tried. */
export function devBackend({ tokens }: DevAccounts): AuthBackend {
  const current = () => localStorage.getItem(USER);
  const signIn = async (provider: Provider) => {
    localStorage.setItem(USER, USERS[provider].uid);
    return USERS[provider].uid;
  };
  const signOut = async () => localStorage.removeItem(USER);
  return {
    currentUid: async () => current(),
    currentName: async () => Object.values(USERS).find((user) => user.uid === current())?.name ?? null,
    signIn,
    link: signIn,
    async idToken() {
      const uid = current();
      if (!uid) throw new Error("not signed in");
      const answer = await fetch(`${tokens}/token/${uid}`);
      if (!answer.ok) throw new Error(`the test relay signed nobody in (${answer.status})`);
      return answer.text();
    },
    signOut,
    deleteUser: signOut,
  };
}
