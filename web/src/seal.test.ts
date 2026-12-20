import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import {
  checkCode, commit, deviceKeys, deviceProof, importKeyPair, memoryKeyStore, openSealed, publicRaw, seal, sealWith,
  x25519Supported,
} from "./seal";

/**
 * The phone's half of the account crypto, held to the other ends' golden vectors:
 * - `seal-golden.json` is a byte-identical copy of botmaker-core's `src/test/resources/seal-golden.json` (Seal.java);
 * - `device-proof-golden.json` is a byte-identical copy of botmaker-relay's `src/test/resources/device-proof-golden.json`
 *   (DeviceProof.java).
 * The digests below pin them, so a copy edited on one side alone fails here.
 */

const SEAL_PATH = join(process.cwd(), "src", "seal-golden.json");
const SEAL_SHA256 = "5a9918529b409e54803850fb3aeec8aeebe5e375dfb0fb5901f5475e5376d1e3";
const PROOF_PATH = join(process.cwd(), "src", "device-proof-golden.json");
const PROOF_SHA256 = "ecc7920aea7ced59e40e3da162e8bf2e13ac521ccb48717d671ee9be659bd5bb";

const S = JSON.parse(readFileSync(SEAL_PATH, "utf8")) as Record<string, string>;
const P = JSON.parse(readFileSync(PROOF_PATH, "utf8")) as {
  devicePriv: string;
  devicePub: string;
  ePub: string;
  nonce: string;
  proofs: { name: string; deviceId: string; mac: string }[];
};

function hex(s: string): Uint8Array {
  return Uint8Array.from(s.match(/../g)!.map((b) => parseInt(b, 16)));
}

function toHex(b: Uint8Array): string {
  return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
}

function unb64url(s: string): Uint8Array {
  const b64 = s.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (s.length % 4)) % 4);
  return Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
}

function b64url(b: Uint8Array): string {
  return btoa(String.fromCharCode(...b)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

const enc = new TextEncoder();

test("the golden files are the other sides' copies, byte for byte", () => {
  expect(createHash("sha256").update(readFileSync(SEAL_PATH)).digest("hex"),
    "seal-golden.json changed: botmaker-core's copy is the source; update both and this digest").toBe(SEAL_SHA256);
  expect(createHash("sha256").update(readFileSync(PROOF_PATH)).digest("hex"),
    "device-proof-golden.json changed: botmaker-relay's copy is the source; update both and this digest")
    .toBe(PROOF_SHA256);
});

test("x25519Supported: this runtime's Web Crypto has X25519", async () => {
  expect(await x25519Supported()).toBe(true);
});

describe("goldenOpens", () => {
  test("the device key opens core's blob to its plaintext", async () => {
    const keys = await importKeyPair(hex(S.devicePrivate), hex(S.devicePublic));
    const opened = await openSealed(keys.privateKey, hex(S.devicePublic), hex(S.blob));
    expect(opened).toEqual(JSON.parse(S.plaintext));
  });

  test("sealing with core's ephemeral key gives core's blob exactly", async () => {
    const e = await importKeyPair(hex(S.ephemeralPrivate), hex(S.ephemeralPublic));
    const blob = await sealWith(e, hex(S.devicePublic), enc.encode(S.plaintext));
    expect(toHex(blob)).toBe(S.blob);
  });
});

test("checkCodeMatchesCore", async () => {
  expect(await checkCode(hex(S.devicePublic), hex(S.salt), hex(S.nonce))).toBe(S.checkCode);
  expect(S.checkCode).toBe("080219");
});

test("commitAndCodeMatchCore", async () => {
  const c = await commit(hex(S.devicePublic), hex(S.salt));
  expect(toHex(c)).toBe(S.commit);
  expect(S.commit.startsWith("63e8f1db")).toBe(true);
  expect(await checkCode(hex(S.devicePublic), hex(S.salt), hex(S.nonce))).toBe("080219");
});

describe("tamperedRefused", () => {
  test("a flipped byte anywhere in the blob does not open", async () => {
    const keys = await importKeyPair(hex(S.devicePrivate), hex(S.devicePublic));
    const blob = hex(S.blob);
    for (const at of [0, 31, 32, blob.length - 1]) {
      const bad = blob.slice();
      bad[at] ^= 1;
      await expect(openSealed(keys.privateKey, hex(S.devicePublic), bad)).rejects.toThrow();
    }
  });

  test("a blob too short, or sealed to another key, does not open", async () => {
    const keys = await importKeyPair(hex(S.devicePrivate), hex(S.devicePublic));
    await expect(openSealed(keys.privateKey, hex(S.devicePublic), hex(S.blob).slice(0, 47))).rejects.toThrow();
    const other = await deviceKeys(memoryKeyStore());
    await expect(openSealed(other.privateKey, await publicRaw(other), hex(S.blob))).rejects.toThrow();
  });

  test("a plaintext that is not a pairing does not open", async () => {
    const keys = await deviceKeys(memoryKeyStore());
    const pub = await publicRaw(keys);
    const blob = await seal(pub, enc.encode(JSON.stringify({ pcId: "x", t: 1 })));
    await expect(openSealed(keys.privateKey, pub, blob)).rejects.toThrow();
  });
});

test("seal then openSealed round-trips with a fresh device key", async () => {
  const keys = await deviceKeys(memoryKeyStore());
  const pub = await publicRaw(keys);
  const pairing = { pcId: "mfrggzdfmztwq2lknnwg23tpob", t: "tok", k: "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8" };
  const a = await seal(pub, enc.encode(JSON.stringify(pairing)));
  const b = await seal(pub, enc.encode(JSON.stringify(pairing)));
  expect(toHex(a.slice(0, 32))).not.toBe(toHex(b.slice(0, 32))); // a fresh ephemeral key per seal
  expect(await openSealed(keys.privateKey, pub, a)).toEqual(pairing);
});

describe("deviceKeys", () => {
  test("made once, then the same pair from the store; the private half cannot be exported", async () => {
    const store = memoryKeyStore();
    const first = await deviceKeys(store);
    const again = await deviceKeys(store);
    expect(again).toBe(first);
    expect(first.privateKey.extractable).toBe(false);
    expect(first.privateKey.algorithm.name).toBe("X25519");
    expect((await publicRaw(first)).length).toBe(32);
    await expect(crypto.subtle.exportKey("pkcs8", first.privateKey)).rejects.toThrow();
  });
});

describe("deviceProofMatchesRelay", () => {
  test("both golden proofs: hello-device with its id, register-device with the empty id", async () => {
    const keys = await importKeyPair(unb64url(P.devicePriv), unb64url(P.devicePub));
    expect(P.proofs.map((p) => p.name).sort()).toEqual(["hello-device", "register-device"]);
    for (const p of P.proofs) {
      const mac = await deviceProof(keys.privateKey, unb64url(P.devicePub), unb64url(P.ePub), unb64url(P.nonce),
        p.deviceId);
      expect(b64url(mac), p.name).toBe(p.mac);
    }
  });
});
