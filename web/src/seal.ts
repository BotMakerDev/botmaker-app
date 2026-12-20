import { hkdf } from "./relayCrypto";

/*
 * The phone's account crypto, the same constructions as botmaker-core's Seal.java and botmaker-relay's
 * DeviceProof.java, pinned by their golden files (seal-golden.json, device-proof-golden.json):
 *
 * - The device key: one X25519 key pair per phone, made once. The private half is a non-extractable CryptoKey kept in
 *   IndexedDB; it never leaves Web Crypto. The public half travels as its raw 32 bytes (RFC 7748).
 * - Sealing a pairing to a device key: a fresh ephemeral X25519 key e; shared = X25519(e, devicePub);
 *   key = HKDF-SHA256(ikm = shared, salt = ePub || devicePub, info = "botmaker-seal-v1", 32 bytes); AES-256-GCM with
 *   a 12-byte zero nonce (the key is single use), no AAD; blob = ePub (32) || ciphertext || tag (16).
 * - Commit then reveal: commit = SHA-256("botmaker-commit-v1" || devicePub || salt); checkCode =
 *   uint32_be(SHA-256("botmaker-check-v1" || devicePub || salt || nonce)[0..4]) mod 1e6, zero-padded to 6.
 * - Device proof: key = HKDF-SHA256(ikm = X25519(devicePriv, ePub), salt = ePub || devicePub,
 *   info = "botmaker-device-proof-v1", 32 bytes); mac = HMAC-SHA256(key, nonce || UTF-8(deviceId)).
 * - Re-key proof (rekey-auth-golden.json, core's RelayAccount.rekeyAuth): key = HKDF-SHA256(ikm = raw old k,
 *   salt = empty, info = "botmaker-rekey-v1", 32 bytes); auth = base64url(HMAC-SHA256(key,
 *   UTF-8(pcId) || 0x00 || UTF-8(t) || 0x00 || UTF-8(k))), t and k the new pairing's. The pairing carries `auths`,
 *   one such entry per old key the PC kept (its last 4, newest first).
 *
 * Nothing here logs a key, a token or a plaintext.
 */

const KEY_BYTES = 32;
const TAG_BYTES = 16;
const ascii = new TextEncoder();
const SEAL_INFO = ascii.encode("botmaker-seal-v1");
const COMMIT_TAG = ascii.encode("botmaker-commit-v1");
const CHECK_TAG = ascii.encode("botmaker-check-v1");
const PROOF_INFO = ascii.encode("botmaker-device-proof-v1");
const X25519 = { name: "X25519" } as const;

/**
 * What a sealed pairing holds: the PC, its pairing token and its relay key, as core writes them; a re-key's also
 * carries `auths`, newest first, the PC's proof under each of its last old relay keys (rekeyAuth), so a phone that
 * missed re-keys still finds one under the key it holds.
 */
export interface SealedPairing {
  pcId: string;
  t: string;
  k: string;
  auths?: string[];
}

/** At most this many `auths` entries are checked: core sends 4. */
const MAX_AUTHS = 8;

/** A copy whose buffer is a plain ArrayBuffer, which Web Crypto's typings ask for. */
function buf(u: Uint8Array): Uint8Array<ArrayBuffer> {
  return new Uint8Array(u);
}

function concat(...parts: Uint8Array[]): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

function requireRaw(raw: Uint8Array, what: string) {
  if (!(raw instanceof Uint8Array) || raw.length !== KEY_BYTES) throw new TypeError(`${what} must be 32 bytes`);
}

export function toBase64Url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function fromBase64Url(s: string): Uint8Array {
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (s.length % 4)) % 4);
  return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
}

/** True when `s` is base64url without padding of exactly `n` bytes. */
export function isBase64UrlBytes(s: unknown, n: number): s is string {
  if (typeof s !== "string" || s.length !== Math.ceil((n * 4) / 3) || !/^[A-Za-z0-9_-]*$/.test(s)) return false;
  try {
    return fromBase64Url(s).length === n;
  } catch {
    return false;
  }
}

// ---- the device key

/** Where the device key pair lives between launches. */
export interface KeyStore {
  get(): Promise<CryptoKeyPair | undefined>;
  put(pair: CryptoKeyPair): Promise<void>;
  clear(): Promise<void>;
}

/** A store in memory only: for tests, and a fallback nothing uses in the app. */
export function memoryKeyStore(): KeyStore {
  let held: CryptoKeyPair | undefined;
  return {
    get: async () => held,
    put: async (pair) => {
      held = pair;
    },
    clear: async () => {
      held = undefined;
    },
  };
}

const DB_NAME = "botpilot-keys";
const DB_STORE = "keys";
const DB_KEY = "device";

