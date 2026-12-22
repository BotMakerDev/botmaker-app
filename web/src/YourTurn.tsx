import { useEffect, useState } from "react";
import type { ControlCmd, RunAsk, RunStatusInfo } from "./types";
import { answerKind, answers, leadCard, progress } from "./status";

/** How long an answer's buttons stay off before the ask, still open, may be answered again. */
export const RETRY_MS = 4000;

interface Props {
  info: RunStatusInfo;
  /** The run's bot, "" when the host lists none. */
  bot: string;
  /** Whether touches reach the bot's screen, shown whole below this. */
  touch: boolean;
  /** Whether the host moves no real cursor for a touch. */
  backgroundInput: boolean;
  /** Whether the host takes typed text. */
  takesKeys: boolean;
  /** Whether the bot's screen is shown below; without it the card's picture stands in. */
  picture: boolean;
  onAnswer: (ask: number, value: string) => void;
  send: (cmd: ControlCmd) => void;
  onClose: () => void;
}

/**
 * The page of a run that waits on you, above the bot's screen: what to do, then where to do it. A question is answered
 * in its own field. Any other wait is done on the bot's screen, so its field types into what is selected there.
 */
export function YourTurn({
  info, bot, touch, backgroundInput, takesKeys, picture, onAnswer, send, onClose,
}: Props) {
  const card = leadCard(info);
  const shot = card?.picture;
  const facts = card ? [progress(card), ...card.facts.map((f) => (f.value ? `${f.name}: ${f.value}` : f.name))] : [];
  return (
    <section className="turn" aria-label="Your turn">
      <div className="turn-top">
        <button className="turn-back" onClick={onClose}>‹ Live</button>
        <span className="turn-bot">{["Your turn", bot].filter(Boolean).join(" · ")}</span>
      </div>
      <h1 role="status">{card?.waits ? card.headline : info.ask?.prompt}</h1>
      {/* A caption is what you need off the picture (the number to tap); one without is the screen shown below. */}
      {shot && (shot.caption || !picture) && (
        <img className="turn-picture" src={`data:${shot.mime};base64,${shot.data}`} alt={shot.caption || card!.headline} />
      )}
      {info.ask ? (
        <Answer key={info.ask.id} ask={info.ask} prompted={!!card?.waits} onAnswer={onAnswer} />
      ) : (
        takesKeys && <TypeInto send={send} touch={touch} />
      )}
      {facts.some(Boolean) && <p className="turn-facts">{facts.filter(Boolean).join(" · ")}</p>}
      {touch && (
        <p className="turn-touch">
          ✋ Touch is on: tap the bot’s screen below.
          {!backgroundInput && " It moves the computer’s real cursor."}
        </p>
      )}
    </section>
  );
}

/** Types a whole text into the field selected on the bot's screen; what follows (a Next button) is yours to press. */
function TypeInto({ send, touch }: { send: (cmd: ControlCmd) => void; touch: boolean }) {
  const [value, setValue] = useState("");
  const key = (name: string) => send({ cmd: "input", kind: "key", key: name });
  return (
    <form
      className="answer"
      onSubmit={(e) => {
        e.preventDefault();
        if (!touch || value === "") return;
        send({ cmd: "input", kind: "text", text: value });
        setValue("");
      }}
    >
      <label className="ask-prompt" htmlFor="turn-text">Text to type</label>
      <input
        id="turn-text"
        value={value}
        autoCapitalize="off"
        autoCorrect="off"
        autoComplete="off"
        spellCheck={false}
        onChange={(e) => setValue(e.target.value)}
      />
      <button type="submit" className="main" disabled={!touch || value === ""}>Type it</button>
      <button type="button" disabled={!touch} onClick={() => key("BACKSPACE")} aria-label="Erase one character">⌫</button>
      <button type="button" disabled={!touch} onClick={() => key("ENTER")} aria-label="Enter">⏎</button>
      <small>Goes into the field selected on the bot’s screen.</small>
    </form>
  );
}

function Answer({ ask, prompted, onAnswer }: {
  ask: RunAsk;
  /** Whether the page's title says something else, so the question is said here. */
  prompted: boolean;
  onAnswer: (ask: number, value: string) => void;
}) {
  const kind = answerKind(ask.kind);
  const [value, setValue] = useState("");
  const [sent, setSent] = useState(false);
  // A taken answer closes the ask, which unmounts this; one refused leaves it open, so it may be answered again.
  useEffect(() => {
    if (!sent) return;
    const timer = window.setTimeout(() => setSent(false), RETRY_MS);
    return () => window.clearTimeout(timer);
  }, [sent]);
  const answer = (given: string) => {
    if (sent) return;
    setSent(true);
    onAnswer(ask.id, given);
  };
  const prompt = prompted && <p className="ask-prompt">{ask.prompt}</p>;
  if (kind === "yes-no") {
    return (
      <div className="answer">
        {prompt}
        <button disabled={sent} onClick={() => answer("true")}>Yes</button>
        <button disabled={sent} onClick={() => answer("false")}>No</button>
      </div>
    );
  }
  if (kind === "choice") {
    return (
      <div className="answer">
        {prompt}
        {ask.choices.map((choice) => (
          <button key={choice} disabled={sent} onClick={() => answer(choice)}>{choice}</button>
        ))}
      </div>
    );
  }
  const ok = answers(kind, value);
  return (
    <form
      className="answer"
      onSubmit={(e) => {
        e.preventDefault();
        if (ok) answer(value.trim());
      }}
    >
      {prompt}
      <input
        value={value}
        inputMode={kind === "text" ? "text" : kind === "whole" ? "numeric" : "decimal"}
        onChange={(e) => setValue(e.target.value)}
        disabled={sent}
        aria-label={ask.prompt}
      />
      <button type="submit" className="main" disabled={sent || !ok}>Answer</button>
    </form>
  );
}
