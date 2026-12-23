// Wire protocol shared with the Studio-side PilotServer (see botmaker-app/README.md).

export type RunState = "running" | "stopped" | "paused";

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface Target {
  title: string | null;
  x: number;
  y: number;
  w: number;
  h: number;
}

/** A decoded telemetry event (the body of a {"type":"telemetry","event":…} message). */
export interface TelemetryEvent {
  ts: number;
  kind: "Match" | "Click" | "Region" | "Swipe";
  target: Target | null;
  found?: boolean;
  confidence?: number;
  region?: Rect | null;
  rect?: Rect | null;
  x?: number;
  y?: number;
  button?: number;
  /** Swipe: both ends of the gesture, absolute, and how long it was asked to take. */
  x1?: number;
  y1?: number;
  x2?: number;
  y2?: number;
  duration?: number;
  /** Client-side expiry stamp for fading overlays; not on the wire. */
  _exp?: number;
}

/**
 * One line of the running bot's trace (the body of a {"type":"trace","line":…} message): the bot's debug
 * output, read by Studio. `level` is "debug" | "info" | "warn" | "error", or "" for a level Studio did not
 * know — shown, never dropped. `ts` is the bot's clock in ms; `count` is how many identical lines it stands for.
 */
export interface TraceLine {
  ts: number;
  level: string;
  source: string;
  text: string;
  count: number;
}

/**
 * A decoded picture plus the absolute surface rect its (0,0) maps to.
 *
 * `bitmap` is whichever of the two paths produced it: an `ImageBitmap` decoded from a JPEG frame, or a
 * `VideoFrame` out of the H.264 decoder. They are interchangeable everywhere it matters — both are a
 * `CanvasImageSource` that `drawImage` takes, and both are released with `.close()` — which is what let the
 * video path reuse the renderer, the fit maths and the telemetry overlay untouched.
 *
 * The rect is *not* the picture's pixel size and never has been: it is the surface the picture is *of*, in
 * absolute screen coordinates, which is what lets the stream be downscaled without moving a single tap.
 */
export interface Frame {
  bitmap: CanvasImageSource & { close(): void };
  sx: number;
  sy: number;
  sw: number;
  sh: number;
}

/** One manual Interact gesture step. Coordinates are absolute screen px on the Studio host. */
export interface InputCmd {
  cmd: "input";
  kind: "tap" | "down" | "move" | "up" | "scroll";
  x: number;
  y: number;
  button?: number;
  amount?: number;
}

/**
 * Anything the client can send. Run control and the Interact arm/disarm are simple flag commands; gestures
 * carry coordinates. Interact starts disarmed on every new connection — the server enforces that too, so a
 * passive viewer can never poke the game.
 */
export type ControlCmd =
  | { cmd: "start" | "stop" | "pause" | "resume"; run?: string }
  | SelectCmd
  /** Whether this phone is showing every run at once; the host sends `thumb` messages only while it is. */
  | { cmd: "overview"; on: boolean }
  /** Whether this phone shows its live screen; off, the host keeps it connected and sends it no picture. */
  | { cmd: "watch"; on: boolean }
  | { cmd: "interact"; on: boolean; run?: string }
  | HelloCmd
  | AnswerCmd
  | BotCmd
  | PickerCmd
  | InputCmd
  | KeyCmd
  | TextCmd;

/**
 * This phone picking, for itself alone, which listed run it is shown. No `run`: the host's default (the run its open
 * project holds, else the first listed).
 */
export interface SelectCmd {
  cmd: "select";
  run?: string;
}

/** This phone answering an open question of a `status` message; taken once, whichever client answers first. */
export interface AnswerCmd {
  cmd: "answer";
  ask: number;
  value: string;
}

/**
 * This phone setting up or starting a bot of the PC, running or not; the host answers this phone alone. `bot` is an id
 * of its `bots` message, `param` a key of its `params` message. A `set` with no `value` puts the author's value back.
 */
export type BotCmd =
  | { cmd: "bots" }
  | { cmd: "params" | "start-bot"; bot: string }
  | { cmd: "set"; bot: string; param: string; value?: string };

/**
 * A parameter of kind "picker" opened in its own editor, drawn by the PC on a page of this phone's size, and what the
 * user does there; one is open at a time. `x` and `y` are in the page's points, `field` and `picture` numbers the PC
 * gave. `phone` names this page of the app across its sockets. `done`: the bot's page was left too.
 */
export type PickerCmd =
  | {
    cmd: "open-picker"; bot: string; param: string; width: number; height: number; scale: number; dark: boolean;
    phone: string;
  }
  | { cmd: "finger"; do: "down" | "move" | "up" | "cancel"; x: number; y: number }
  | { cmd: "typed"; field: number; text: string }
  | { cmd: "picker-back" }
  | { cmd: "seen-picture"; picture: number }
  | { cmd: "close-picker"; done?: boolean };

