import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { BINARY, CLOSE, RelayCrypto, TEXT, type Opened } from "./relayCrypto";
import {
  BUSY, MAX_QUEUED_BYTES, NOT_CONFIRMED, OFFLINE, PAIRING_CHANGED, RELAY_NOTES, RelaySocket, TAMPERED, parseRelayMessage,
  setDeviceFrameSource, writeRelayMessage,
} from "./relaySocket";
import type { Endpoint } from "./types";

/**
 * The phone's relay socket, against an in-test relay that pipes to a "PC" built from the same crypto with the
 * pc-side keys: what core's `PhoneBridge` does, frame for frame. No mocking framework; the relay's socket is a
 * real object whose events the test raises by hand.
 */

const GOLDEN_PATH = join(process.cwd(), "src", "relay-golden.json");
/** The digest of botmaker-relay's `src/test/resources/relay-messages-golden.json`. Update both together. */
const GOLDEN_SHA256 = "456306f59ab812d7963215bf2835b3c40f5bfa1397c0dc9d72153a01ce7c18e5";

/** Bytes 0x00..0x1f, base64url without padding. */
const KEY = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8";
const KEY_BYTES = Uint8Array.from({ length: 32 }, (_, i) => i);
const PC_ID = "mfrggzdfmztwq2lknnwg23tpob";
const TOKEN = 'a b+c"q';
const ENDPOINT: Endpoint = {
  host: "pilot.botmakerhub.com", port: 443, token: TOKEN, secure: true, relay: { pcId: PC_ID, key: KEY },
};

const enc = new TextEncoder();
const dec = new TextDecoder();
const b64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const unb64url = (s: string) => Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));

/** The relay's end of the phone's socket: a stand-in for `WebSocket`, driven by the test. */
class RelayEnd {
  static instances: RelayEnd[] = [];
  readyState = 0;
  binaryType = "blob";
  /** What the phone sent: strings as they were, binary as bytes. */
  sent: (string | Uint8Array)[] = [];
  closedBy: { code: number; reason: string } | null = null;
  onopen: (() => void) | null = null;
  onclose: ((ev: { code: number; reason: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  bufferedAmount = 0;

  constructor(readonly url: string) {
    RelayEnd.instances.push(this);
  }

  send(data: string | ArrayBuffer | ArrayBufferView) {
    if (this.readyState !== 1) throw new Error("not open");
    if (typeof data === "string") this.sent.push(data);
    else if (data instanceof ArrayBuffer) this.sent.push(new Uint8Array(data.slice(0)));
    else this.sent.push(new Uint8Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength)));
  }

  close(code = 1000, reason = "") {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.closedBy = { code, reason };
    this.onclose?.({ code, reason });
  }

  /* Test-side drivers. */
  open() {
    this.readyState = 1;
    this.onopen?.();
  }
  text(message: string) {
    this.onmessage?.({ data: message });
  }
  binary(bytes: Uint8Array) {
    this.onmessage?.({ data: bytes.slice().buffer });
  }
  /** The relay closes the phone's socket. */
  drop(code: number, reason: string) {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.onclose?.({ code, reason });
  }
  binaries(): Uint8Array[] {
    return this.sent.filter((s): s is Uint8Array => typeof s !== "string");
  }
}

/** The PC behind the relay, as core's PhoneBridge: its hello, the pc-side keys, the token from the first frame. */
class FakePc {
  readonly salt = crypto.getRandomValues(new Uint8Array(16));
  crypto: RelayCrypto | null = null;
  /** Phone frames opened so far, in order. */
  readonly got: Opened[] = [];
  private read = 0;

  constructor(readonly relay: RelayEnd, readonly key = KEY_BYTES) {}

