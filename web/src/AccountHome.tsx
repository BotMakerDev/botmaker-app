import { useCallback, useEffect, useRef, useState } from "react";
import type { AuthBackend, Provider } from "./account";
import { ACCOUNT_PCS_KEY, accountPcs, type AccountSocket, type PcEntry } from "./accountSocket";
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
  const [error, report] = useState("");
  const active = useRef<AbortController>();
  const start = useRef<number>();
  const refresh = useCallback(async () => {
    active.current?.abort();
    if (document.hidden || !visible) return;
    const { signal } = active.current = new AbortController();
    try {
      const next = await socket.pcs();
      if (signal.aborted) return;
      list(next);
      report("");
      show({});
      for (const pc of next) {
        const ep = saved(pc);
        if (!ep || !pc.approved || !pc.online) continue;
        probe(ep, signal).catch(() => ["Status unavailable"]).then(lines => {
          if (!signal.aborted) show(old => ({ ...old, [pc.pcId]: lines }));
        });
      }
    } catch { if (!signal.aborted) report("Could not refresh PCs."); }
  }, [socket, probe, visible]);

  useEffect(() => {
    void refresh();
    const timer = window.setInterval(refresh, 30000);
    document.addEventListener("visibilitychange", refresh);
    const off = socket.on("pairing", ({ pcId }) => {
      mark(ids => ids.filter(id => id !== pcId));
      void refresh();
    });
    const retry = socket.on("rejoinNeeded", ({ pcId }) => mark(ids => [...ids, pcId]));
    return () => {
      off();
      retry();
      active.current?.abort();
      window.clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [refresh, socket]);

  function saved(pc: PcEntry) {
    return loadConnections().find(c => c.endpoint.relay?.pcId === pc.pcId)?.endpoint;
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
        </> : <button onClick={() => socket.join(pc.pcId).catch(() => report("Could not request access."))}>
          {retry ? "Join again" : "Ask to join"}</button>}
      </div>;
    })}
    <div className="row"><button onClick={refresh}>Refresh</button></div>
  </section>;
}