/** The app's store: IndexedDB, which keeps a CryptoKey as is (structured clone), non-extractable. */
export function idbKeyStore(): KeyStore {
  const db = () =>
    new Promise<IDBDatabase>((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => req.result.createObjectStore(DB_STORE);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  const run = async <T>(mode: IDBTransactionMode, act: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> => {
    const d = await db();
    try {
      return await new Promise<T>((resolve, reject) => {
        const req = act(d.transaction(DB_STORE, mode).objectStore(DB_STORE));
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
    } finally {
      d.close();
    }
  };
  return {
    get: () => run("readonly", (s) => s.get(DB_KEY) as IDBRequest<CryptoKeyPair | undefined>),
    put: async (pair) => {
      await run("readwrite", (s) => s.put(pair, DB_KEY));
    },
    clear: async () => {
      await run("readwrite", (s) => s.delete(DB_KEY));
    },
  };
}

let appKeys: Promise<CryptoKeyPair> | null = null;

/**
 * This phone's device key pair: read from `store`, or made once and kept there. The private key is non-extractable
 * (only usable for deriveBits). With no store given, the app's IndexedDB one, asked once per launch.
 */
export function deviceKeys(store?: KeyStore): Promise<CryptoKeyPair> {
  if (!store) {
    if (!appKeys) {
      appKeys = deviceKeys(idbKeyStore());
      appKeys.catch(() => {
        appKeys = null;
      });
    }
    return appKeys;
  }
  return (async () => {
    const held = await store.get();
    if (held?.privateKey && held.publicKey) return held;
    const pair = (await crypto.subtle.generateKey(X25519, false, ["deriveBits"])) as CryptoKeyPair;
    await store.put(pair);
    return pair;
  })();
}

/** Forgets the app's device key pair (sign out): the next deviceKeys() makes a new one. */
export async function forgetDeviceKeys(store: KeyStore = idbKeyStore()): Promise<void> {
  appKeys = null;
  await store.clear();
}

/** The raw 32 bytes of a key pair's public half. */
export async function publicRaw(pair: CryptoKeyPair): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
}

/** A key pair from raw 32-byte keys, the private half non-extractable: for the golden vectors. */
export async function importKeyPair(rawPriv: Uint8Array, rawPub: Uint8Array): Promise<CryptoKeyPair> {
  requireRaw(rawPriv, "private key");
  requireRaw(rawPub, "public key");
  const privateKey = await crypto.subtle.importKey(
    "jwk",
    { kty: "OKP", crv: "X25519", d: toBase64Url(rawPriv), x: toBase64Url(rawPub) },
    X25519,
    false,
    ["deriveBits"],
  );
  const publicKey = await crypto.subtle.importKey("raw", buf(rawPub), X25519, true, []);
  return { privateKey, publicKey };
}

/** Whether this WebView's Web Crypto does X25519 (Android System WebView from about version 133). */
export async function x25519Supported(): Promise<boolean> {
  try {
    if (!globalThis.crypto?.subtle) return false;
    await crypto.subtle.generateKey(X25519, false, ["deriveBits"]);
    return true;
  } catch {
    return false;
  }
}

/** X25519(priv, peerPub); a low-order peer key (an all-zero secret) is refused. */
async function agree(priv: CryptoKey, peerRaw: Uint8Array): Promise<Uint8Array> {
  requireRaw(peerRaw, "public key");
  const peer = await crypto.subtle.importKey("raw", buf(peerRaw), X25519, true, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: "X25519", public: peer }, priv, 256));
  if (shared.every((b) => b === 0)) throw new Error("no usable shared secret");
  return shared;
}

async function aesKey(shared: Uint8Array, ePub: Uint8Array, devicePub: Uint8Array, usage: KeyUsage) {
  const raw = await hkdf(shared, concat(ePub, devicePub), SEAL_INFO, KEY_BYTES);
  return crypto.subtle.importKey("raw", buf(raw), "AES-GCM", false, [usage]);
}

const ZERO_NONCE = new Uint8Array(12);

// ---- sealing

/** Seals `plaintext` to the device key `devicePubRaw` with a fresh ephemeral key: ePub || ciphertext || tag. */
export async function seal(devicePubRaw: Uint8Array, plaintext: Uint8Array): Promise<Uint8Array> {
  const ephemeral = (await crypto.subtle.generateKey(X25519, false, ["deriveBits"])) as CryptoKeyPair;
  return sealWith(ephemeral, devicePubRaw, plaintext);
}

/** As seal, with the ephemeral key pair given: for the golden vector only. */
export async function sealWith(
  ephemeral: CryptoKeyPair,
  devicePubRaw: Uint8Array,
  plaintext: Uint8Array,
): Promise<Uint8Array> {
  requireRaw(devicePubRaw, "device public key");
  const ePub = await publicRaw(ephemeral);
  const shared = await agree(ephemeral.privateKey, devicePubRaw);
  const key = await aesKey(shared, ePub, devicePubRaw, "encrypt");
  const ct = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv: ZERO_NONCE, tagLength: TAG_BYTES * 8 }, key, buf(plaintext)),
  );
  return concat(ePub, ct);
}

