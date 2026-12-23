import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { Picker, PickerFacts, PickerNote, PickerPage as Size, PickerSession } from "./picker";
import { useBack } from "./useBack";
import { usePickerTouch } from "./usePickerTouch";
import { NO_ZOOM, type Pt } from "./zoom";

/** The PC draws no larger side than this, in pixels. */
const LARGEST_PIXELS = 4000;

/** A point of the page has no more pixels than this: finer is not seen, and is sent all the same. */
const SHARPEST = 3;

/** How long the PC has to do something about a Back before the next one leaves without it. */
const BACK_MS = 1500;

interface Props {
  /** The bot's name, for the way back to its page. */
  bot: string;
  /** The parameter's name, in words. */
  name: string;
  description: string;
  /** Where the PC is with it; null before it was asked. */
  picker: Picker | null;
  picking: Pick<PickerSession, "pictureRef" | "finger" | "type" | "back">;
  /** What to say while there is no line to the PC; null when there is one. */
  offline: string | null;
  /** Whether its tab is shown. */
  visible: boolean;
  /** Has the PC draw it, at a size. */
  onOpen: (size: Size) => void;
  onLeave: () => void;
}

/** The text box over the keyboard. `field` is null when the field did not come back with a page drawn anew. */
interface Typing {
  field: number | null;
  /** Which of the page's fields it is, and what that held: how it is found on a page drawn anew. */
  place: number;
  was: string;
  text: string;
  lines: boolean;
  /** The picture it was found on, or a page that is gone since. */
  on: PickerFacts;
  stale: boolean;
}

