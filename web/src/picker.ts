import type { PickerCmd } from "./types";

/**
 * A parameter of a bot open in its own editor, which the PC draws and this phone shows and touches. The PC says where
 * it stands in `picker` messages and sends its pictures as binary ones; nothing of the value itself crosses.
 */

/** Binary tag byte of a picker's picture. H.264's are 2 and 3; a JPEG frame's first byte is a screen's x. */
export const TAG_PICKER = 4;

/** The page the PC draws on: its size in points, how many pixels a point has here, and this phone's theme. */
export interface PickerPage {
  width: number;
  height: number;
  scale: number;
  dark: boolean;
}

/** A text field on the picture, in the page's points, for this phone's own keyboard to fill in. */
export interface PickerField {
  id: number;
  x: number;
  y: number;
  width: number;
  height: number;
  text: string;
  /** Whether it takes several lines. */
  lines: boolean;
}

/** What the PC says of a picture. `hidden`: a password field shows on it, so the picture itself stays on the PC. */
export interface PickerFacts {
  picture: number;
  width: number;
  height: number;
  title: string;
  hidden: boolean;
  fields: PickerField[];
}

/** The last thing the PC said of what was done: it was kept, it was not and why, or a line to read. */
export interface PickerNote {
  kind: "saved" | "refused" | "said";
  why: string | null;
}

export interface Picker {
  bot: string;
  param: string;
  page: PickerPage;
  /** `opening` until its first picture is on its way; `ended` once nothing is drawn any more. */
  phase: "opening" | "open" | "ended";
  /** Why it ended, in the PC's words, or null when it was only closed. */
  why: string | null;
  note: PickerNote | null;
  /** What the picture in `PickerSession.pictureRef` is of; null before the first. An ended picker keeps its last. */
  facts: PickerFacts | null;
}

/** A `picker` message, as far as this app reads one. */
export interface PickerMessage {
  bot?: string;
  param?: string;
  state?: string;
  why?: string | null;
}

/** A picture's message apart: the facts, and the JPEG, null while it is hidden. Null for one that cannot be read. */
export function readPicture(buf: ArrayBuffer): { facts: PickerFacts; jpeg: ArrayBuffer | null } | null {
  if (buf.byteLength < 5) return null;
  const dv = new DataView(buf);
  const length = dv.getInt32(1);
  if (dv.getUint8(0) !== TAG_PICKER || length < 0 || 5 + length > buf.byteLength) return null;
  let facts: PickerFacts;
  try {
    facts = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 5, length)));
  } catch {
    return null;
  }
  if (typeof facts?.picture !== "number") return null;
  const jpeg = buf.slice(5 + length);
  return {
    facts: { ...facts, fields: Array.isArray(facts.fields) ? facts.fields : [] },
    jpeg: facts.hidden || jpeg.byteLength === 0 ? null : jpeg,
  };
}

/** A name for this page of the app, so the PC knows it again on its next socket. It is no secret and grants nothing. */
function randomName(): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * The one picker this phone may have open, across the sockets it is shown over. What it shows changes through `show`,
 * except the picture: that is in `pictureRef` before `show` says there is a new one.
 */
export class PickerSession {
  readonly pictureRef: { current: ImageBitmap | null } = { current: null };
  private readonly phone = randomName();
  private picker: Picker | null = null;
  /** The bot whose rows the PC keeps a program for, which outlives a closed row and ends with its page. */
  private drawing: string | null = null;
  /** Counts what makes a picture still being decoded one of the past. */
  private turn = 0;

  /**
   * @param show   told of each change; null once nothing is open
   * @param send   sends to the PC, or drops it while there is no socket
   * @param notice told what the PC refused of a row no longer shown
   */
  constructor(
    private readonly show: (picker: Picker | null) => void,
    private readonly send: (cmd: PickerCmd) => void,
    private readonly notice: (text: string) => void,
  ) {}

  /** Asks for a row, or for the one shown at another size: that one's last picture stays until the next. */
  open(bot: string, param: string, page: PickerPage) {
    this.leave(bot);
    const again = this.picker?.bot === bot && this.picker.param === param;
    if (again) this.turn++;
    else this.blank();
    this.drawing = bot;
    const facts = again ? this.picker!.facts : null;
    this.become({ bot, param, page, phase: "opening", why: null, note: null, facts });
    this.ask();
  }

