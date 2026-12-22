import { useCallback, useEffect, useState } from "react";
import type { Endpoint } from "./types";
import { accountPcs, ACCOUNT_PCS_KEY } from "./accountSocket";
import { connectionLabel, initialEndpoint, loadConnections, upsertConnection } from "./config";
import { Home } from "./Home";
import { Pilot } from "./Pilot";
import { retryPushDebts } from "./push";
import { Tabs, type Tab } from "./Tabs";
import { UpdateLink } from "./UpdateLink";
import { useAccount } from "./useAccount";
import { useAppUpdate } from "./useAppUpdate";
import { useBack } from "./useBack";

/**
 * The app: four tabs over one connection. The PC picked stays connected whatever tab is shown, so coming back to the
 * Pilot finds the run where it was left; its picture alone stops meanwhile.
 */
export function App() {
  const [endpoint, setEndpoint] = useState<Endpoint | null>(initialEndpoint);
  const [tab, setTab] = useState<Tab>(endpoint ? "pilot" : "pcs");
  const [full, setFull] = useState(false);
  const [waits, setWaits] = useState(false);
  const [updateDismissed, setUpdateDismissed] = useState(false);
  const { available: updateAvailable, latest } = useAppUpdate();
  const account = useAccount();

  // Once a launch: PCs forgotten earlier whose push unregistration could not be done then (push.ts).
  useEffect(() => {
    const saved = loadConnections().flatMap((c) => (c.endpoint.relay ? [c.endpoint.relay.pcId] : []));
    void retryPushDebts(saved);
  }, []);

  const connect = useCallback((ep: Endpoint, scanned = false) => {
    if (scanned && ep.relay) {
      localStorage.setItem(ACCOUNT_PCS_KEY, JSON.stringify(accountPcs().filter((id) => id !== ep.relay!.pcId)));
    }
    upsertConnection(ep);
    // The PC already open is only shown again: a new object would drop its connection and start it over.
    setEndpoint((held) => (JSON.stringify(held) === JSON.stringify(ep) ? held : ep));
    setTab("pilot");
  }, []);
  // Non-destructive: drop the live socket but keep the endpoint in history so it stays in "Recent".
  const disconnect = useCallback(() => {
    setEndpoint(null);
    setFull(false);
    setTab("pcs");
  }, []);

  // Back goes to where the app starts, and from there leaves it.
  const start: Tab = endpoint ? "pilot" : "pcs";
  useBack(tab !== start, () => setTab(start));

  const pcName = endpoint
    && (account.pcs.find((pc) => pc.pcId === endpoint.relay?.pcId)?.name
      ?? (endpoint.relay ? "My PC" : connectionLabel(endpoint)));
  const live = tab === "pilot" && endpoint !== null;

  return (
    <div className={`app${live ? " live" : ""}${live && full ? " full" : ""}`}>
      {updateAvailable && !updateDismissed && (
        <div className="update-banner">
          <span>Update available{latest ? ` (${latest})` : ""}</span>
          <UpdateLink tag={latest} className="update-get">
            Get it
          </UpdateLink>
          <button className="update-x" onClick={() => setUpdateDismissed(true)} aria-label="Dismiss">
            ✕
          </button>
        </div>
      )}
      <Pilot
        endpoint={endpoint}
        pcName={pcName ?? ""}
        visible={tab === "pilot"}
        full={full}
        onFull={setFull}
        onWaits={setWaits}
        onPcs={() => setTab("pcs")}
        onDisconnect={disconnect}
      />
      <Home account={account} tab={tab} onTab={setTab} onConnect={connect} />
      <Tabs tab={tab} account={account.supported} waits={waits} onTab={setTab} />
    </div>
  );
}