  /** Reads the phone's hello off the relay and answers with its own. */
  async hello() {
    const hello = JSON.parse(this.relay.sent.find((s): s is string => typeof s === "string")!);
    this.crypto = await RelayCrypto.pcSide(this.key, unb64url(hello.salt), this.salt);
    this.relay.text(JSON.stringify({ type: "hello", v: 1, salt: b64url(this.salt) }));
  }

  /** Opens every phone frame not yet read. */
  async receive(): Promise<Opened[]> {
    const frames = this.relay.binaries();
    const fresh: Opened[] = [];
    for (; this.read < frames.length; this.read++) fresh.push(await this.crypto!.open(frames[this.read]));
    this.got.push(...fresh);
    return fresh;
  }

  async seal(kind: number, payload: Uint8Array): Promise<Uint8Array> {
    return this.crypto!.seal(kind, payload);
  }

  async send(kind: number, payload: Uint8Array) {
    this.relay.binary(await this.seal(kind, payload));
  }
}

/** Waits for `cond`, letting Web Crypto's promises run. */
async function until(cond: () => boolean, what = "condition") {
  for (let i = 0; i < 500; i++) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 0));
  }
  throw new Error(`timed out waiting for ${what}`);
}

/** A phone socket, its relay end, and the PC behind it, with the hello exchanged and the token frame read. */
async function paired(opts: { pairedFirst?: boolean; statusOnly?: boolean } = {}) {
  const phone = new RelaySocket(ENDPOINT, opts.statusOnly);
  phone.binaryType = "arraybuffer";
  const events: string[] = [];
  const messages: unknown[] = [];
  const closes: { code: number; reason: string }[] = [];
  phone.onopen = () => events.push("open");
  phone.onmessage = (ev) => {
    events.push("message");
    messages.push(ev.data);
  };
  phone.onclose = (ev) => {
    events.push("close");
    closes.push({ code: ev.code, reason: ev.reason });
  };
  const relay = RelayEnd.instances[RelayEnd.instances.length - 1];
  relay.open();
  const pc = new FakePc(relay);
  await pc.hello();
  await until(() => relay.binaries().length === 1, "the token frame");
  await pc.receive();
  if (opts.pairedFirst !== false) {
    relay.text(writeRelayMessage("paired"));
    await until(() => phone.readyState === 1, "open");
  }
  return { phone, relay, pc, events, messages, closes };
}

let logs: unknown[][] = [];

beforeEach(() => {
  RelayEnd.instances = [];
  vi.stubGlobal("WebSocket", RelayEnd);
  logs = [];
  for (const level of ["log", "info", "warn", "error", "debug"] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void logs.push(args));
  }
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  // Nothing here may ever print the token, the key, or a frame's content.
  const printed = JSON.stringify(logs);
  expect(printed).not.toContain(KEY);
  expect(printed).not.toContain("a b+c");
});

describe("relayMessagesGoldenParses", () => {
  const golden = JSON.parse(readFileSync(GOLDEN_PATH, "utf8")) as {
    messages: { name: string; json: string }[];
    rejected: string[];
  };

  test("relay-golden.json is the relay's copy, byte for byte", () => {
    const digest = createHash("sha256").update(readFileSync(GOLDEN_PATH)).digest("hex");
    expect(
      digest,
      "relay-golden.json changed. botmaker-relay's relay-messages-golden.json is the source — update both "
        + "and this digest together.",
    ).toBe(GOLDEN_SHA256);
  });

  test("every message parses to its type, and writes back to the same text", () => {
    expect(golden.messages.length).toBeGreaterThan(0);
    for (const { name, json } of golden.messages) {
      const msg = parseRelayMessage(json);
      expect(msg, name).not.toBeNull();
      expect(name.startsWith(msg!.type), name).toBe(true);
      const field = msg!.connId ?? msg!.token ?? msg!.salt ?? msg!.of;
      expect(writeRelayMessage(msg!.type, field), name).toBe(json);
    }
  });

  test("every rejected text parses to nothing", () => {
    expect(golden.rejected.length).toBeGreaterThan(0);
    for (const json of golden.rejected) expect(parseRelayMessage(json), json).toBeNull();
  });
});

