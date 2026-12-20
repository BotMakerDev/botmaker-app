import { useEffect, useState } from "react";
import type { AccountSocket, DeviceEntry } from "./accountSocket";
import { useBack } from "./useBack";

interface Props {
  socket: AccountSocket;
  back: () => void;
  leave: (deleting: boolean) => void;
  busy: boolean;
}

export function DevicesScreen({ socket, back, leave, busy }: Props) {
  const [devices, set] = useState<DeviceEntry[]>([]);
  const [error, report] = useState("");
  useBack(!busy, back);
  useEffect(() => {
    const off = socket.on("devices", set);
    void socket.devices().catch(() => report("Could not load devices."));
    return off;
  }, [socket]);
  return <section className="account">
    <div className="row"><h2>Devices</h2><button disabled={busy} onClick={back}>Back to PCs</button></div>
    {error && <p role="alert">{error}</p>}
    {devices.map(d => <div key={d.deviceId} className="pc-row">
      <strong>{d.name}</strong>
      {d.deviceId === socket.deviceId ? " · This phone" :
        <button disabled={busy} onClick={() => {
          if (confirm(`Remove ${d.name} from this account?`)) socket.removeDevice(d.deviceId);
        }}>Remove</button>}
      <div className="muted">Last seen {d.lastSeen}</div>
    </div>)}
    <p>Signing out removes this phone. QR pairings stay on it.</p>
    <div className="row">
      <button disabled={busy} onClick={() => leave(false)}>Sign out</button>
      <button className="danger" disabled={busy} onClick={() => {
        if (confirm("Delete your account, release every PC and remove all devices? Sign in again to confirm.")) leave(true);
      }}>Delete account</button>
    </div>
  </section>;
}
