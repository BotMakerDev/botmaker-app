/**
 * The end-to-end encryption of one relay connection, between the phone and the PC; the relay only forwards bytes.
 * This is the phone's copy of botmaker-core's `RelayCrypto`, held to the same frames by `relay-crypto-golden.json`.
 *
 * Keys: HKDF-SHA256 with the relay key as input, `phoneSalt ‖ pcSalt` (16 + 16 bytes, both sent in the clear in the
 * two `hello` messages) as salt, and the info `botmaker-relay v1 phone->pc` or `… pc->phone`, 32 bytes out; one key
 * per direction.
 *
 * A frame is AES-256-GCM (128-bit tag, no AAD) of `kind ‖ payload`, sent as `ciphertext ‖ tag`. The nonce is not
 * sent: it is 4 zero bytes ‖ the 8-byte big-endian count of frames already sent in that direction (ruling R13). Both
 * sides count, so a replayed, dropped or reordered frame fails its tag. `kind` is 0 (text), 1 (binary) or 2 (close:
 * the UTF-8 JSON `{"code":<int>,"reason":"<text>"}` of the far socket's close, ruling R15).
 *
 * Web Crypto is asynchronous, and the counters are not allowed to race: every seal waits for the one before it, and
 * every open for the one before it, through one promise chain per direction. Any failure ends the instance: every
 * later call rejects, because the connection ends. The receive count advances only on success.
 *
 * Nothing here logs, and no error carries a key, a nonce or a payload.
 */

export const TEXT = 0;
export const BINARY = 1;
/** The end of the pipe, with the close code and reason of the socket behind it (R15). */
export const CLOSE = 2;

export const PHONE_TO_PC = new TextEncoder().encode("botmaker-relay v1 phone->pc");
export const PC_TO_PHONE = new TextEncoder().encode("botmaker-relay v1 pc->phone");

const KEY_BYTES = 32;
const SALT_BYTES = 16;
const TAG_BYTES = 16;
const NONCE_BYTES = 12;
/** The counts stop here: never reached in practice, but defined. Core stops at 2^63 - 1. */
const LIMIT = Number.MAX_SAFE_INTEGER;

/** What `open` gives back: the kind byte and the payload after it. */
export interface Opened {
  kind: number;
  /** A fresh copy: its buffer holds exactly the payload. */
  payload: Uint8Array<ArrayBuffer>;
}

/** A frame that cannot be sealed or opened. Its message is fixed text, never secret. */
export class RelayCryptoError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RelayCryptoError";
  }
}

/** A copy on a fresh `ArrayBuffer`, which is what Web Crypto's typings want. */
function bytes(from: Uint8Array): Uint8Array<ArrayBuffer> {
  return new Uint8Array(from);
}

/** 4 zero bytes ‖ the count, 8 bytes big-endian. */
export function nonce(count: number): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(NONCE_BYTES);
  new DataView(out.buffer).setBigUint64(NONCE_BYTES - 8, BigInt(count));
  return out;
}

/** HKDF-SHA256 (RFC 5869) extract-then-expand: `length` bytes from `ikm`, `salt` and `info`. */
export async function hkdf(ikm: Uint8Array, salt: Uint8Array, info: Uint8Array, length: number): Promise<Uint8Array> {
  const base = await crypto.subtle.importKey("raw", bytes(ikm), "HKDF", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "HKDF", hash: "SHA-256", salt: bytes(salt), info: bytes(info) },
    base,
    length * 8,
  );
  return new Uint8Array(bits);
}

function known(kind: number): boolean {
  return kind === TEXT || kind === BINARY || kind === CLOSE;
}

export class RelayCrypto {
  private sendCount = 0;
  private receiveCount = 0;
  private dead = false;
  /** The previous seal and open, settled either way: the next one of the same direction waits for it. */
  private sendChain: Promise<unknown> = Promise.resolve();
  private receiveChain: Promise<unknown> = Promise.resolve();

  private constructor(private readonly sendKey: CryptoKey, private readonly receiveKey: CryptoKey) {}

  /** The phone's end: seals with the phone->pc key, opens with the pc->phone key. */
  static async phoneSide(key: Uint8Array, phoneSalt: Uint8Array, pcSalt: Uint8Array): Promise<RelayCrypto> {
    const [toPc, toPhone] = await keys(key, phoneSalt, pcSalt);
    return new RelayCrypto(await aes(toPc, "encrypt"), await aes(toPhone, "decrypt"));
  }

