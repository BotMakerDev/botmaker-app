export type Tab = "pilot" | "gallery" | "pcs" | "account";

const TABS: { id: Tab; label: string; needsAccount: boolean }[] = [
  { id: "pilot", label: "Pilot", needsAccount: false },
  { id: "gallery", label: "Gallery", needsAccount: true },
  { id: "pcs", label: "My PCs", needsAccount: false },
  { id: "account", label: "Account", needsAccount: true },
];

interface Props {
  tab: Tab;
  /**
   * Whether this build has accounts. A browser page that cannot sign in (the one a PC or the relay serves) has no
   * gallery either: with no account there is nowhere to send a bot, and the relay's page may not read the catalog.
   */
  account: boolean;
  /** Whether a run waits on the user, which the Pilot's tab says while another is shown. */
  waits: boolean;
  onTab: (tab: Tab) => void;
}

/** The bar at the foot of every page. */
export function Tabs({ tab, account, waits, onTab }: Props) {
  return (
    <nav className="tabs" aria-label="Pages">
      {TABS.filter((one) => account || !one.needsAccount).map(({ id, label }) => {
        const badge = id === "pilot" && waits && tab !== "pilot";
        return (
          <button key={id} aria-current={tab === id ? "page" : undefined}
                  aria-label={badge ? `${label}: a run waits for you` : undefined} onClick={() => onTab(id)}>
            {label}
            {badge && <span className="tab-badge" />}
          </button>
        );
      })}
    </nav>
  );
}