describe("the handshake", () => {
  test("dials the relay's phone path with no token or key in the URL", () => {
    new RelaySocket(ENDPOINT);
    const url = RelayEnd.instances[0].url;
    expect(url).toBe(`wss://pilot.botmakerhub.com/relay/phone/${PC_ID}`);
    expect(url).not.toContain(KEY);
    expect(url).not.toContain("token");
  });

  test("sends one hello with a fresh 16-byte salt, then the token as the first sealed frame, nothing else", async () => {
    const { relay, pc } = await paired({ pairedFirst: false });
    const hellos = relay.sent.filter((s) => typeof s === "string") as string[];
    expect(hellos).toHaveLength(1);
    expect(hellos[0]).toMatch(/^\{"type":"hello","v":1,"salt":"[A-Za-z0-9_-]{22}"\}$/);
    expect(relay.sent[0]).toBe(hellos[0]);
    expect(pc.got).toHaveLength(1);
    expect(pc.got[0].kind).toBe(TEXT);
    expect(JSON.parse(dec.decode(pc.got[0].payload))).toEqual({ token: TOKEN });
  });

  test("the account home requests status only in the first encrypted frame", async () => {
    const { pc } = await paired({ statusOnly: true });
    expect(JSON.parse(dec.decode(pc.got[0].payload))).toEqual({ token: TOKEN, statusOnly: true });
  });

  test("a page with no Web Crypto (not a secure context) cannot make one: it throws before dialling", () => {
    vi.stubGlobal("crypto", { getRandomValues: (a: Uint8Array) => a });
    expect(() => new RelaySocket(ENDPOINT)).toThrow();
    expect(RelayEnd.instances).toHaveLength(0);
  });

  test("two sockets use two salts", () => {
    new RelaySocket(ENDPOINT).onopen = null;
    new RelaySocket(ENDPOINT).onopen = null;
    RelayEnd.instances.forEach((r) => r.open());
    expect(RelayEnd.instances[0].sent[0]).not.toBe(RelayEnd.instances[1].sent[0]);
  });

  test("stays CONNECTING until the relay says paired, and refuses an app frame meanwhile", async () => {
    const { phone, relay, events } = await paired({ pairedFirst: false });
    expect(phone.readyState).toBe(0);
    expect(events).toEqual([]);
    expect(() => phone.send("early")).toThrow();
    expect(relay.binaries()).toHaveLength(1);
    relay.text(writeRelayMessage("paired"));
    await until(() => phone.readyState === 1);
    expect(events).toEqual(["open"]);
  });

  test("the PC's first frame before paired opens the socket, then arrives; a later paired changes nothing", async () => {
    const { phone, relay, pc, events, messages } = await paired({ pairedFirst: false });
    await pc.send(TEXT, enc.encode('{"type":"state"}'));
    await until(() => messages.length === 1);
    expect(phone.readyState).toBe(1);
    relay.text(writeRelayMessage("paired"));
    await new Promise((r) => setTimeout(r, 5));
    expect(events).toEqual(["open", "message"]);
    expect(messages).toEqual(['{"type":"state"}']);
  });

  test("a frame before the PC's hello ends the socket", async () => {
    const phone = new RelaySocket(ENDPOINT);
    const closes: number[] = [];
    phone.onclose = (ev) => closes.push(ev.code);
    const relay = RelayEnd.instances[0];
    relay.open();
    relay.binary(new Uint8Array(40));
    await until(() => closes.length === 1);
    expect(relay.readyState).toBe(3);
    expect(phone.readyState).toBe(3);
  });
});