  /** The PC's end, as core has it: seals with the pc->phone key, opens with the phone->pc key. For tests. */
  static async pcSide(key: Uint8Array, phoneSalt: Uint8Array, pcSalt: Uint8Array): Promise<RelayCrypto> {
    const [toPc, toPhone] = await keys(key, phoneSalt, pcSalt);
    return new RelayCrypto(await aes(toPhone, "encrypt"), await aes(toPc, "decrypt"));
  }

  /**
   * Seals one frame: `ciphertext ‖ tag` of `kind ‖ payload`, with the next send count. Frames come out in the order
   * this was called. An unknown kind rejects at once and uses nothing up.
   */
  seal(kind: number, payload: Uint8Array): Promise<Uint8Array> {
    if (!known(kind)) return Promise.reject(new RelayCryptoError("unknown frame kind"));
    // Copied now: a caller that reuses its buffer must not change a frame still waiting its turn.
    const plain = new Uint8Array(1 + payload.length);
    plain[0] = kind;
    plain.set(payload, 1);
    const run = this.sendChain.then(async () => {
      this.requireAlive();
      if (this.sendCount >= LIMIT) throw this.fail("send counter exhausted");
      let frame: Uint8Array;
      try {
        frame = new Uint8Array(await crypto.subtle.encrypt(
          { name: "AES-GCM", iv: nonce(this.sendCount), tagLength: TAG_BYTES * 8 }, this.sendKey, plain));
      } catch {
        throw this.fail("could not seal a frame");
      }
      this.sendCount++;
      return frame;
    });
    this.sendChain = run.catch(() => undefined);
    return run;
  }

  /**
   * Opens the next frame of the other direction. Rejects on a wrong tag (tampered, replayed, reordered or dropped
   * frame), a frame shorter than 17 bytes, a kind that is not 0, 1 or 2, an exhausted count, or a dead instance;
   * the instance is dead from then on.
   */
  open(frame: Uint8Array): Promise<Opened> {
    const sealed = bytes(frame);
    const run = this.receiveChain.then(async () => {
      this.requireAlive();
      if (sealed.length < 1 + TAG_BYTES) throw this.fail("frame too short");
      if (this.receiveCount >= LIMIT) throw this.fail("receive counter exhausted");
      let plain: Uint8Array<ArrayBuffer>;
      try {
        plain = new Uint8Array(await crypto.subtle.decrypt(
          { name: "AES-GCM", iv: nonce(this.receiveCount), tagLength: TAG_BYTES * 8 }, this.receiveKey, sealed));
      } catch {
        throw this.fail("frame did not authenticate");
      }
      if (!known(plain[0])) throw this.fail("unknown frame kind");
      this.receiveCount++;
      return { kind: plain[0], payload: plain.slice(1) };
    });
    this.receiveChain = run.catch(() => undefined);
    return run;
  }

  private fail(why: string): RelayCryptoError {
    this.dead = true;
    return new RelayCryptoError(why);
  }

  private requireAlive() {
    if (this.dead) throw new RelayCryptoError("relay crypto ended after a failure");
  }
}

/** `[phone->pc, pc->phone]`. */
async function keys(key: Uint8Array, phoneSalt: Uint8Array, pcSalt: Uint8Array): Promise<[Uint8Array, Uint8Array]> {
  if (key.length !== KEY_BYTES) throw new RelayCryptoError("relay key must be 32 bytes");
  if (phoneSalt.length !== SALT_BYTES) throw new RelayCryptoError("phone salt must be 16 bytes");
  if (pcSalt.length !== SALT_BYTES) throw new RelayCryptoError("pc salt must be 16 bytes");
  const salt = new Uint8Array(SALT_BYTES * 2);
  salt.set(phoneSalt);
  salt.set(pcSalt, SALT_BYTES);
  return [await hkdf(key, salt, PHONE_TO_PC, KEY_BYTES), await hkdf(key, salt, PC_TO_PHONE, KEY_BYTES)];
}

/** A non-extractable AES-GCM key for one use: the raw bytes are dropped once it is made. */
function aes(raw: Uint8Array, use: "encrypt" | "decrypt"): Promise<CryptoKey> {
  return crypto.subtle.importKey("raw", bytes(raw), "AES-GCM", false, [use]);
}
