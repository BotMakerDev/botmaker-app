import { useCallback, useEffect, useState } from "react";
import type { PcEntry } from "./accountSocket";
import { loadBots, searchBots, type Bot } from "./catalog";
import { SignIn } from "./SignIn";
import type { Account } from "./useAccount";
import { useBack } from "./useBack";

interface Props {
  account: Account;
  /** Whether its tab is open: the catalog is first read then, and not at all by someone who never opens it. */
  visible: boolean;
  load?: typeof loadBots;
}

/** The Gallery tab: the catalog's bots, each sent to a PC of the account. */
export function Gallery({ account, visible, load = loadBots }: Props) {
  const [bots, setBots] = useState<Bot[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [query, setQuery] = useState("");
  const [sending, setSending] = useState<Bot | null>(null);

  const read = useCallback(() => {
    setFailed(false);
    load().then(setBots, () => setFailed(true));
  }, [load]);
  const wanted = visible && bots === null;
  useEffect(() => {
    if (wanted) read();
  }, [wanted, read]);

  const shown = bots && searchBots(bots, query);
  return (
    <div hidden={!visible}>
      <p className="eyebrow">Gallery</p>
      <h1>Pick a bot, <i>send it.</i></h1>
      {failed && (
        <>
          <p role="alert">The gallery could not be read. Check the phone has internet.</p>
          <button onClick={read}>Try again</button>
        </>
      )}
      {!bots && !failed && <p className="muted">Loading the gallery…</p>}
      {bots && (
        <input type="search" aria-label="Search bots" placeholder="Search bots" value={query}
               onChange={(e) => setQuery(e.target.value)} />
      )}
      {shown?.length === 0 && <p className="muted">{query.trim() ? "No bot matches." : "No bots yet."}</p>}
      <ul className="bots">
        {shown?.map((bot) => <BotRow key={bot.repo} bot={bot} onSend={() => setSending(bot)} />)}
      </ul>
      {sending && <SendSheet bot={sending} account={account} onClose={() => setSending(null)} />}
    </div>
  );
}

function BotRow({ bot, onSend }: { bot: Bot; onSend: () => void }) {
  const [noIcon, setNoIcon] = useState(false);
  const counted = bot.downloads !== undefined && `${bot.downloads} ${bot.downloads === 1 ? "download" : "downloads"}`;
  return (
    <li className="bot">
      <span className="bot-icon" aria-hidden="true">
        {bot.name[0].toUpperCase()}
        {bot.icon && !noIcon && <img src={bot.icon} alt="" loading="lazy" onError={() => setNoIcon(true)} />}
      </span>
      <div className="bot-text">
        <span className="bot-name">{bot.name}</span><span className="bot-rank">{bot.rankLabel}</span>
        <p className="muted small">{[`by ${bot.owner}`, bot.tag, counted].filter(Boolean).join(" · ")}</p>
        {bot.description && <p>{bot.description}</p>}
        {bot.sendable && <button onClick={onSend}>Send to my PC</button>}
      </div>
    </li>
  );
}

/** What a send answered, in words: `sent` or the relay's reason (botmaker-relay AccountHub.send). */
export function sendSentence(answer: string, pc: string): string {
  switch (answer) {
    case "sent": return `Sent. Studio on ${pc} asks before it opens the bot.`;
    case "not-yours": return `${pc} is no longer on your account.`;
    case "offline": return `${pc} is offline.`;
    case "busy": return "Too many sends. Try again in a minute.";
    case "bad-repo": return "This bot cannot be sent.";
    default: return `Not sent: ${answer}`;
  }
}

function SendSheet({ bot, account, onClose }: { bot: Bot; account: Account; onClose: () => void }) {
  const { session, socket } = account;
  const [pcs, setPcs] = useState<PcEntry[] | null>(null);
  const [said, say] = useState("");
  const [busy, setBusy] = useState(false);
  useBack(true, onClose);

  useEffect(() => {
    if (!socket) return;
    let open = true;
    const listed = (list: PcEntry[]) => {
      if (!open) return;
      setPcs(list);
      say("");
    };
    socket.pcs().then(listed, () => open && say("Your PCs could not be listed."));
    return () => {
      open = false;
    };
  }, [socket]);

  const send = async (pc: PcEntry) => {
    const name = pc.name || "your PC";
    setBusy(true);
    say(`Sending to ${name}…`);
    try {
      say(sendSentence(await socket!.send(pc.pcId, bot.repo), name));
    } catch {
      say("The relay did not answer, so the bot may not have been sent. Look in Studio before you try again.");
    }
    setBusy(false);
  };

  return (
    <>
      <div className="scrim" onClick={onClose} />
      <section className="send-sheet" role="dialog" aria-label={`Send ${bot.name}`}>
        <h2>Send {bot.name}</h2>
        {!session && (
          <>
            <p className="muted">Sign in to send it to a PC of your account.</p>
            <SignIn account={account} />
            {account.message && <p role="status">{account.message}</p>}
          </>
        )}
        {session && !socket && <p className="muted">Connecting to your account…</p>}
        {session && socket && (
          <>
            {!pcs && !said && <p className="muted">Looking for your PCs…</p>}
            {pcs?.length === 0 && <p>No PC is on your account yet. Sign in to Studio on your PC first.</p>}
            {pcs?.map((pc) => (
              <div key={pc.pcId} className="box">
                <div className="head">
                  <strong>{pc.name || "Unnamed PC"}</strong>
                  {pc.online
                    ? <button className="primary" disabled={busy} onClick={() => void send(pc)}>Send</button>
                    : <span>Offline</span>}
                </div>
              </div>
            ))}
          </>
        )}
        {said && <p role="status">{said}</p>}
        <button className="close" onClick={onClose}>Close</button>
      </section>
    </>
  );
}
