import { useEffect, useRef, useState } from "react";
import { accountsNotice, authBackend, signIn, signOut, type Provider } from "./account";
import { connectAccount, type AccountSocket } from "./accountSocket";
import { AccountHome, clearAccountPairings, requestDeletion } from "./AccountHome";
import { DevicesScreen } from "./DevicesScreen";
import type { Endpoint } from "./types";

const auth = authBackend();
const SESSION = "botpilot.accountSession";
interface Session { uid: string; provider: Provider }

function stored(): Session | null {
  try {
    const s = JSON.parse(localStorage.getItem(SESSION) ?? "null");
    return s?.uid && ["google", "github"].includes(s.provider) ? s : null;
  } catch { return null; }
}

export function AccountPanel({ onConnect, changed }: { onConnect: (ep: Endpoint) => void; changed: () => void }) {
  const [session, setSession] = useState<Session | null>(null);
  const [socket, setSocket] = useState<AccountSocket | null>(null);
  const [devices, showDevices] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [message, report] = useState("");
  const [busy, wait] = useState(true);
  const [attempt, retry] = useState(0);
  const deleting = useRef(false);
  const pending = useRef(false);
  const onChange = useRef(changed);
  onChange.current = changed;

  async function cleanup(message: string) {
    pending.current = deleting.current = false;
    wait(true);
    localStorage.removeItem(SESSION);
    clearAccountPairings();
    setSession(null);
    setSocket(null);
    showDevices(false);
    onChange.current();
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
    if (!session || !auth) return;
    const client = connectAccount(force => auth.idToken(force));
    let live = true;
    let timer: number | undefined;
    client.on("device", () => { setSocket(client); report(""); });
    client.on("pairing", () => onChange.current());
    client.on("pcs", () => onChange.current());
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

  return <>
    {message && <p role="status">{message}</p>}
    {auth && (notice ? <p>{notice}</p> : session ? socket ? <>
      <AccountHome socket={socket} visible={!devices} onConnect={onConnect} onDevices={() => showDevices(true)} />
      {devices && <DevicesScreen socket={socket} busy={busy} back={() => showDevices(false)} leave={leave} />}
    </> : <p>Connecting to your account…</p> : <section className="account">
      <h2>Sign in</h2>
      <div className="row"><button disabled={busy} onClick={() => login("google")}>Google</button>
        <button disabled={busy} onClick={() => login("github")}>GitHub</button></div>
    </section>)}
    <a className="privacy" href="https://botmakerhub.com/privacy/" target="_blank" rel="noreferrer">Privacy policy</a>
  </>;
}
