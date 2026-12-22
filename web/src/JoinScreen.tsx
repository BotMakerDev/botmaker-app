import { useEffect, useState } from "react";
import type { AccountSocket, PcEntry } from "./accountSocket";

interface Prompt {
  requestId: string;
  pcId: string;
  deviceName?: string;
  code?: string;
  answered?: boolean;
}

export function JoinScreen({ socket, pcs }: { socket: AccountSocket; pcs: PcEntry[] }) {
  const [prompts, set] = useState<Prompt[]>([]);
  const [message, report] = useState("");
  useEffect(() => {
    const drop = ({ requestId }: { requestId: string }) =>
      set(all => all.filter(p => p.requestId !== requestId));
    const done = ({ pcId }: { pcId: string }) => set(all => all.filter(p => p.deviceName || p.pcId !== pcId));
    const timers = new Map<string, number>();
    function add(p: Prompt) {
      set(all => [...all.filter(x => x.requestId !== p.requestId), p]);
      window.clearTimeout(timers.get(p.requestId));
      timers.set(p.requestId, window.setTimeout(() => {
        drop(p);
        timers.delete(p.requestId);
      }, 600000));
    }
    const off = [
      socket.on("joinPending", add), socket.on("joinRequest", add),
      socket.on("checkCode", e => set(all => all.map(p => p.requestId === e.requestId ? { ...p, code: e.code } : p))),
      socket.on("pairing", done), socket.on("joinTaken", drop),
      socket.on("joinRefused", e => { done(e); report("Join declined. You can ask again."); }),
      socket.on("revealMismatch", e => { drop(e); report("The code could not be verified. Request refused."); }),
      socket.on("error", e => {
        if (e.of === "join-reveal" && e.requestId) drop({ requestId: e.requestId });
        if (["approve", "refuse", "join-open"].includes(e.of)) {
          set(all => all.map(p => !e.requestId || e.requestId === p.requestId ? { ...p, answered: false } : p));
        }
      }),
    ];
    return () => { off.forEach(f => f()); timers.forEach(t => window.clearTimeout(t)); };
  }, [socket]);

  async function answer(p: Prompt, approve: boolean) {
    set(all => all.map(x => x === p ? { ...x, answered: true } : x));
    try {
      if (approve) await socket.approve(p.requestId);
      else await socket.refuse(p.requestId);
    } catch {
      set(all => all.map(x => x.requestId === p.requestId ? { ...x, answered: false } : x));
      report("Could not answer. Check your connection and try again.");
    }
  }

  return <>
    {message && <p role="status">{message}</p>}
    {prompts.filter(p => !p.answered).map(p => (
      <section className="box join" key={p.requestId}>
        <strong>{p.deviceName ? p.deviceName + " wants to join " : "Joining "}
          {pcs.find(pc => pc.pcId === p.pcId)?.name ?? p.pcId}</strong>
        {p.code ? <>
          <output>{p.code}</output>
          <p>Continue only if both screens show this code.</p>
        </> : !p.deviceName && <p>Studio on that PC is asking about this phone. The code to compare comes here.</p>}
        {p.deviceName && <div className="row">
          {p.code ? <button onClick={() => answer(p, true)}>Approve</button> :
            <button onClick={() => socket.open(p.requestId).catch(() => report("Could not open request."))}>Compare codes</button>}
          <button onClick={() => answer(p, false)}>Refuse</button>
        </div>}
      </section>
    ))}
  </>;
}