/** One bot of the PC. `id` is the host's own and means nothing to the phone but to send it back. */
export interface BotEntry {
  id: string;
  name: string;
}

/**
 * One parameter of a bot. `kind` is "text", "whole", "number", "yes-no", "choice", "secret", "picker" (its own editor,
 * drawn by the PC) or "pc-only", and any other is set on the PC only. `value` is what a person would type for it, null
 * when no control can show it; `words` then says it, null when a few words cannot, missing from an older PC. `java` is
 * how the bot has it, "" for a secret, and never shown. `changed`: this PC keeps another value than the author's.
 */
export interface BotParam {
  key: string;
  group: string;
  name: string;
  description: string;
  kind: string;
  choices: string[];
  value: string | null;
  words?: string | null;
  java: string;
  changed: boolean;
}

/** One fact of a card: a name and what it says. */
export interface CardFact {
  name: string;
  value: string;
}

/** A card's picture: base64 bytes, `image/png` or `image/jpeg`, and its caption ("" for none). */
export interface CardPicture {
  data: string;
  mime: string;
  caption: string;
}

/**
 * How one plugin of the bot says its run goes: a headline, a progress (`total` 0 for none), facts, its first picture
 * and whether the run waits on you (the card's amber state).
 */
export interface StatusCard {
  plugin: string;
  headline: string;
  done: number;
  total: number;
  facts: CardFact[];
  picture: CardPicture | null;
  waits: boolean;
}

/**
 * The run's open question. `kind` is "text", "number", "whole", "yes-no" or "choice"; any other is asked as text.
 */
export interface RunAsk {
  id: number;
  kind: string;
  prompt: string;
  choices: string[];
}

/** A run's status (`{"type":"status",…}`): its cards and its question. No cards and no ask: nothing to show. */
export interface RunStatusInfo {
  cards: StatusCard[];
  ask: RunAsk | null;
}

/** One live run of the host's list. `id` is the host's own and means nothing to the phone but to send it back. */
export interface RunEntry {
  id: string;
  bot: string;
  /** Which instance of the bot; "" or absent when the host has no name to give. */
  instance?: string;
  state: RunState;
  startedMillis: number;
}

/**
 * One key press, by the SDK's `Key` constant name (`ENTER`, `ESCAPE`, `UP`…). No coordinates: it goes to
 * whatever has focus, which on the host's own desktop the server allows only while that is the bot's window.
 */
export interface KeyCmd {
  cmd: "input";
  kind: "key";
  key: string;
}

/** Text typed from the phone's keyboard. The host drops control characters and caps its length. */
export interface TextCmd {
  cmd: "input";
  kind: "text";
  text: string;
}

/**
 * What this client can decode. Sent on connect, and *again* with an empty `accept` if the decoder later turns
 * out not to work — a WebView can advertise `VideoDecoder` and still refuse the stream, and telling the server
 * to stop sending H.264 is the only recovery that ends with a picture on screen.
 *
 * Saying nothing at all is a valid client: Studio serves JPEG to anyone who never says hello, which is every
 * build of this app that predates the video path.
 */
export interface HelloCmd {
  cmd: "hello";
  accept: "h264"[];
}

/** A running H.264 stream, as announced by `{"type":"video",…}`. A null codec ends one. */
export interface VideoStreamInfo {
  codec: string;
  sx: number;
  sy: number;
  sw: number;
  sh: number;
}

/** `rejected`: the host refuses the token. `invalid`: no socket can be opened to the address. Both are final. */
export type ConnStatus = "connecting" | "connected" | "reconnecting" | "rejected" | "invalid" | "closed";

/**
 * The letterbox transform the canvas is currently drawing with. Inverting it is what turns a touch on the
 * video into the absolute screen coordinate an Interact gesture needs, so the renderer publishes it rather
 * than each consumer re-deriving the fit maths.
 */
export interface ViewTransform {
  /** Canvas-space offset of the drawn image's top-left, in device pixels. */
  ox: number;
  oy: number;
  /** Scale from surface px to canvas device px. */
  s: number;
  /** Absolute screen origin the drawn image's (0,0) maps to. */
  sx: number;
  sy: number;
}

/** Where to reach a Studio PilotServer. */
export interface Endpoint {
  host: string;
  port: number;
  token: string;
  secure: boolean;
  /**
   * Set when the phone reaches the PC through the relay (host and port are then the relay's). {@code key} is the
   * end-to-end key from the pairing link, 43 chars of base64url; it is a secret and is kept only here, with the
   * token, never logged and never put in a URL.
   */
  relay?: { pcId: string; key: string };
}
