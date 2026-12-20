import { wsUrl } from "./config";
import { BINARY, CLOSE, RelayCrypto, TEXT, type Opened } from "./relayCrypto";
import type { Endpoint } from "./types";

/*
 * The phone's socket to a PC through the BotMaker relay, end-to-end encrypted. The relay is a blind pipe: it reads
 * its own text messages and copies binary frames, which are ciphertext only the PC and this phone can open.
 *
 * On the wire (botmaker-core's PhoneBridge is the other end):
 *  1. The phone dials `wss://<relay>/relay/phone/<pcId>` and sends `{"type":"hello","v":1,"salt":"<16 bytes>"}`.
 *  2. The PC's hello comes back the same way; both derive the keys (relayCrypto.ts).
 *  3. The phone's first sealed frame is kind 0 `{"token":"<t>"}` (ruling R14). No app frame goes before it. A
 *     signed-in phone with a device then sends kind 0 `{"type":"device",…}` (setDeviceFrameSource), the bridge's own.
 *  4. The PC opens its local Pilot socket with that token. When the server speaks, the relay sends `paired` and the
 *     server's first message arrives sealed, in either order: whichever comes first opens this socket.
 *  5. From then on a kind-0 frame is a text message, kind 1 a binary one, and kind 2 the PC server's close (R15).
 *
 * The app sees the subset of `WebSocket` usePilot uses, with the same readyState values and events.
 */

/** What the phone shows when the relay says the PC is not connected. */
export const OFFLINE = "This PC is offline.";
/** What the phone shows when the relay is at a cap. */
export const BUSY = "The relay is busy; try again later.";
/** What the phone shows when the PC refused it (wrong token or key, or a token reset): only a new scan helps. */
export const PAIRING_CHANGED = "The pairing changed: scan the code again.";
/** A frame that did not decrypt: tampered with, replayed or reordered on the way. Fixed text; no detail. */
export const TAMPERED = "A message from the PC could not be decrypted.";
/** What the phone shows when the PC took its frames but never confirmed it in time: worth another try. */
export const NOT_CONFIRMED = "The PC did not answer in time; trying again.";
/** The close reasons this socket makes itself that a person should read. */
export const RELAY_NOTES: readonly string[] = [OFFLINE, BUSY, PAIRING_CHANGED, TAMPERED, NOT_CONFIRMED];

/**
 * The most the app may have waiting to be sealed and sent, the browser's own send buffer included, in bytes.
 * Phone-to-PC traffic is small JSON commands; a megabyte waiting means the link is stuck, and buffering more would
 * only grow memory, so the socket closes (1009) and the app's normal retry opens a fresh one. It also bounds one
 * message, well under the relay's 4 MiB frame cap.
 */
export const MAX_QUEUED_BYTES = 1024 * 1024;
/**
 * The most received ciphertext waiting to be decrypted, in bytes: four of the relay's largest frames. Decryption
 * keeps up with any real stream; past this the socket closes (1009) rather than hold frames without bound.
 */
export const MAX_INBOUND_BYTES = 16 * 1024 * 1024;

/** The relay closes a phone the PC refused with this code and reason (botmaker-relay Pairings.refused). */
const REFUSED_CODE = 1008;
const REFUSED_REASON = "The PC refused";
/**
 * The relay closes a phone the PC held but never confirmed with 1008 and this reason (botmaker-relay
 * Pairings.NOT_PAIRED). The PC was slow or stuck, not the pairing wrong: shown as an ordinary drop, so the app retries.
 */