describe("the device frame (accounts)", () => {
  afterEach(() => setDeviceFrameSource(null));

  test("a signed-in phone sends its device frame right after the token, sealed, as text", async () => {
    const frame = '{"type":"device","deviceId":"d","publicKey":"p","idToken":"i"}';
    const asked: string[] = [];
    setDeviceFrameSource(async (pcId) => {
      asked.push(pcId);
      return frame;
    });
    const phone = new RelaySocket(ENDPOINT);
    const relay = RelayEnd.instances[0];
    relay.open();
    const pc = new FakePc(relay);
    await pc.hello();
    await until(() => relay.binaries().length === 2, "the token and device frames");
    const got = await pc.receive();
    expect(JSON.parse(dec.decode(got[0].payload))).toEqual({ token: TOKEN });
    expect(got[1].kind).toBe(TEXT);
    expect(dec.decode(got[1].payload)).toBe(frame);
    expect(asked).toEqual([PC_ID]); // the source decides by the pipe's PC (only the account's own PCs get it)
    phone.close();
  });

  test("no frame when the source has none (not signed in, or no device yet)", async () => {
    setDeviceFrameSource(async () => null);
    const { pc } = await paired({ pairedFirst: false });
    await new Promise((r) => setTimeout(r, 10));
    await pc.receive();
    expect(pc.got).toHaveLength(1);
  });
});

describe("frames both ways", () => {
  test("sealedTextArrivesAsString", async () => {
    const { pc, messages } = await paired();
    await pc.send(TEXT, enc.encode('{"type":"ping","é":1}'));
    await until(() => messages.length === 1);
    expect(messages[0]).toBe('{"type":"ping","é":1}');
  });

  test("sealedBinaryArrivesAsArrayBuffer", async () => {
    const { pc, messages } = await paired();
    await pc.send(BINARY, new Uint8Array([0, 1, 2, 255]));
    await until(() => messages.length === 1);
    expect(messages[0]).toBeInstanceOf(ArrayBuffer);
    expect(Array.from(new Uint8Array(messages[0] as ArrayBuffer))).toEqual([0, 1, 2, 255]);
  });

  test("the app's text and binary reach the PC as kinds 0 and 1, in the order sent", async () => {
    const { phone, relay, pc } = await paired();
    phone.send('{"cmd":"hello"}');
    phone.send(new Uint8Array([9, 8, 7]).buffer);
    phone.send('{"cmd":"pause"}');
    await until(() => relay.binaries().length === 4);
    const got = await pc.receive();
    expect(got.map((o) => o.kind)).toEqual([TEXT, BINARY, TEXT]);
    expect(dec.decode(got[0].payload)).toBe('{"cmd":"hello"}');
    expect(Array.from(got[1].payload)).toEqual([9, 8, 7]);
    expect(dec.decode(got[2].payload)).toBe('{"cmd":"pause"}');
  });

  test("many frames each way keep their order", async () => {
    const { phone, relay, pc, messages } = await paired();
    for (let i = 0; i < 50; i++) phone.send(`{"n":${i}}`);
    const sealed: Uint8Array[] = [];
    for (let i = 0; i < 50; i++) sealed.push(await pc.seal(TEXT, enc.encode(`${i}`)));
    sealed.forEach((f) => relay.binary(f));
    await until(() => relay.binaries().length === 51 && messages.length === 50);
    expect((await pc.receive()).map((o) => JSON.parse(dec.decode(o.payload)).n)).toEqual([...Array(50).keys()]);
    expect(messages).toEqual([...Array(50).keys()].map(String));
  });
});

