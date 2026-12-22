import { useCallback, useEffect, useRef, useState } from "react";
import type { AuthBackend, Provider } from "./account";
import { ACCOUNT_PCS_KEY, JOIN_TTL_MS, accountPcs, type AccountSocket, type PcEntry } from "./accountSocket";
import { loadConnections, removeConnection } from "./config";
import { forgetRelayPush } from "./push";
import { RelaySocket } from "./relaySocket";
import type { Endpoint, RunEntry } from "./types";

export function clearAccountPairings() {
  const ids = accountPcs();
  for (const { endpoint } of loadConnections()) {
    if (endpoint.relay && ids.includes(endpoint.relay.pcId)) {
      removeConnection(endpoint);
      void forgetRelayPush(endpoint).catch(() => undefined);
    }
  }
  localStorage.removeItem(ACCOUNT_PCS_KEY);
}

export async function requestDeletion(auth: AuthBackend, provider: Provider, uid: string, socket: AccountSocket) {
  if (await auth.signIn(provider) !== uid) throw new Error("Different account selected");
  socket.deleteAccount(await auth.idToken(true));
}

function runs(endpoint: Endpoint, signal: AbortSignal): Promise<string[]> {
  return new Promise((resolve, reject) => {
    const pipe = new RelaySocket(endpoint, true);
    const stop = (lines?: string[]) => {
      clearTimeout(timer);
      signal.removeEventListener("abort", cancel);
      pipe.onclose = null;
      pipe.close();
      if (lines) resolve(lines);
      else reject(new Error("No run status"));
    };
    const cancel = () => stop();
    const timer = setTimeout(cancel, 6000);
    signal.addEventListener("abort", cancel);
    pipe.onclose = cancel;
    pipe.onmessage = ({ data }) => {
      if (typeof data !== "string") return;
      try {
        const msg = JSON.parse(data);
        if (msg.type !== "runs" || !Array.isArray(msg.runs)) return;
        stop(msg.runs.map((r: RunEntry) => [r.bot, r.instance, r.state].filter(Boolean).join(" · ")));
      } catch { stop(); }
    };
  });
}

function saved(pc: PcEntry) {
  return loadConnections().find(c => c.endpoint.relay?.pcId === pc.pcId)?.endpoint;
}

/** Whether a join asked at `at` may still be answered. */
function waiting(at: number | undefined) {
  return at !== undefined && Date.now() - at < JOIN_TTL_MS;
}

interface Props {
  socket: AccountSocket;
  onConnect: (endpoint: Endpoint) => void;
  probe?: typeof runs;
  /** Whether its tab is open: another tab's PCs are not asked for. */
  visible?: boolean;
}

/** The account's PCs, each with its runs and the way in. */
export function AccountHome({ socket, onConnect, probe = runs, visible = true }: Props) {
  const [pcs, list] = useState<PcEntry[]>([]);
  const [status, show] = useState<Record<string, string[]>>({});
  const [rejoin, mark] = useState<string[]>([]);
  /** When this phone asked to join each PC; the PC opens by itself once it lets the phone in. */
  const [asked, ask] = useState<Record<string, number>>({});
  const [error, report] = useState("");
  const active = useRef<AbortController>();
  const start = useRef<number>();
  const now = useRef({ asked, onConnect });
  now.current = { asked, onConnect };

  const refresh = useCallback(async () => {
    active.current?.abort();
    if (document.hidden || !visible) return;
    const { signal } = active.current = new AbortController();
    // The list itself comes by the "pcs" event, which the relay also sends unasked when a PC joins or leaves.
    try { await socket.pcs(); }
    catch { if (!signal.aborted) report("Could not refresh PCs."); }
  }, [socket, visible]);

  useEffect(() => {
    const forget = (pcId: string) => ask(({ [pcId]: _, ...rest }) => rest);
    const off = [
      socket.on("pcs", next => {
        active.current?.abort();
        const { signal } = active.current = new AbortController();
        list(next);
        report("");
        show({});
        if (document.hidden || !visible) return;
        for (const pc of next) {
          const ep = saved(pc);
          if (!ep || !pc.approved || !pc.online) continue;
          probe(ep, signal).catch(() => ["Status unavailable"]).then(lines => {
            if (!signal.aborted) show(old => ({ ...old, [pc.pcId]: lines }));
          });
        }
      }),
      socket.on("pairing", ({ pcId, endpoint }) => {
        mark(ids => ids.filter(id => id !== pcId));
        const open = visible && waiting(now.current.asked[pcId]);
        forget(pcId);
        if (open) now.current.onConnect(endpoint);
        else void refresh();
      }),
      socket.on("joinRefused", ({ pcId }) => forget(pcId)),
      // The relay lost the join half way: no answer will come, so it may be asked again.
      socket.on("error", ({ of }) => { if (of === "join-reveal") ask({}); }),
      socket.on("rejoinNeeded", ({ pcId }) => mark(ids => [...ids, pcId])),
    ];
    void refresh();
    const timer = window.setInterval(refresh, 30000);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      off.forEach(f => f());
      active.current?.abort();
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [refresh, socket, probe, visible]);

  async function join(pcId: string) {
    ask(all => ({ ...all, [pcId]: Date.now() }));
    report("");
    window.scrollTo(0, 0); // the code to compare shows above the PCs
    try { await socket.join(pcId); }
    catch {
      ask(({ [pcId]: _, ...rest }) => rest);
      report("Could not ask this PC. Try again in a moment.");
    }
  }
  return <section
    onTouchStart={e => { start.current = window.scrollY <= 0 ? e.touches[0].clientY : undefined; }}
    onTouchEnd={e => { if (start.current !== undefined && e.changedTouches[0].clientY - start.current > 75) void refresh(); }}>
    {error && <p role="alert">{error}</p>}
    {!pcs.length && <p className="muted">No PC yet. In Studio on your PC, sign in to the same account.</p>}
    {pcs.map(pc => {
      const ep = saved(pc);
      const lines = status[pc.pcId];
      const retry = rejoin.includes(pc.pcId);
      return <div key={pc.pcId} className="box">
        <div className="head"><strong>{pc.name || "Unnamed PC"}</strong>
          {" "}<span className={pc.online ? "online" : ""}>{pc.online ? "● Online" : "Offline"}</span></div>
        {retry && <p>Pairing changed. Join again to reconnect.</p>}
        {pc.approved && ep && !retry ? <>
          {lines && (lines.length ? lines.map((line, i) => <div key={i}>{line}</div>) : <div className="muted">No active runs</div>)}
          <button className="primary" disabled={!pc.online} onClick={() => onConnect(ep)}>Open pilot</button>
        </> : <>
          {!pc.online ? <p className="muted small">Open Studio on this PC to join it from this phone.</p>
            : !retry && <p className="muted small">New on this phone: you compare a code with the PC once.</p>}
          {/* The relay passes a request on only as it is made: an offline PC would never hear it. */}
          <button className="primary" disabled={!pc.online || waiting(asked[pc.pcId])}onClick={() => join(pc.pcId)}>
            {waiting(asked[pc.pcId]) ? "Waiting for the PC…" : retry ? "Join again" : "Open pilot"}</button>
        </>}
      </div>;
    })}
    <div className="row"><button onClick={refresh}>Refresh</button></div>
  </section>;
}