/**
 * Opens a pairing sealed to this device: rejects a blob too short, changed, sealed to another key, or whose
 * plaintext is not `{pcId, t, k}` strings.
 */
export async function openSealed(priv: CryptoKey, devicePubRaw: Uint8Array, blob: Uint8Array): Promise<SealedPairing> {
  requireRaw(devicePubRaw, "device public key");
  if (blob.length < KEY_BYTES + TAG_BYTES) throw new Error("sealed blob too short");
  const ePub = blob.slice(0, KEY_BYTES);
  const shared = await agree(priv, ePub);
  const key = await aesKey(shared, ePub, devicePubRaw, "decrypt");
  let plain: ArrayBuffer;
  try {
    plain = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: ZERO_NONCE, tagLength: TAG_BYTES * 8 },
      key,
      buf(blob.slice(KEY_BYTES)),
    );
  } catch {
    throw new Error("sealed blob did not authenticate");
  }
  const o = JSON.parse(new TextDecoder().decode(plain)) as Record<string, unknown>;
  if (typeof o !== "object" || o === null || typeof o.pcId !== "string" || typeof o.t !== "string"
    || typeof o.k !== "string") {
    throw new Error("sealed blob is not a pairing");
  }
  const out: SealedPairing = { pcId: o.pcId, t: o.t, k: o.k };
  if (Array.isArray(o.auths)) {
    out.auths = o.auths.filter((a): a is string => typeof a === "string").slice(0, MAX_AUTHS);
  }
  return out;
}

// ---- re-key proof

const REKEY_INFO = ascii.encode("botmaker-rekey-v1");

async function rekeyMac(oldK: string, pcId: string, t: string, k: string): Promise<Uint8Array> {
  const key = await hkdf(fromBase64Url(oldK), new Uint8Array(0), REKEY_INFO, KEY_BYTES);
  const hmac = await crypto.subtle.importKey("raw", buf(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const zero = new Uint8Array([0]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", hmac,
    concat(ascii.encode(pcId), zero, ascii.encode(t), zero, ascii.encode(k))));
}

/** The PC's proof that the pairing {pcId, t, k} comes from the holder of `oldK` (the relay key it replaces). */
export async function rekeyAuth(oldK: string, pcId: string, t: string, k: string): Promise<string> {
  return toBase64Url(await rekeyMac(oldK, pcId, t, k));
}

/**
 * Whether any entry of `p.auths` proves `p` under `heldK`, the relay key this phone holds for `p.pcId`; each entry
 * compared in constant time.
 */
export async function rekeyAuthValid(heldK: string, p: SealedPairing): Promise<boolean> {
  if (!p.auths?.length) return false;
  let expected: Uint8Array;
  try {
    expected = await rekeyMac(heldK, p.pcId, p.t, p.k);
  } catch {
    return false; // a held key that is not base64url
  }
  let ok = false;
  for (const a of p.auths) if (isBase64UrlBytes(a, KEY_BYTES) && sameBytes(expected, fromBase64Url(a))) ok = true;
  return ok;
}

// ---- commit then reveal

async function sha256(...parts: Uint8Array[]): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", concat(...parts)));
}

/** The joiner's commitment to its salt, sent in `join` before it sees the approver's nonce. */
export async function commit(devicePubRaw: Uint8Array, salt: Uint8Array): Promise<Uint8Array> {
  requireRaw(devicePubRaw, "device public key");
  requireRaw(salt, "salt");
  return sha256(COMMIT_TAG, devicePubRaw, salt);
}

/** The 6 digits both screens show once the salt is revealed. */
export async function checkCode(devicePubRaw: Uint8Array, salt: Uint8Array, nonce: Uint8Array): Promise<string> {
  requireRaw(devicePubRaw, "device public key");
  requireRaw(salt, "salt");
  requireRaw(nonce, "nonce");
  const h = await sha256(CHECK_TAG, devicePubRaw, salt, nonce);
  const value = new DataView(h.buffer, h.byteOffset, 4).getUint32(0, false);
  return String(value % 1_000_000).padStart(6, "0");
}

/** Constant-time equality of two byte strings. */
export function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

// ---- device proof

/** The mac answering the relay's device challenge (`deviceId` is "" while registering). */
export async function deviceProof(
  priv: CryptoKey,
  devicePubRaw: Uint8Array,
  ePub: Uint8Array,
  nonce: Uint8Array,
  deviceId: string,
): Promise<Uint8Array> {
  requireRaw(devicePubRaw, "device public key");
  requireRaw(nonce, "nonce");
  const shared = await agree(priv, ePub);
  const key = await hkdf(shared, concat(ePub, devicePubRaw), PROOF_INFO, KEY_BYTES);
  const hmac = await crypto.subtle.importKey("raw", buf(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", hmac, concat(nonce, new TextEncoder().encode(deviceId))));
}
