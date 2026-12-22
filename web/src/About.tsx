import { Capacitor } from "@capacitor/core";
import { PRIVACY_BROWSER, PRIVACY_RELAY } from "./privacy";
import { UpdateLink } from "./UpdateLink";
import { useAppUpdate } from "./useAppUpdate";

/** The app's version with its update check, and what the relay and Google learn. */
export function About() {
  const { version, latest, result, checkNow, supported } = useAppUpdate();
  return (
    <footer className="about">
      <div className="row">
        <span>BotMaker v{version}</span>
        {supported && (
          <button onClick={checkNow} disabled={result === "checking"}>
            {result === "checking" ? "Checking…" : "Check for updates"}
          </button>
        )}
        {result === "uptodate" && <span>Up to date</span>}
        {result === "available" && (
          <UpdateLink tag={latest} className="about-note update">
            Update available — Get it
          </UpdateLink>
        )}
        {result === "error" && <span>Couldn’t check (offline?)</span>}
      </div>
      <p className="privacy">
        {PRIVACY_RELAY}
        {!Capacitor.isNativePlatform() && <> {PRIVACY_BROWSER}</>}
      </p>
      <a href="https://botmakerhub.com/privacy/" target="_blank" rel="noreferrer">Privacy policy</a>
    </footer>
  );
}