describe("closes", () => {
  test("a kind-2 frame from the PC is the PC server's close: its code and reason reach onclose", async () => {
    const { phone, relay, pc, closes } = await paired();
    await pc.send(CLOSE, enc.encode(JSON.stringify({ code: 1008, reason: "Disconnected on the computer" })));
    await until(() => closes.length === 1);
    expect(closes[0]).toEqual({ code: 1008, reason: "Disconnected on the computer" });
    expect(phone.readyState).toBe(3);
    expect(relay.readyState).toBe(3);
    // The relay's own close that follows is not a second event.
    relay.drop(1000, "The other end left");
    expect(closes).toHaveLength(1);
  });

  test("the relay's close right behind a kind-2 frame still being opened does not hide the PC's close", async () => {
    const { pc, relay, messages, closes } = await paired();
    relay.binary(await pc.seal(TEXT, enc.encode("last words")));
    relay.binary(await pc.seal(CLOSE, enc.encode(JSON.stringify({ code: 1008, reason: "Disconnected on the computer" }))));
    relay.drop(1000, "The other end left"); // before either frame is decrypted
    expect(closes).toEqual([]);
    await until(() => closes.length === 1);
    expect(messages).toEqual(["last words"]);
    expect(closes).toEqual([{ code: 1008, reason: "Disconnected on the computer" }]);
  });

  test("offlineShowsMessage", async () => {
    const phone = new RelaySocket(ENDPOINT);
    const closes: { code: number; reason: string }[] = [];
    phone.onclose = (ev) => closes.push({ code: ev.code, reason: ev.reason });
    const relay = RelayEnd.instances[0];
    relay.open();
    relay.text(writeRelayMessage("offline"));
    relay.drop(1000, "Offline");
    expect(closes).toEqual([{ code: 1000, reason: OFFLINE }]);
    expect(OFFLINE).toBe("This PC is offline.");
  });

  test("busy says the relay is busy", () => {
    const phone = new RelaySocket(ENDPOINT);
    const closes: { code: number; reason: string }[] = [];
    phone.onclose = (ev) => closes.push({ code: ev.code, reason: ev.reason });
    const relay = RelayEnd.instances[0];
    relay.open();
    relay.text(writeRelayMessage("busy"));
    relay.drop(1000, "Busy");
    expect(closes).toEqual([{ code: 1000, reason: BUSY }]);
    expect(BUSY).toBe("The relay is busy; try again later.");
  });

  test("refusedShowsPairingChanged", async () => {
    const { phone, relay, closes } = await paired({ pairedFirst: false });
    relay.drop(1008, "The PC refused");
    expect(closes).toEqual([{ code: 1008, reason: PAIRING_CHANGED }]);
    expect(PAIRING_CHANGED).toBe("The pairing changed: scan the code again.");
    expect(phone.readyState).toBe(3);
  });

  test("only (1008, The PC refused) means the pairing changed: another 1008 is passed on as it came", () => {
    const phone = new RelaySocket(ENDPOINT);
    const closes: { code: number; reason: string }[] = [];
    phone.onclose = (ev) => closes.push({ code: ev.code, reason: ev.reason });
    RelayEnd.instances[0].open();
    RelayEnd.instances[0].drop(1008, "One hello per end");
    expect(closes).toEqual([{ code: 1008, reason: "One hello per end" }]);
  });

  test("a plain 1000 'The other end left' with no kind-2 before it is an ordinary drop", async () => {
    const { relay, closes } = await paired();
    relay.drop(1000, "The other end left");
    expect(closes).toEqual([{ code: 1000, reason: "The other end left" }]);
  });

  test("a tampered frame closes the socket with a fixed reason, and later frames are not read", async () => {
    const { phone, relay, pc, messages, closes } = await paired();
    const good = await pc.seal(TEXT, enc.encode("secret payload"));
    const bad = good.slice();
    bad[2] ^= 0x40;
    relay.binary(bad);
    await until(() => closes.length === 1);
    expect(closes[0].reason).toBe(TAMPERED);
    expect(closes[0].code).not.toBe(1008); // a fresh socket, with fresh salts, may try again
    expect(relay.readyState).toBe(3);
    expect(phone.readyState).toBe(3);
    relay.binary(good);
    await new Promise((r) => setTimeout(r, 5));
    expect(messages).toEqual([]);
  });

  test("a replayed frame is refused like a tampered one", async () => {
    const { relay, pc, messages, closes } = await paired();
    const frame = await pc.seal(TEXT, enc.encode("once"));
    relay.binary(frame);
    relay.binary(frame);
    await until(() => closes.length === 1);
    expect(messages).toEqual(["once"]);
    expect(closes[0].reason).toBe(TAMPERED);
  });

  test("the app's close sends a kind-2 frame on an open pipe, then closes the relay socket", async () => {
    const { phone, relay, pc, closes } = await paired();
    phone.send('{"cmd":"last"}');
    phone.close();
    expect(phone.readyState).toBe(2);
    await until(() => relay.readyState === 3, "the relay socket closed");
    const got = await pc.receive();
    expect(got.map((o) => o.kind)).toEqual([TEXT, CLOSE]);
    expect(JSON.parse(dec.decode(got[1].payload))).toMatchObject({ code: 1000 });
    expect(closes).toHaveLength(1);
    expect(phone.readyState).toBe(3);
    // A send after close goes nowhere.
    phone.send("late");
    await new Promise((r) => setTimeout(r, 5));
    expect(relay.binaries()).toHaveLength(3);
  });

  test("the app's close before the pipe is open just closes the relay socket", () => {
    const phone = new RelaySocket(ENDPOINT);
    const closes: number[] = [];
    phone.onclose = (ev) => closes.push(ev.code);
    RelayEnd.instances[0].open();
    phone.close();
    expect(RelayEnd.instances[0].readyState).toBe(3);
    expect(RelayEnd.instances[0].binaries()).toHaveLength(0);
    expect(closes).toHaveLength(1);
  });

  test("an error on the relay socket is passed on", () => {
    const phone = new RelaySocket(ENDPOINT);
    let errors = 0;
    phone.onerror = () => errors++;
    RelayEnd.instances[0].onerror?.();
    expect(errors).toBe(1);
  });

  test("every note a close can carry is one the app knows", () => {
    expect(RELAY_NOTES).toEqual([OFFLINE, BUSY, PAIRING_CHANGED, TAMPERED, NOT_CONFIRMED]);
  });
});

