import { useEffect, useState } from "react";
import type { AccountSocket, DeviceEntry } from "./accountSocket";
import { ago } from "./ago";
import { SignIn } from "./SignIn";
import type { Account } from "./useAccount";

/** The Account tab: who is signed in, the account's phones, and the ways out of it. */
export function AccountPage({ account }: { account: Account }) {
  const { session, socket, name, busy } = account;
  return (
    <>
      <p className="eyebrow">Account</p>
      <h1>One account, <i>every PC.</i></h1>
      {!session && (
        <>
          <p>Sign in as you do in Studio, and the PCs signed in there show under My PCs.</p>
          <SignIn account={account} />
        </>
      )}
      {session && (
        <p>
          Signed in{name && <> as <strong>{name}</strong></>} with {session.provider === "google" ? "Google" : "GitHub"}.
        </p>
      )}
      {session && !socket && <p className="muted">Connecting to your account…</p>}
      {session && socket && (
        <>
          <Phones socket={socket} busy={busy} />
          <h2>Leave</h2>
          <p className="muted small">Signing out removes this phone from the account. PCs added by QR code stay on it.</p>
          <div className="row">
            <button disabled={busy} onClick={() => void account.leave(false)}>Sign out</button>
            <button className="danger" disabled={busy} onClick={() => {
              if (confirm("Delete your account, release every PC and remove all devices? Sign in again to confirm.")) {
                void account.leave(true);
              }
            }}>Delete account</button>
          </div>
        </>
      )}
    </>
  );
}

function Phones({ socket, busy }: { socket: AccountSocket; busy: boolean }) {
  const [devices, setDevices] = useState<DeviceEntry[]>([]);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const off = socket.on("devices", (list) => {
      setDevices(list);
      setFailed(false);
    });
    void socket.devices().catch(() => setFailed(true));
    return off;
  }, [socket]);

  return (
    <>
      <h2>Phones</h2>
      {failed && <p role="alert">Could not load your phones.</p>}
      {devices.map((d) => {
        const here = d.deviceId === socket.deviceId;
        const seen = Date.parse(d.lastSeen);
        return (
          <div key={d.deviceId} className="box">
            <div className="head">
              <strong>{d.name}</strong>
              <span>{here ? "This phone" : Number.isNaN(seen) ? "" : `Seen ${ago(seen)}`}</span>
            </div>
            {!here && (
              <button disabled={busy} onClick={() => {
                if (confirm(`Remove ${d.name} from this account?`)) socket.removeDevice(d.deviceId);
              }}>Remove</button>
            )}
          </div>
        );
      })}
    </>
  );
}
