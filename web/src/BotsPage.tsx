import { useState } from "react";
import type { BotParam } from "./types";
import { byGroup, nameInWords, takes, valueInWords, type BotSetup } from "./botSetup";

interface Props {
  setup: BotSetup;
  /** The names of the bots that run now. */
  running: string[];
  /** Opens a bot's page, or the list again with null. */
  onShow: (bot: string | null) => void;
  /** Sets a parameter of the open bot; no value puts the author's back. */
  onSet: (param: string, value?: string) => void;
  /** Opens a parameter of the open bot in its own editor, which the PC draws. */
  onEdit: (param: BotParam) => void;
  onStart: () => void;
  onClose: () => void;
}

/** The bots of the PC, then one's parameters and its start. What a control gives is checked and written on the PC. */
export function BotsPage({ setup, running, onShow, onSet, onEdit, onStart, onClose }: Props) {
  const { bots, bot, params, refused, asking, starting } = setup;
  const shown = bots?.find((one) => one.id === bot);
  const busy = asking || starting !== null;

  if (!shown) {
    return (
      <div className="overview" role="dialog" aria-label="Bots">
        <div className="overview-bar">
          <b>Bots on this PC</b>
          <button className="overview-close" onClick={onClose} aria-label="Close">✕</button>
        </div>
        {bots?.length === 0 && <p className="bots-none">There is no bot on this PC yet. Get one from the Gallery.</p>}
        <div className="bots">
          {bots?.map((one) => (
            <button key={one.id} onClick={() => onShow(one.id)}>
              {one.name} <span aria-hidden="true">›</span>
            </button>
          ))}
        </div>
      </div>
    );
  }
  return (
    <div className="overview" role="dialog" aria-label={shown.name}>
      <div className="overview-bar">
        <button className="turn-back" onClick={() => onShow(null)}>‹ Bots</button>
        <button className="overview-close" onClick={onClose} aria-label="Close">✕</button>
      </div>
      <h1 className="bot-name">{shown.name}</h1>
      {running.includes(shown.name) && <p className="bots-none">It runs now. A change here applies to its next run.</p>}
      {params === null && asking && <p className="bots-none">Reading its parameters…</p>}
      {params?.length === 0 && <p className="bots-none">This bot has no parameter to set.</p>}
      {byGroup(params ?? []).map(({ group, params: own }) => (
        <section key={group}>
          <h2>{group}</h2>
          {own.map((param) => (
            // A value the host took is a new control: its draft starts from what was kept.
            <Param key={`${param.key} ${param.value}`} param={param} busy={busy} onSet={onSet} onEdit={onEdit} />
          ))}
        </section>
      ))}
      <div className="bot-start">
        {refused && <p role="alert">{refused}</p>}
        <button className="main" disabled={busy} onClick={onStart}>
          {starting === shown.id ? "Starting…" : `▶ Start ${shown.name}`}
        </button>
      </div>
    </div>
  );
}

type OneParam = { param: BotParam; busy: boolean } & Pick<Props, "onSet" | "onEdit">;

function Param({ param, busy, onSet, onEdit }: OneParam) {
  return (
    <div className="param">
      <b>{nameInWords(param.name)}</b>
      {param.description && <small>{param.description}</small>}
      <Control param={param} busy={busy} onSet={onSet} onEdit={onEdit} />
      {param.changed && param.kind !== "secret" && (
        <button className="param-undo" disabled={busy} onClick={() => onSet(param.key)}>Back to the author’s value</button>
      )}
    </div>
  );
}

function Control({ param, busy, onSet, onEdit }: OneParam) {
  const [draft, setDraft] = useState(param.value ?? "");
  const { key, kind, value } = param;
  const name = nameInWords(param.name);
  // Its value is written in a way no control shows, such as a constant or a sum: said, and replaced if you set one.
  const written = value === null && <small>Now: {valueInWords(param)}</small>;

  if (kind === "yes-no") {
    return (
      <div className="answer">
        {[["true", "Yes"], ["false", "No"]].map(([given, word]) => (
          <button
            key={given}
            className={value === given ? "main" : ""}
            aria-pressed={value === given}
            aria-label={`${name}: ${word}`}
            disabled={busy}
            onClick={() => value !== given && onSet(key, given)}
          >
            {word}
          </button>
        ))}
        {written}
      </div>
    );
  }
  if (kind === "choice") {
    return (
      <div className="answer">
        <select aria-label={name} value={value ?? ""} disabled={busy} onChange={(e) => onSet(key, e.target.value)}>
          {value === null && <option value="" disabled>Choose…</option>}
          {param.choices.map((choice) => <option key={choice}>{choice}</option>)}
        </select>
        {written}
      </div>
    );
  }
  if (kind === "text" || kind === "whole" || kind === "number") {
    const changed = draft !== (value ?? "") || (value === null && kind === "text");
    const field = {
      value: draft,
      disabled: busy,
      "aria-label": name,
      onChange: (e: { target: { value: string } }) => setDraft(e.target.value),
    };
    return (
      <form
        className="answer"
        onSubmit={(e) => {
          e.preventDefault();
          if (!busy && changed && takes(param, draft)) onSet(key, draft);
        }}
      >
        {value?.includes("\n") ? (
          <textarea rows={4} {...field} />
        ) : (
          <input inputMode={kind === "text" ? "text" : kind === "whole" ? "numeric" : "decimal"} {...field} />
        )}
        {changed && <button type="submit" className="main" disabled={busy || !takes(param, draft)}>Save</button>}
        {written}
      </form>
    );
  }
  if (kind === "secret") return <small>A secret is set on the PC, in Studio.</small>;
  const kept = <span className={param.words ? "param-value" : "param-value unsaid"}>{valueInWords(param)}</span>;
  if (kind === "picker") {
    return (
      <div className="answer">
        {kept}
        <button aria-label={`Set ${name}`} disabled={busy} onClick={() => onEdit(param)}>Set</button>
      </div>
    );
  }
  // "pc-only", and any kind this app does not know yet.
  return (
    <div className="answer">
      {kept}
      <small>Set it on the PC, in Studio.</small>
    </div>
  );
}