  /** Whether a row is shown, however far the PC is with it. */
  get showing(): boolean {
    return this.picker !== null;
  }

  /** Closes the row; the PC keeps what draws, for the bot's next one. */
  close() {
    if (this.picker === null) return;
    if (this.picker.phase !== "ended") this.send({ cmd: "close-picker" });
    this.blank();
    this.become(null);
  }

  /** This phone shows `bot`'s page now, or none's: what draws another's rows is let go, and nothing of it is kept. */
  leave(bot: string | null) {
    if (this.drawing === null || this.drawing === bot) return;
    this.send({ cmd: "close-picker", done: true });
    this.drawing = null;
    this.blank();
    if (this.picker !== null) this.become(null);
  }

  finger(move: "down" | "move" | "up" | "cancel", x: number, y: number) {
    if (this.picker?.phase === "open") this.send({ cmd: "finger", do: move, x, y });
  }

  type(field: number, text: string) {
    if (this.picker?.phase === "open") this.send({ cmd: "typed", field, text });
  }

  /** Back in the editor itself: its window on top closes first, then the row. */
  back() {
    if (this.picker?.phase === "open") this.send({ cmd: "picker-back" });
  }

  /** A socket is open: a row that was open on the last one is asked for again, its last picture shown meanwhile. */
  connected() {
    if (this.picker !== null && this.picker.phase !== "ended") this.ask();
  }

  /** The socket is gone. */
  lost() {
    this.turn++;
    if (this.picker !== null && this.picker.phase !== "ended") this.become({ ...this.picker, phase: "opening" });
  }

  heard({ bot, param, state, why: said }: PickerMessage) {
    const why = typeof said === "string" ? said : null;
    const held = this.picker;
    const shown = held !== null && held.bot === bot && held.param === param;
    // Closed and opened again at once, a row may hear that its first opening ended while the second goes on.
    if (shown && state === "opening") this.become({ ...held, phase: "opening", why: null, note: null });
    else if (shown && state === "open") this.become({ ...held, phase: "open", why: null });
    else if (!shown || held.phase === "ended") {
      // A row closed since: that its last change was kept is no news, that it was not is.
      if (why !== null && (state === "refused" || state === "ended")) this.notice(why);
    } else if (state === "ended") {
      // The first opening's: one that cannot be opened says why, and one not drawn yet has nothing to close it by.
      if (held.phase === "opening" && why === null) return;
      this.turn++;
      this.become({ ...held, phase: "ended", why });
    } else if (state === "saved" || state === "refused" || state === "said") {
      this.become({ ...held, note: { kind: state, why } });
    }
  }

  /** A picture came. The PC sends the next once this one is confirmed, so it is only when it can be seen. */
  picture(buf: ArrayBuffer) {
    const read = readPicture(buf);
    // Before `open` it is the row's that was shown before this one.
    if (read === null || this.picker?.phase !== "open") return;
    const { facts, jpeg } = read;
    const turn = ++this.turn;
    if (jpeg === null) {
      this.put(null, facts);
      return;
    }
    createImageBitmap(new Blob([jpeg], { type: "image/jpeg" })).then(
      (bitmap) => {
        if (turn === this.turn) this.put(bitmap, facts);
        else bitmap.close();
      },
      () => {
        // Nothing to show of this one, and the next is not sent before it is confirmed.
        if (turn === this.turn) this.send({ cmd: "seen-picture", picture: facts.picture });
      },
    );
  }

  private put(bitmap: ImageBitmap | null, facts: PickerFacts) {
    const before = this.pictureRef.current;
    this.pictureRef.current = bitmap;
    before?.close();
    if (this.picker !== null) this.become({ ...this.picker, facts });
    this.send({ cmd: "seen-picture", picture: facts.picture });
  }

  private ask() {
    if (this.picker === null) return;
    const { bot, param, page } = this.picker;
    this.send({ cmd: "open-picker", bot, param, ...page, phone: this.phone });
  }

  private blank() {
    this.turn++;
    this.pictureRef.current?.close();
    this.pictureRef.current = null;
  }

  private become(picker: Picker | null) {
    this.picker = picker;
    this.show(picker);
  }
}