describe("backpressure", () => {
  test("more than the cap waiting to be sent closes the socket instead of buffering without bound", async () => {
    const { phone, relay, closes } = await paired();
    relay.bufferedAmount = MAX_QUEUED_BYTES;
    phone.send("x".repeat(1024));
    await until(() => closes.length === 1);
    expect(closes[0].code).toBe(1009);
    expect(relay.readyState).toBe(3);
  });

  test("more ciphertext waiting to be opened than the cap closes the socket", async () => {
    const { relay, closes } = await paired();
    const big = new Uint8Array(4 * 1024 * 1024);
    for (let i = 0; i < 5; i++) relay.binary(big); // 20 MiB arrive before the first is opened
    await until(() => closes.length === 1);
    expect(closes[0].code).toBe(1009);
    expect(relay.readyState).toBe(3);
  });

  test("a message bigger than the relay takes is refused the same way", async () => {
    const { phone, closes } = await paired();
    phone.send(new Uint8Array(4 * 1024 * 1024).buffer);
    await until(() => closes.length === 1);
    expect(closes[0].code).toBe(1009);
  });
});

describe("registerPush", () => {
  const FCM = "fcm:token_1-2";
  const clear = (relay: RelayEnd) => relay.sent.filter((s): s is string => typeof s === "string");

  test("registersAfterPaired: held until the relay says paired, then sent as clear control text", async () => {
    const { phone, relay } = await paired({ pairedFirst: false });
    phone.registerPush(FCM);
    await new Promise((r) => setTimeout(r, 5));
    expect(clear(relay)).toHaveLength(1); // only the hello
    relay.text(writeRelayMessage("paired"));
    await until(() => clear(relay).length === 2, "the register-push text");
    expect(clear(relay)[1]).toBe(`{"type":"register-push","v":1,"token":"${FCM}"}`);
    expect(parseRelayMessage(clear(relay)[1])).toEqual({ type: "register-push", token: FCM });
  });

  test("a socket already paired sends it at once, and never through the encrypted channel", async () => {
    const { phone, relay, pc } = await paired();
    const frames = relay.binaries().length;
    phone.registerPush(FCM);
    expect(clear(relay)[1]).toBe(`{"type":"register-push","v":1,"token":"${FCM}"}`);
    await new Promise((r) => setTimeout(r, 5));
    expect(relay.binaries()).toHaveLength(frames); // no sealed frame carries it
    expect(await pc.receive()).toEqual([]);
  });

  test("a PC frame arriving first does not release it: the relay accepts a token only after its own paired", async () => {
    const { phone, relay, pc, messages } = await paired({ pairedFirst: false });
    phone.registerPush(FCM);
    await pc.send(TEXT, enc.encode('{"type":"state"}'));
    await until(() => messages.length === 1);
    expect(phone.readyState).toBe(1);
    expect(clear(relay)).toHaveLength(1);
    relay.text(writeRelayMessage("paired"));
    await until(() => clear(relay).length === 2);
  });

  test("a token over 4096 characters, or empty, is never sent", async () => {
    const { phone, relay } = await paired();
    phone.registerPush("x".repeat(4097));
    phone.registerPush("");
    expect(clear(relay)).toHaveLength(1);
    phone.registerPush("x".repeat(4096));
    expect(clear(relay)).toHaveLength(2);
  });

  test("nothing is sent on a closed socket", async () => {
    const { phone, relay } = await paired();
    relay.drop(1006, "");
    phone.registerPush(FCM);
    expect(clear(relay)).toHaveLength(1);
  });

  test("unregisterPush is clear control text held for paired, after a register given before it, in order", async () => {
    const { phone, relay } = await paired({ pairedFirst: false });
    let pairedEvents = 0;
    phone.onrelaypaired = () => pairedEvents++;
    phone.registerPush(FCM);
    phone.unregisterPush(FCM);
    expect(clear(relay)).toHaveLength(1);
    relay.text(writeRelayMessage("paired"));
    relay.text(writeRelayMessage("paired")); // a second paired raises nothing more
    await until(() => clear(relay).length === 3, "both push texts");
    expect(clear(relay).slice(1)).toEqual([
      `{"type":"register-push","v":1,"token":"${FCM}"}`,
      `{"type":"unregister-push","v":1,"token":"${FCM}"}`,
    ]);
    expect(parseRelayMessage(clear(relay)[2])).toEqual({ type: "unregister-push", token: FCM });
    expect(pairedEvents).toBe(1);
  });

  test("the relay's push-ack and push-nack reach onpushanswer, in order; a bad one is ignored", async () => {
    const { phone, relay } = await paired({ pairedFirst: false });
    const answers: [string, boolean][] = [];
    phone.onpushanswer = (of, stored) => answers.push([of, stored]);
    relay.text(writeRelayMessage("push-ack", "register-push"));
    relay.text(writeRelayMessage("push-nack", "unregister-push"));
    relay.text('{"type":"push-ack","v":1}');
    expect(answers).toEqual([["register-push", true], ["unregister-push", false]]);
  });
});

describe("the relay's pairing deadline", () => {
  test("(1008, Not paired in time) is an ordinary drop the app retries, with its own note", () => {
    const phone = new RelaySocket(ENDPOINT);
    const closes: { code: number; reason: string }[] = [];
    phone.onclose = (ev) => closes.push({ code: ev.code, reason: ev.reason });
    RelayEnd.instances[0].open();
    RelayEnd.instances[0].drop(1008, "Not paired in time");
    expect(closes).toEqual([{ code: 1000, reason: NOT_CONFIRMED }]);
    expect(RELAY_NOTES).toContain(NOT_CONFIRMED);
  });
});
