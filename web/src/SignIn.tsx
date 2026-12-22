import type { Account } from "./useAccount";

/** The two ways into the account, or why this phone has none. */
export function SignIn({ account }: { account: Account }) {
  if (account.notice) return <p>{account.notice}</p>;
  return (
    <div className="row">
      <button className="primary" disabled={account.busy} onClick={() => void account.login("google")}>
        Sign in with Google
      </button>
      <button disabled={account.busy} onClick={() => void account.login("github")}>Sign in with GitHub</button>
    </div>
  );
}
