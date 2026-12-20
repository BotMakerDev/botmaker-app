import { useState } from "react";
import type { Endpoint } from "./types";
import {
  parseUrl,
  pastedLink,
  endpointKey,
  loadConnections,
  removeConnection,
  validEndpoint,
  type SavedConnection,
} from "./config";
import { QrScanner } from "./QrScanner";
import { AccountPanel } from "./AccountPanel";
import { accountPcs } from "./accountSocket";
import { useAppUpdate } from "./useAppUpdate";
import { UpdateLink } from "./UpdateLink";
import { useBack } from "./useBack";
import { forgetRelayPush } from "./push";
import { Capacitor } from "@capacitor/core";

/**
 * The privacy line the spec requires (§ End-to-end encryption): what the relay and Google still learn. Exported so a
 * test holds its words.
 */
export const PRIVACY_RELAY =
  "Through the BotMaker relay, the picture, the questions, your answers and the pairing code are end-to-end " +
  "encrypted between this phone and your PC. The relay still sees which PC and which phone connect, their IP " +
  "addresses, when, and how much data passes. When a run asks a question, Google (Firebase Cloud Messaging) " +
  "learns that this phone is woken, and when; never what is asked.";
/** Under the recent connections a relay PC can be forgotten from (✕): what a forgotten PC still leaves here. */
export const FORGET_KEEPS =
  "Until the relay confirms, this phone keeps what it needs to stop notifications (at most 7 days).";
/** Said only in a browser: the page itself comes from the relay, unlike the app's own bundled copy. */
export const PRIVACY_BROWSER =
  "In a browser, this page is served by the relay, so you trust the relay with the code and key in the link. " +
  "The BotPilot app runs its own copy and does not.";

interface Props {
  onConnect: (ep: Endpoint, scanned?: boolean) => void;
}

/** Relative "3m ago" / "2d ago" from an epoch millis timestamp. */
function ago(ts: number): string {
  const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
  if (s < 60) return "just now";
  const m = Math.round(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  if (h < 24) return `${h}h ago`;
  return `${Math.round(h / 24)}d ago`;
}

/**
 * First-run / reconnect pairing screen (used by the APK, and by a browser opened without a token). Offers a
 * list of previously-used connections to reconnect without rescanning, a QR scan, or manual host/port/token.
 */
export function ConnectScreen({ onConnect }: Props) {
  const [host, setHost] = useState("");
  const [port, setPort] = useState("");
  const [token, setToken] = useState("");
  const [secure, setSecure] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [scanning, setScanning] = useState(false);
  const [recent, setRecent] = useState<SavedConnection[]>(() => loadConnections());
  const { version, latest, result, checkNow, supported } = useAppUpdate();
  useBack(scanning, () => setScanning(false));

  const applyPaste = (text: string) => {
    const out = pastedLink(text);
    if (!out) return;
    if (out.kind === "connect") {
      // A relay link is never copied into the form: its submit would open a direct /ws?token= URL.
      onConnect(out.ep, true);
    } else if (out.kind === "invalid") {
      setError("That link isn’t usable: a relay link needs https.");
    } else {
      const { ep } = out;
      setHost(ep.host);
      setPort(String(ep.port));
      setToken(ep.token);
      setSecure(ep.secure);
      setError(null);
    }
  };

  // A scanned QR is just a pairing URL — parse it and connect straight away (same path as paste).
  const onScan = (text: string) => {
    setScanning(false);
    const ep = parseUrl(text);
    if (ep && ep.token && validEndpoint(ep)) {
      onConnect(ep, true);
    } else {
      setError("That QR isn’t a BotPilot link. Scan the LEFT QR in Studio’s Remote Pilot dialog.");
    }
  };

  // A relay PC also stops waking this phone: the app tells the relay (push.ts), now or at a later launch.
  const forget = (ep: Endpoint) => {
    setRecent(removeConnection(ep));
    if (ep.relay) void forgetRelayPush(ep);
  };

  const submit = () => {
    const p = Number(port);
    if (!host || !p || !token) {
      setError("Host, port and token are all required.");
      return;
    }
    const ep = { host: host.trim(), port: p, token: token.trim(), secure };
    if (!validEndpoint(ep)) {
      setError("Host must be a name or IP address with no “http://”, and the port a number from 1 to 65535.");
      return;
    }
    onConnect(ep);
  };

  if (scanning) {
    return <QrScanner onResult={onScan} onCancel={() => setScanning(false)} />;
  }

  const accountIds = accountPcs();
  const manual = recent.filter(c => !c.endpoint.relay || !accountIds.includes(c.endpoint.relay.pcId));
  return (
    <div className="connect">
      <h1>BotPilot</h1>
      <AccountPanel onConnect={onConnect} changed={() => setRecent(loadConnections())} />
      <p className="muted">
        In BotMaker Studio open <b>Remote Pilot</b>, then scan the QR — nothing to install or register.
      </p>

      {manual.length > 0 && (
        <div className="recent">
          <label>Recent connections</label>
          {manual.map((c) => (
            <div className="recent-row" key={endpointKey(c.endpoint)}>
              <button className="recent-connect" onClick={() => onConnect(c.endpoint)}>
                <span className="recent-label">{c.label}</span>
                <span className="recent-meta">
                  {c.endpoint.secure ? "https" : "http"} · {ago(c.lastConnected)}
                </span>
              </button>
              <button className="recent-x" onClick={() => forget(c.endpoint)} aria-label="Forget">
                ✕
              </button>
            </div>
          ))}
          {manual.some((c) => c.endpoint.relay) && <p className="muted privacy">{FORGET_KEEPS}</p>}
        </div>
      )}

      <button className="scan" onClick={() => setScanning(true)}>📷 Scan QR</button>

      <label>Or paste URL</label>
      <input
        placeholder="http://100.x.x.x:12345/?token=…"
        onChange={(e) => applyPaste(e.target.value)}
        autoCapitalize="off"
        autoCorrect="off"
        spellCheck={false}
      />

      <div className="row">
        <div className="grow">
          <label>Host</label>
          <input value={host} onChange={(e) => setHost(e.target.value)} placeholder="100.64.0.1"
                 autoCapitalize="off" autoCorrect="off" spellCheck={false} />
        </div>
        <div className="port">
          <label>Port</label>
          <input value={port} onChange={(e) => setPort(e.target.value)} inputMode="numeric" placeholder="12345" />
        </div>
      </div>

      <label>Token</label>
      <input value={token} onChange={(e) => setToken(e.target.value)}
             autoCapitalize="off" autoCorrect="off" spellCheck={false} />

      <label className="check">
        <input type="checkbox" checked={secure} onChange={(e) => setSecure(e.target.checked)} /> Use TLS (wss)
      </label>

      {error && <p className="error">{error}</p>}
      <button className="go" onClick={submit}>Connect</button>

      <div className="about">
        <span>BotPilot v{version}</span>
        {supported && (
          <button className="check-update" onClick={checkNow} disabled={result === "checking"}>
            {result === "checking" ? "Checking…" : "Check for updates"}
          </button>
        )}
        {result === "uptodate" && <span className="about-note">Up to date</span>}
        {result === "available" && (
          <UpdateLink tag={latest} className="about-note update">
            Update available — Get it
          </UpdateLink>
        )}
        {result === "error" && <span className="about-note">Couldn’t check (offline?)</span>}
      </div>
      <p className="muted privacy">
        {PRIVACY_RELAY}
        {!Capacitor.isNativePlatform() && <> {PRIVACY_BROWSER}</>}
      </p>
    </div>
  );
}
