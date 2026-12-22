import { useEffect, useState } from "react";
import type { Endpoint } from "./types";
import { AccountHome } from "./AccountHome";
import { accountPcs } from "./accountSocket";
import { ago } from "./ago";
import {
  parseUrl,
  pastedLink,
  endpointKey,
  loadConnections,
  removeConnection,
  validEndpoint,
  type SavedConnection,
} from "./config";
import { FORGET_KEEPS } from "./privacy";
import { forgetRelayPush } from "./push";
import { QrScanner } from "./QrScanner";
import { SignIn } from "./SignIn";
import type { Account } from "./useAccount";
import { useBack } from "./useBack";

interface Props {
  account: Account;
  visible: boolean;
  onConnect: (ep: Endpoint, scanned?: boolean) => void;
}

/** The My PCs tab: the account's PCs, those added without it, and the ways to add one. */
export function PcsPage({ account, visible, onConnect }: Props) {
  const { session, socket, pairings } = account;
  const [scanning, setScanning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [recent, setRecent] = useState<SavedConnection[]>(() => loadConnections());
  useBack(scanning, () => setScanning(false));
  // Read again each time the tab is shown: the page stays while a PC is opened, which moves it to the top.
  useEffect(() => setRecent(loadConnections()), [pairings, visible]);

  // A scanned QR is just a pairing URL — parse it and connect straight away (same path as paste).
  const onScan = (text: string) => {
    setScanning(false);
    const ep = parseUrl(text);
    if (ep && ep.token && validEndpoint(ep)) {
      onConnect(ep, true);
    } else {
      setError("That QR isn’t a BotMaker link. Scan the LEFT QR in Studio’s Remote Pilot dialog.");
    }
  };

  // A relay PC also stops waking this phone: the app tells the relay (push.ts), now or at a later launch.
  const forget = (ep: Endpoint) => {
    setRecent(removeConnection(ep));
    if (ep.relay) void forgetRelayPush(ep);
  };

  const accountIds = accountPcs();
  const manual = recent.filter((c) => !c.endpoint.relay || !accountIds.includes(c.endpoint.relay.pcId));
  return (
    <div hidden={!visible}>
      <p className="eyebrow">My PCs</p>
      <h1>Watch your bots <i>from here.</i></h1>
      {account.supported && !session && (
        <>
          <p>Sign in as you do in Studio, and your PCs show here.</p>
          <SignIn account={account} />
        </>
      )}
      {session && !socket && <p className="muted">Connecting to your account…</p>}
      {session && socket && <AccountHome socket={socket} visible={visible} onConnect={onConnect} />}

      {manual.length > 0 && (
        <>
          <h2>{account.supported ? "Added without the account" : "Recent connections"}</h2>
          {manual.map((c) => (
            <div className="recent-row" key={endpointKey(c.endpoint)}>
              <button className="recent-connect" onClick={() => onConnect(c.endpoint)}>
                <span>{c.label}</span>
                <span className="recent-meta">
                  {c.endpoint.secure ? "https" : "http"} · {ago(c.lastConnected)}
                </span>
              </button>
              <button onClick={() => forget(c.endpoint)} aria-label="Forget">✕</button>
            </div>
          ))}
          {manual.some((c) => c.endpoint.relay) && <p className="muted small">{FORGET_KEEPS}</p>}
        </>
      )}

      {/* Open where it is the only way in: a page with no sign-in. */}
      <details open={!account.supported}>
        <summary>{account.supported ? "Add a PC without the account" : "Add a PC"}</summary>
        <p className="muted small">In BotMaker Studio open <b>Remote Pilot</b>, then scan its QR code.</p>
        <button onClick={() => setScanning(true)}>Scan QR</button>
        {error && <p role="alert">{error}</p>}
        <AddressForm onConnect={onConnect} />
      </details>
      {scanning && <QrScanner onResult={onScan} onCancel={() => setScanning(false)} />}
    </div>
  );
}

const PLAIN = { autoCapitalize: "off", autoCorrect: "off", spellCheck: false };

/** The same pairing by hand: a pasted link, or its address and token. */
function AddressForm({ onConnect }: Pick<Props, "onConnect">) {
  const [host, setHost] = useState("");
  const [port, setPort] = useState("");
  const [token, setToken] = useState("");
  const [secure, setSecure] = useState(false);
  const [error, setError] = useState<string | null>(null);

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

  return (
    <details>
      <summary>Type an address</summary>
      <label>
        Paste its link
        <input placeholder="http://100.x.x.x:12345/?token=…" onChange={(e) => applyPaste(e.target.value)} {...PLAIN} />
      </label>
      <div className="address">
        <label>
          Host
          <input value={host} onChange={(e) => setHost(e.target.value)} placeholder="100.64.0.1" {...PLAIN} />
        </label>
        <label>
          Port
          <input value={port} onChange={(e) => setPort(e.target.value)} inputMode="numeric" placeholder="12345" />
        </label>
      </div>
      <label>
        Token
        <input value={token} onChange={(e) => setToken(e.target.value)} {...PLAIN} />
      </label>
      <label className="check">
        <input type="checkbox" checked={secure} onChange={(e) => setSecure(e.target.checked)} /> Use TLS (wss)
      </label>
      {error && <p className="error">{error}</p>}
      <button className="primary" onClick={submit}>Connect</button>
    </details>
  );
}