const NOT_PAIRED_REASON = "Not paired in time";
const PROTOCOL_ERROR = 1002;
const TOO_BIG = 1009;
const INTERNAL_ERROR = 1011;
/** The longest FCM token the relay keeps (botmaker-relay Pairings.MAX_PUSH_TOKEN); a longer one is dropped there. */
const MAX_PUSH_TOKEN = 4096;
const TOO_MUCH = "Too much waiting to be sent or read.";
/** The relay socket's readyState values (a WebSocket's), spelled out so no static of the class is needed. */
const WS_CONNECTING = 0;
const WS_OPEN = 1;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** A relay text message: `{"type":…,"v":1,…}`, as botmaker-relay's RelayMessage reads them. */
export interface RelayMessage {
  type: string;
  connId?: string;
  token?: string;
  salt?: string;
  of?: string;
}

/** The field each message type carries, if any. */
const FIELDS: Record<string, "connId" | "token" | "salt" | "of" | null> = {
  incoming: "connId", replaced: null, paired: "connId", refused: "connId", wake: null, "forget-push": null,
  offline: null, busy: null, "register-push": "token", "unregister-push": "token", hello: "salt",
  "push-ack": "of", "push-nack": "of",
};

/** Reads one relay message; null for anything that is not a valid version-1 message (as the relay's own parse). */
export function parseRelayMessage(text: string): RelayMessage | null {
  let node: unknown;
  try {
    node = JSON.parse(text);
  } catch {
    return null;
  }
  if (typeof node !== "object" || node === null || Array.isArray(node)) return null;
  const o = node as Record<string, unknown>;
  if (o.v !== 1 || typeof o.type !== "string" || !(o.type in FIELDS)) return null;
  const type = o.type;
  const field = FIELDS[type];
  if (field === null) return { type };
  const value = o[field];
  if (type === "paired") {
    // Optional (the relay's paired to a phone has none), but a string when present.
    if (value === undefined) return { type };
    return typeof value === "string" ? { type, connId: value } : null;
  }
  if (typeof value !== "string" || value === "") return null;
  if (field === "salt" && !isSalt(value)) return null;
  return { type, [field]: value };
}

/** The JSON text of a relay message: `type`, `v`, then its field when it has one, as the relay writes them. */
export function writeRelayMessage(type: string, value?: string): string {
  const field = FIELDS[type];
  const out: Record<string, unknown> = { type, v: 1 };
  if (field && value) out[field] = value;
  return JSON.stringify(out);
}

/** 16 bytes as base64url without padding: 22 characters of the URL-safe alphabet. */
function isSalt(salt: string): boolean {
  return /^[A-Za-z0-9_-]{22}$/.test(salt) && fromBase64Url(salt).length === 16;
}

function fromBase64Url(s: string): Uint8Array {
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (s.length % 4)) % 4);
  return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
}

function toBase64Url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/**
 * The signed-in phone's `device` text frame for the pipe to `pcId` (accountSocket.deviceFrame), or null when that PC
 * gets none. The frame carries a Firebase ID token, a bearer credential for the account: only the account's own PCs
 * may get it, never a PC someone else owns that this phone paired with by QR. Set by the account socket once its
 * device is proved; null by default.
 */
export type DeviceFrameSource = (pcId: string) => Promise<string | null>;
let deviceFrames: DeviceFrameSource | null = null;

/**
 * Sets where each relay pipe gets the `device` frame it sends after the token (botmaker-core PhoneBridge reads it:
 * the PC records this phone's device key, and tells the relay if this account owns the PC). Null stops it.
 */
export function setDeviceFrameSource(source: DeviceFrameSource | null): void {
  deviceFrames = source;
}

export function deviceFrameSource(): DeviceFrameSource | null {
  return deviceFrames;
}

/** The close event this socket raises: what usePilot reads of a WebSocket's. */
export interface RelayCloseEvent {
  code: number;
  reason: string;
  wasClean: boolean;
}

