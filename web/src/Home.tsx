import { useEffect, useRef } from "react";
import type { Endpoint } from "./types";
import { About } from "./About";
import { AccountPage } from "./AccountPage";
import { Gallery } from "./Gallery";
import { JoinScreen } from "./JoinScreen";
import { PcsPage } from "./PcsPage";
import type { Tab } from "./Tabs";
import type { Account } from "./useAccount";

interface Props {
  account: Account;
  tab: Tab;
  onTab: (tab: Tab) => void;
  onConnect: (ep: Endpoint, scanned?: boolean) => void;
}

/** The pages beside the Pilot: My PCs, Gallery, Account. Hidden, not gone, while the Pilot is shown. */
export function Home({ account, tab, onTab, onConnect }: Props) {
  const page = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (page.current) page.current.scrollTop = 0;
  }, [tab]);

  return (
    <div className="home" ref={page} hidden={tab === "pilot"}>
      <header className="home-top">
        <span className="logo">Bot<i>Maker</i></span>
        {account.session && account.name && (
          <button className="avatar" aria-label="Account" onClick={() => onTab("account")}>
            {account.name[0].toUpperCase()}
          </button>
        )}
      </header>
      <main className="home-page">
        {account.message && <p role="status">{account.message}</p>}
        {account.socket && <JoinScreen socket={account.socket} pcs={account.pcs} />}
        <PcsPage account={account} visible={tab === "pcs"} onConnect={onConnect} />
        {account.supported && <Gallery account={account} visible={tab === "gallery"} />}
        {tab === "account" && <AccountPage account={account} />}
        {(tab === "account" || !account.supported) && <About />}
      </main>
    </div>
  );
}