/** A parameter's own editor: the PC draws it, this shows the picture and sends the fingers and the texts. */
export function PickerPage({
  bot, name, description, picker, picking, offline, visible, onOpen, onLeave,
}: Props) {
  const stageRef = useRef<HTMLDivElement>(null);
  const [stage, setStage] = useState({ width: 0, height: 0 });
  const opened = useRef<Size | null>(null);
  /** What of the phone's height is not the picture's, as it opened: with the keyboard up it cannot be measured. */
  const around = useRef(0);
  const [typing, setTyping] = useState<Typing | null>(null);
  /** A line of the PC the user went on from. */
  const [read, setRead] = useState<PickerNote | null>(null);
  const asked = useRef<{ picture: PickerFacts | null; at: number } | null>(null);

  const facts = picker?.facts ?? null;
  const ended = picker?.phase === "ended";
  const open = picker?.phase === "open" && offline === null;
  const note = picker?.note ?? null;

  const latest = useRef({ onOpen, onLeave, ended, typing: false });
  latest.current = { onOpen, onLeave, ended, typing: typing !== null };

  // Its size is this phone's, and changes with it: a turn has it drawn anew, the keyboard or a line above it does not.
  useLayoutEffect(() => {
    const measure = () => {
      const { clientWidth: width = 0, clientHeight: height = 0 } = stageRef.current ?? {};
      if (width === 0 || height === 0) return;   // behind another tab
      setStage((held) => held.width === width && held.height === height ? held : { width, height });
      const before = opened.current;
      if (before === null) around.current = window.screen.height - height;
      else if (before.width === width || latest.current.ended) return;
      const { typing } = latest.current;
      opened.current = sized(width, typing ? Math.max(height, window.screen.height - around.current) : height);
      latest.current.onOpen(opened.current);
    };
    measure();
    window.addEventListener("resize", measure);
    const watch = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    if (stageRef.current) watch?.observe(stageRef.current);
    return () => {
      window.removeEventListener("resize", measure);
      watch?.disconnect();
    };
  }, []);

  // The PC closed it, as asked: nothing is left to show.
  const over = ended && picker.why === null;
  useEffect(() => {
    if (over) latest.current.onLeave();
  }, [over]);

  // A turned page keeps its fields' numbers. One drawn anew gives others, never the same: the field being typed in is
  // then found by its place and what it held.
  useEffect(() => {
    setTyping((held) => {
      if (held === null) return null;
      if (!open) return held.stale ? held : { ...held, stale: true, on: facts ?? held.on };
      if (!held.stale || facts === null || facts === held.on) return held;
      const back = { ...held, stale: false, on: facts };
      const kept = facts.fields.findIndex((field) => field.id === held.field);
      if (kept >= 0) return { ...back, place: kept };
      const field = facts.fields[held.place];
      return { ...back, field: field?.text === held.was ? field.id : null };
    });
  }, [open, facts]);

  const picture = facts !== null && !facts.hidden ? facts : null;
  const { canvasRef, setZoom, handlers } = usePickerTouch({
    width: facts?.width ?? 1,
    height: facts?.height ?? 1,
    live: open && typing === null,
    drawn: picture !== null,
    finger: (move, x, y) => {
      if (note?.kind === "said") setRead(note);
      picking.finger(move, x, y);
    },
    onTap: (at) => {
      if (typing !== null) done();
      else if (open && facts !== null) startTyping(facts, at);
    },
  });

  useLayoutEffect(() => {
    const canvas = canvasRef.current;
    const bitmap = picking.pictureRef.current;
    if (picture === null || canvas === null || bitmap === null) return;
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    canvas.getContext("2d")?.drawImage(bitmap, 0, 0);
  }, [picture, canvasRef, picking]);

  function startTyping(on: PickerFacts, at: Pt) {
    // The last is the one on top.
    const place = on.fields.reduce((found, field, i) =>
      at.x >= field.x && at.x < field.x + field.width && at.y >= field.y && at.y < field.y + field.height ? i : found, -1);
    if (place < 0) return;
    const { id, text, lines } = on.fields[place];
    setZoom(NO_ZOOM);
    setTyping({ field: id, place, was: text, text, lines, on, stale: false });
  }

  const canType = open && typing !== null && !typing.stale && typing.field !== null;
  function done() {
    if (typing === null || !canType) return;
    if (note?.kind === "said") setRead(note);
    if (typing.text !== typing.was) picking.type(typing.field!, typing.text);
    setTyping(null);
  }

  /** `leaves`: from the page's own button, which only stays for a window it can see. */
  function goBack(leaves: boolean) {
    if (!open || facts === null || (leaves && facts.title === "")) return onLeave();
    const before = asked.current;
    if (before !== null && before.picture === facts && Date.now() - before.at > BACK_MS) return onLeave();
    if (before === null || before.picture !== facts) asked.current = { picture: facts, at: Date.now() };
    picking.back();
  }
  useBack(visible, () => {
    if (typing !== null) setTyping(null);
    else goBack(false);
  });

  const why = ended ? picker.why ?? null : null;
  const alarm = why ?? (note?.kind === "refused" ? note.why ?? "The PC did not keep it." : null);
  const line = offline ?? (facts !== null && picker?.phase === "opening" ? "Opening on your PC…" : null);
  const said = !ended && note?.kind === "said" && note !== read ? note.why : null;

  // While typing it keeps its width, and moves so the field is above the box; else all of it is shown.
  let box = { width: 0, height: 0, top: 0 };
  if (picture !== null) {
    const wide = stage.width / picture.width;
    const scale = typing !== null ? wide : Math.min(wide, stage.height / picture.height);
    const field = typing === null ? undefined : picture.fields[typing.place];
    const middle = field === undefined ? 0 : (field.y + field.height / 2) * scale - stage.height / 2;
    const height = picture.height * scale;
    box = { width: picture.width * scale, height, top: -Math.max(0, Math.min(middle, height - stage.height)) };
  }

  return (
    <div className="picker" role="dialog" aria-label={name}>
      <div className="overview-bar">
        <button className="turn-back" onClick={() => goBack(true)}>‹ {bot}</button>
        {!ended && note?.kind === "saved" && <span className="picker-tag">✓ Saved</span>}
        {alarm !== null && !ended && <span className="picker-tag bad">Not saved</span>}
      </div>
      {typing === null && (
        <div className="picker-title">
          <h1>{facts?.title || name}</h1>
          {description && <p>{description}</p>}
        </div>
      )}
      {line !== null && <p className="picker-line wait" role="status">{line}</p>}
      {alarm !== null && (
        <p className="picker-line bad" role="alert">
          {alarm}
          {ended && <button onClick={() => opened.current && onOpen(opened.current)}>Open again</button>}
        </p>
      )}
      {said !== null && <p className="picker-line" role="status">{said}</p>}

      <div ref={stageRef} className={open || facts === null ? "picker-stage" : "picker-stage stale"}>
        {picture !== null && (
          <div className="picker-sheet" style={{ width: box.width, height: box.height, top: box.top }}>
            <canvas ref={canvasRef} {...handlers} />
          </div>
        )}
        {facts?.hidden && (
          <div className="picker-words">
            <b>This part is set on the PC.</b>
            <p>It asks for a password, and the PC sends no picture of one.</p>
            <button onClick={() => goBack(false)}>Go back</button>
          </div>
        )}
        {facts === null && !ended && offline === null && (
          <div className="picker-words">
            <span className="picker-wheel" aria-hidden="true" />
            <b>Opening on your PC…</b>
            <p>The first one takes about 5 seconds.</p>
          </div>
        )}
      </div>

      {typing !== null && (
        <form className="picker-type" onSubmit={(e) => { e.preventDefault(); done(); }}>
          {typing.field === null && !typing.stale && open && (
            <small>Its field is not on the page any more. Copy the text if you need it.</small>
          )}
          {typing.lines
            ? <textarea rows={3} {...typed(typing.text, (text) => setTyping({ ...typing, text }))} />
            : <input {...typed(typing.text, (text) => setTyping({ ...typing, text }))} />}
          <button type="submit" disabled={!canType}>Done</button>
        </form>
      )}
    </div>
  );
}

/** What both text boxes are given. Nothing is corrected: the text may be a name or a number. */
function typed(value: string, onText: (text: string) => void) {
  return {
    value, autoFocus: true, autoCapitalize: "off", autoCorrect: "off", autoComplete: "off", spellCheck: false,
    "aria-label": "Text",
    onChange: (e: { target: { value: string } }) => onText(e.target.value),
  };
}

function sized(width: number, height: number): Size {
  const scale = Math.min(window.devicePixelRatio || 1, SHARPEST, LARGEST_PIXELS / Math.max(width, height));
  const dark = window.matchMedia?.("(prefers-color-scheme: dark)").matches ?? false;
  return { width, height, scale, dark };
}