export class RelaySocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;

  readyState = RelaySocket.CONNECTING;
  binaryType: BinaryType = "blob";
  onopen: (() => void) | null = null;
  onmessage: ((ev: { data: string | ArrayBuffer | Blob }) => void) | null = null;
  onclose: ((ev: RelayCloseEvent) => void) | null = null;
  onerror: (() => void) | null = null;

  private readonly ws: WebSocket;
  private readonly salt = crypto.getRandomValues(new Uint8Array(16));
  /** The relay key and the pairing token: secrets, never logged, never in a URL. */
  private readonly key: Uint8Array;
  private readonly token: string;
  /** The PC this pipe reaches. */
  private readonly pcId: string;
  /** Set by the PC's hello; every seal and open waits for it. */
  private keys: Promise<RelayCrypto> | null = null;
  private tokenSent = false;
  /** The relay said `paired`: only then does it accept a push token. A PC frame arriving first does not count. */
  private relayPaired = false;
  /** Push messages (`register-push`, `unregister-push`) waiting for `paired`, in order. */
  private pushQueue: string[] = [];
  /** Raised once, when the relay says `paired`: from then on push messages go out at once. */
  onrelaypaired: (() => void) | null = null;
  /**
   * The relay's answer to a push change this socket sent, in the order sent: `of` names it (`register-push`,
   * `unregister-push`), `stored` is false on `push-nack` (relay busy, database down, or over the cap): try later.
   */
  onpushanswer: ((of: string, stored: boolean) => void) | null = null;
  /** What the relay said before it closed: `offline` or `busy`. */
  private note: string | null = null;
  /** Bytes the app sent that are not yet on the socket. */
  private queued = 0;
  /** Received frames not yet opened, and their bytes. */
  private inboundFrames = 0;
  private inboundBytes = 0;
  /** The send and receive chains: one frame at a time, in order, each direction. */
  private out: Promise<void> = Promise.resolve();
  private in: Promise<void> = Promise.resolve();
  /** onclose was raised: nothing more is heard or said. */
  private done = false;

  constructor(endpoint: Endpoint, private readonly statusOnly = false) {
    if (!endpoint.relay) throw new TypeError("not a relay endpoint");
    // Web Crypto exists only in a secure context (https, or localhost): a page served over plain http on the LAN
    // cannot encrypt, and retrying would never change that. Thrown here, usePilot reports the address unusable.
    if (!globalThis.crypto?.subtle) throw new TypeError("this page cannot use Web Crypto");
    this.key = fromBase64Url(endpoint.relay.key);
    if (this.key.length !== 32) throw new TypeError("the relay key is not 32 bytes");
    this.token = endpoint.token;
    this.pcId = endpoint.relay.pcId;
    const ws = new WebSocket(wsUrl(endpoint));
    ws.binaryType = "arraybuffer";
    ws.onopen = () => ws.send(writeRelayMessage("hello", toBase64Url(this.salt)));
    ws.onmessage = (ev) => {
      if (typeof ev.data === "string") this.control(ev.data);
      else this.frame(ev.data as ArrayBuffer);
    };
    ws.onerror = () => this.onerror?.();
    ws.onclose = (ev) => this.relayClosed(ev.code, ev.reason);
    this.ws = ws;
  }

  /** Sends one app message, sealed: a string as kind 0, bytes as kind 1. Throws while still connecting, as a WebSocket. */
  send(data: string | ArrayBuffer | ArrayBufferView): void {
    if (this.readyState === RelaySocket.CONNECTING) throw new DOMException("still connecting", "InvalidStateError");
    if (this.readyState !== RelaySocket.OPEN) return;
    let kind: number;
    let payload: Uint8Array;
    if (typeof data === "string") {
      kind = TEXT;
      payload = encoder.encode(data);
    } else if (data instanceof ArrayBuffer) {
      kind = BINARY;
      payload = new Uint8Array(data.slice(0));
    } else {
      kind = BINARY;
      payload = new Uint8Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength));
    }
    if (this.queued + this.ws.bufferedAmount + payload.length > MAX_QUEUED_BYTES) {
      this.finish(TOO_BIG, TOO_MUCH);
      return;
    }
    this.enqueue(kind, payload);
  }

  /**
   * Gives the relay this phone's FCM token, to wake it when a run asks a question and no phone is connected. It goes
   * as the relay's own control text, in clear and outside the encryption (the relay reads it and never forwards it).
   * The relay takes a token only after its own `paired`, so one given earlier waits for it; a PC frame is no proof.
   * A token the relay would refuse (empty, over 4096 characters) is not sent. Never logged.
   */
  registerPush(token: string): void {
    this.queuePush("register-push", token);
  }

  /**
   * Asks the relay to stop waking this phone for this socket's PC (the person forgot the PC). Same rules as
   * {@link registerPush}: clear control text, held until `paired`, never logged.
   */
  unregisterPush(token: string): void {
    this.queuePush("unregister-push", token);
  }

  private queuePush(type: "register-push" | "unregister-push", token: string) {
    if (this.done || token === "" || token.length > MAX_PUSH_TOKEN) return;
    this.pushQueue.push(writeRelayMessage(type, token));
    this.sendPushQueue();
  }

  private sendPushQueue() {
    if (!this.relayPaired || this.done || this.ws.readyState !== WS_OPEN) return;
    const queued = this.pushQueue;
    this.pushQueue = [];
    for (const text of queued) this.ws.send(text);
  }

  /**
   * Closes the link. On an open pipe the PC first gets a kind-2 frame, after whatever is still queued, so it ends its
   * local socket at once; then the relay socket closes. onclose follows the relay socket's close, as a WebSocket's.
   */
  close(code = 1000, reason = ""): void {
    if (this.readyState === RelaySocket.CLOSING || this.readyState === RelaySocket.CLOSED) return;
    this.readyState = RelaySocket.CLOSING;
    if (this.tokenSent && this.ws.readyState === WS_OPEN) {
      this.enqueue(CLOSE, encoder.encode(JSON.stringify({ code, reason })));
      this.out = this.out.then(() => this.closeRelay());
    } else {
      this.closeRelay();
    }
  }

  /** A relay text message. */
  private control(text: string) {
    if (this.done) return;
    const msg = parseRelayMessage(text);
    if (!msg) return;
    if (msg.type === "hello" && msg.salt && !this.keys) {
      this.keys = RelayCrypto.phoneSide(this.key, this.salt, fromBase64Url(msg.salt));
      // Not awaited by anything else: a failure here fails the token seal below, which ends the socket.
      this.keys.catch(() => undefined);
      this.tokenSent = true;
      this.enqueue(TEXT, encoder.encode(JSON.stringify({ token: this.token, statusOnly: this.statusOnly || undefined })));
      this.sendDeviceFrame();
    } else if (msg.type === "paired") {
      // The PC took the token. A paired before the token went out is not believed: no app frame may precede it.
      if (this.tokenSent && !this.relayPaired) {
        this.relayPaired = true;
        this.markOpen();
        this.sendPushQueue();
        this.onrelaypaired?.();
      }
    } else if ((msg.type === "push-ack" || msg.type === "push-nack") && msg.of) {
      this.onpushanswer?.(msg.of, msg.type === "push-ack");
    } else if (msg.type === "offline") {
      this.note = OFFLINE;
    } else if (msg.type === "busy") {
      this.note = BUSY;
    }
  }

  /**
   * After the token, a signed-in phone's `device` frame, sealed as text like any other: the PC's bridge takes it for
   * itself and never passes it to the server. Nothing when there is no source or it has no frame; a failing source
   * (no ID token now) costs only the frame. Never logged.
   */
  private sendDeviceFrame() {
    const source = deviceFrames;
    if (!source) return;
    let pending: Promise<string | null>;
    try {
      pending = source(this.pcId);
    } catch {
      return;
    }
    pending.then(
      (frame) => {
        if (frame && !this.done && this.readyState !== RelaySocket.CLOSING) this.enqueue(TEXT, encoder.encode(frame));
      },
      () => undefined,
    );
  }

  /** A sealed frame from the PC: opened in arrival order, one at a time. */
  private frame(data: ArrayBuffer) {
    if (this.done) return;
    const keys = this.keys;
    if (!keys) {
      this.finish(PROTOCOL_ERROR, TAMPERED); // ciphertext before the PC's hello cannot be the PC's
      return;
    }
    const size = data.byteLength;
    if (this.inboundBytes + size > MAX_INBOUND_BYTES) {
      this.finish(TOO_BIG, TOO_MUCH);
      return;
    }
    this.inboundFrames++;
    this.inboundBytes += size;
    const sealed = new Uint8Array(data);
    this.in = this.in.then(async () => {
      let opened: Opened | null = null;
      try {
        if (!this.done) opened = await (await keys).open(sealed);
      } catch {
        this.finish(PROTOCOL_ERROR, TAMPERED);
      }
      this.inboundFrames--;
      this.inboundBytes -= size;
      if (opened && !this.done) this.deliver(opened);
    });
  }

  private deliver(opened: Opened) {
    if (opened.kind === CLOSE) {
      // The PC server closed its socket (R15): the app hears that close, exactly as over a direct socket.
      let code = 1000;
      let reason = "";
      try {
        const notice = JSON.parse(decoder.decode(opened.payload)) as { code?: unknown; reason?: unknown };
        if (Number.isInteger(notice.code)) code = notice.code as number;
        if (typeof notice.reason === "string") reason = notice.reason;
      } catch {
        // A close all the same; with no code, an ordinary one.
      }
      this.finish(code, reason);
      return;
    }
    this.markOpen();
    let data: string | ArrayBuffer | Blob;
    if (opened.kind === TEXT) data = decoder.decode(opened.payload);
    else if (this.binaryType === "blob") data = new Blob([opened.payload]);
    else data = opened.payload.buffer; // a fresh copy, exactly the payload
    this.onmessage?.({ data });
  }

  /** Seals and sends one frame after every frame before it. */
  private enqueue(kind: number, payload: Uint8Array) {
    this.queued += payload.length;
    this.out = this.out.then(async () => {
      try {
        const keys = this.keys;
        if (!keys || this.ws.readyState !== WS_OPEN) return;
        const frame = await (await keys).seal(kind, payload);
        if (this.ws.readyState === WS_OPEN) this.ws.send(frame);
      } catch {
        this.finish(INTERNAL_ERROR, "");
      } finally {
        this.queued -= payload.length;
      }
    });
  }

  private markOpen() {
    if (this.readyState !== RelaySocket.CONNECTING) return;
    this.readyState = RelaySocket.OPEN;
    this.onopen?.();
  }

  /** The relay socket closed: say why, once every frame that came before the close was heard. */
  private relayClosed(code: number, reason: string) {
    if (this.done) return;
    let why = reason;
    if (this.note) why = this.note;
    else if (code === REFUSED_CODE && reason === REFUSED_REASON) why = PAIRING_CHANGED;
    else if (code === REFUSED_CODE && reason === NOT_PAIRED_REASON) {
      code = 1000;
      why = NOT_CONFIRMED;
    }
    // A frame still being opened may be the PC's kind-2 close, which says more than the relay's close after it.
    if (this.inboundFrames === 0) this.finish(code, why);
    else this.in = this.in.then(() => this.finish(code, why));
  }

  private closeRelay() {
    const state = this.ws.readyState;
    if (state === WS_CONNECTING || state === WS_OPEN) this.ws.close(1000);
  }

  /** Raises onclose once, and lets go of the relay socket. */
  private finish(code: number, reason: string) {
    if (this.done) return;
    this.done = true;
    this.readyState = RelaySocket.CLOSED;
    this.closeRelay();
    this.onclose?.({ code, reason, wasClean: code === 1000 });
  }
}
