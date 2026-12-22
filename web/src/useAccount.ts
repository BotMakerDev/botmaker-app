import { useEffect, useRef, useState } from "react";
import { accountsNotice, authBackend, signIn, signOut, type Provider } from "./account";
import { connectAccount, type AccountSocket, type PcEntry } from "./accountSocket";
import { clearAccountPairings, requestDeletion } from "./AccountHome";

const auth = authBackend();
const SESSION = "botpilot.accountSession";
interface Session { uid: string; provider: Provider }

function stored(): Session | null {
  try {
    const s = JSON.parse(localStorage.getItem(SESSION) ?? "null");
    return s?.uid && ["google", "github"].includes(s.provider) ? s : null;
  } catch { return null; }
}

/** The BotMaker account as every tab sees it. */
export interface Account {
  /** False where this build has no sign-in at all: a browser page without Firebase's config. */
  supported: boolean;
  /** Why this phone cannot use an account, in place of the sign-in buttons. */
  notice: string | null;
  session: Session | null;
  /** What Firebase calls the signed-in user, once asked. */
  name: string | null;
  /** Null until the relay knows this phone, and while the connection is down. */
  socket: AccountSocket | null;
  /** The account's PCs, from the relay's last answer. */
  pcs: PcEntry[];
  /** Counts what may have changed this phone's saved pairings, for a page that lists them. */
  pairings: number;
  message: string;
  busy: boolean;
  login(provider: Provider): Promise<void>;
  /** Signs out, or deletes the account when `remove`. */
  leave(remove: boolean): Promise<void>;
}

export function useAccount(): Account {
  const [session, setSession] = useState<Session | null>(null);
  const [name, setName] = useState<string | null>(null);
  const [socket, setSocket] = useState<AccountSocket | null>(null);
  const [pcs, setPcs] = useState<PcEntry[]>([]);
  const [pairings, changed] = useState(0);
  const [notice, setNotice] = useState<string | null>(null);
  const [message, report] = useState("");
  const [busy, wait] = useState(true);
  const [attempt, retry] = useState(0);
  const deleting = useRef(false);
  const pending = useRef(false);

  async function cleanup(message: string) {
    pending.current = deleting.current = false;
    wait(true);
    localStorage.removeItem(SESSION);
    clearAccountPairings();
    setSession(null);
    setSocket(null);
    setPcs([]);
    changed(n => n + 1);
    try { await signOut(auth!); }
    catch { message += " Could not finish Firebase sign-out."; }
    report(message);
    wait(false);
  }

  useEffect(() => {
    if (!auth) return;
    let live = true;
    const saved = stored();
    void accountsNotice().then(async warning => {
      if (!live) return;
      setNotice(warning);
      if (!saved || warning) return;
      const uid = await auth.currentUid!();
      if (!live) return;
      if (uid === saved.uid) setSession(saved);
      else await cleanup("Sign in again to reconnect.");
    }).catch(() => report("Could not restore sign-in.")).finally(() => { if (live) wait(false); });
    return () => { live = false; };
  }, []);

  useEffect(() => {
    setName(null);
    if (!session) return;
    let live = true;
    auth?.currentName?.().then(said => { if (live) setName(said); }, () => undefined);
    return () => { live = false; };
  }, [session]);

  useEffect(() => {
    if (!session || !auth) return;
    const client = connectAccount(force => auth.idToken(force));
    let live = true;
    let timer: number | undefined;
    client.on("device", () => { setSocket(client); report(""); });
    client.on("pairing", () => changed(n => n + 1));
    client.on("pcs", list => { setPcs(list); changed(n => n + 1); });
    client.on("error", e => {
      if (e.of === "delete-account" || e.of === "remove-device") {
        pending.current = deleting.current = false;
        wait(false);
      }
      report(`Account request failed (${e.reason}). Try again.`);
    });
    client.on("deviceRemoved", () => {
      if (!live) return;
      live = false;
      client.close();
      void cleanup("This phone was removed. Sign in to register again.");
    });
    client.on("close", async ({ reason }) => {
      if (!live) return;
      setSocket(null);
      if (reason === "Device removed") return;
      if (reason === "Account deleted") {
        let message = "Account deleted.";
        if (deleting.current) {
          try { await auth.deleteUser(); }
          catch { message = "Relay data removed. Firebase deletion failed. Sign in again to retry deletion."; }
        }
        await cleanup(message);
        return;
      }
      if (reason === "Not signed in") {
        await cleanup("Sign in again to reconnect.");
        return;
      }
      pending.current = deleting.current = false;
      wait(false);
      report("Connection lost. Reconnecting…");
      timer = window.setTimeout(() => retry(n => n + 1), 5000);
    });
    return () => { live = false; window.clearTimeout(timer); client.close(); };
  }, [session, attempt]);

  async function login(provider: Provider) {
    wait(true);
    report("");
    try {
      const uid = await signIn(provider, auth!);
      localStorage.setItem(SESSION, JSON.stringify({ uid, provider }));
      setSession({ uid, provider });
    } catch { report("Sign-in did not finish. Try again or scan a QR code."); }
    finally { wait(false); }
  }

  async function leave(remove: boolean) {
    if (!session || !socket?.deviceId || pending.current) return;
    wait(true);
    pending.current = true;
    deleting.current = remove;
    try {
      if (remove) await requestDeletion(auth!, session.provider, session.uid, socket);
      else socket.removeDevice(socket.deviceId);
    } catch {
      pending.current = deleting.current = false;
      if (await auth!.currentUid!().catch(() => null) !== session.uid) {
        socket.close();
        await cleanup("Different account selected. Nothing was deleted.");
      } else {
        report("Could not confirm your account. Try again.");
        wait(false);
      }
    }
  }

  return { supported: auth !== null, notice, session, name, socket, pcs, pairings, message, busy, login, leave };
}
