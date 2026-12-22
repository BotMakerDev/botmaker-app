import { useState } from "react";
import type { Endpoint } from "./types";
import { About } from "./About";
import { AccountPage } from "./AccountPage";
import { Gallery } from "./Gallery";
import { JoinScreen } from "./JoinScreen";
import { PcsPage } from "./PcsPage";
import { useAccount } from "./useAccount";
import { useBack } from "./useBack";

type Tab = "pcs" | "gallery" | "account";
const TABS: { id: Tab; label: string }[] = [
  { id: "pcs", label: "My PCs" },
  { id: "gallery", label: "Gallery" },
  { id: "account", label: "Account" },
];

/**
 * The app while no PC is shown: three tabs. A browser page that cannot sign in (the one a PC or the relay serves) has
 * the PCs only: with no account there is nowhere to send a bot, and the relay's page may not read the catalog.
 */
export function Home({ onConnect }: { onConnect: (ep: Endpoint, scanned?: boolean) => void }) {
  const [tab, setTab] = useState<Tab>("pcs");
  const account = useAccount();
  const open = (next: Tab) => {
    setTab(next);
    window.scrollTo(0, 0);
  };
  useBack(tab !== "pcs", () => open("pcs"));

  return (
    <div className="home">
      <header className="home-top">
        <span className="logo">Bot<i>Maker</i></span>
        {account.session && account.name && (
          <button className="avatar" aria-label="Account" onClick={() => open("account")}>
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
      {account.supported && (
        <nav className="tabs" aria-label="Pages">
          {TABS.map(({ id, label }) => (
            <button key={id} aria-current={tab === id ? "page" : undefined} onClick={() => open(id)}>{label}</button>
          ))}
        </nav>
      )}
    </div>
  );
}
