import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { CLOSE, BINARY, PC_TO_PHONE, PHONE_TO_PC, RelayCrypto, TEXT, hkdf, nonce } from "./relayCrypto";

/**
 * The phone's half of the relay's end-to-end crypto, held to the frames botmaker-core's `RelayCryptoTest` makes.
 * `relay-crypto-golden.json` is a byte-identical copy of core's `src/test/resources/relay-crypto-golden.json`;
 * the digest below pins it, so a copy edited on one side alone fails here.
 */

const GOLDEN_PATH = join(process.cwd(), "src", "relay-crypto-golden.json");
/** The digest of core's copy. Update both files and both sides' tests together. */
const GOLDEN_SHA256 = "4860b68903b7027d0396881d92b154192d8ff02dc850e93d6629857eb3cefa72";

interface GoldenFrame {
  kind: number;
  payload: string;
  nonce: string;
  frame: string;
}

const G = JSON.parse(readFileSync(GOLDEN_PATH, "utf8")) as {
  key: string;
  phoneSalt: string;
  pcSalt: string;
  phoneToPcInfo: string;
  pcToPhoneInfo: string;
  phoneToPcKey: string;
  pcToPhoneKey: string;
  pcToPhone: GoldenFrame[];
  phoneToPc: GoldenFrame[];
};

const hex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
const unhex = (s: string) => new Uint8Array((s.match(/../g) ?? []).map((h) => parseInt(h, 16)));
const concat = (a: Uint8Array, b: Uint8Array) => {
  const out = new Uint8Array(a.length + b.length);
  out.set(a);
  out.set(b, a.length);
  return out;
};

const KEY = unhex(G.key);
const PHONE_SALT = unhex(G.phoneSalt);
const PC_SALT = unhex(G.pcSalt);

describe("relay-crypto-golden.json", () => {
  test("is core's copy, byte for byte", () => {
    const digest = createHash("sha256").update(readFileSync(GOLDEN_PATH)).digest("hex");
    expect(
      digest,
      "relay-crypto-golden.json changed. botmaker-core has a byte-identical copy its RelayCryptoTest reads — "
        + "update both files and this digest, or the phone and the PC no longer speak the same frames.",
    ).toBe(GOLDEN_SHA256);
  });

  test("its infos are this module's", () => {
    expect(new TextDecoder().decode(PHONE_TO_PC)).toBe(G.phoneToPcInfo);
    expect(new TextDecoder().decode(PC_TO_PHONE)).toBe(G.pcToPhoneInfo);
  });
});

describe("goldenVectorsMatchJava", () => {
  test("HKDF gives core's two keys", async () => {
    const salt = concat(PHONE_SALT, PC_SALT);
    expect(hex(await hkdf(KEY, salt, PHONE_TO_PC, 32))).toBe(G.phoneToPcKey);
    expect(hex(await hkdf(KEY, salt, PC_TO_PHONE, 32))).toBe(G.pcToPhoneKey);
  });

  test("every nonce is 4 zero bytes and the big-endian count", () => {
    for (const list of [G.pcToPhone, G.phoneToPc]) {
      list.forEach((f, i) => expect(hex(nonce(i))).toBe(f.nonce));
    }
    expect(hex(nonce(0x0102030405))).toBe("000000000000000102030405");
  });

  test("the phone seals core's phone->pc frames, in order", async () => {
    const phone = await RelayCrypto.phoneSide(KEY, PHONE_SALT, PC_SALT);
    expect(G.phoneToPc.length).toBeGreaterThan(0);
    for (const f of G.phoneToPc) {
      expect(hex(await phone.seal(f.kind, unhex(f.payload)))).toBe(f.frame);
    }
  });

  test("the phone opens core's pc->phone frames, in order", async () => {
    const phone = await RelayCrypto.phoneSide(KEY, PHONE_SALT, PC_SALT);
    expect(G.pcToPhone.length).toBeGreaterThan(0);
    for (const f of G.pcToPhone) {
      const opened = await phone.open(unhex(f.frame));
      expect(opened.kind).toBe(f.kind);
      expect(hex(opened.payload)).toBe(f.payload);
    }
  });

  test("the pc side (used by the tests' fake PC) makes and reads the same frames", async () => {
    const pc = await RelayCrypto.pcSide(KEY, PHONE_SALT, PC_SALT);
    for (const f of G.pcToPhone) expect(hex(await pc.seal(f.kind, unhex(f.payload)))).toBe(f.frame);
    for (const f of G.phoneToPc) expect(hex((await pc.open(unhex(f.frame))).payload)).toBe(f.payload);
  });

  test("seals called together without awaiting still use the counters in call order", async () => {
    const phone = await RelayCrypto.phoneSide(KEY, PHONE_SALT, PC_SALT);
    const all = await Promise.all(G.phoneToPc.map((f) => phone.seal(f.kind, unhex(f.payload))));
    expect(all.map(hex)).toEqual(G.phoneToPc.map((f) => f.frame));
  });

  test("opens called together without awaiting still go in call order", async () => {
    const phone = await RelayCrypto.phoneSide(KEY, PHONE_SALT, PC_SALT);
    const all = await Promise.all(G.pcToPhone.map((f) => phone.open(unhex(f.frame))));
    expect(all.map((o) => hex(o.payload))).toEqual(G.pcToPhone.map((f) => f.payload));
  });
});

describe("a frame that does not open", () => {
  test("a flipped bit fails, and ends the instance for every later frame", async () => {
    const phone = await RelayCrypto.phoneSide(KEY, PHONE_SALT, PC_SALT);
    const bad = unhex(G.pcToPhone[0].frame);
    bad[3] ^= 1;
    await expect(phone.open(bad)).rejects.toThrow();
    // The genuine frame 0 now fails too: the instance is dead, not rewound.
    await expect(phone.open(unhex(G.pcToPhone[0].frame))).rejects.toThrow();
    await expect(phone.seal(TEXT, new Uint8Array())).rejects.toThrow();
  });

  test("a replayed frame fails", async () => {
    const phone = await RelayCrypto.phoneSide(KEY, PHONE_SALT, PC_SALT);
    await phone.open(unhex(G.pcToPhone[0].frame));
    await expect(phone.open(unhex(G.pcToPhone[0].frame))).rejects.toThrow();
  });

  test("a reordered frame fails", async () => {
    const phone = await RelayCrypto.phoneSide(KEY, PHONE_SALT, PC_SALT);
    await expect(phone.open(unhex(G.pcToPhone[1].frame))).rejects.toThrow();
  });

  test("a frame shorter than a kind and a tag fails", async () => {
    const phone = await RelayCrypto.phoneSide(KEY, PHONE_SALT, PC_SALT);
    await expect(phone.open(new Uint8Array(16))).rejects.toThrow();
  });

  test("a wrong key fails", async () => {
    const other = new Uint8Array(32).fill(7);
    const phone = await RelayCrypto.phoneSide(other, PHONE_SALT, PC_SALT);
    await expect(phone.open(unhex(G.pcToPhone[0].frame))).rejects.toThrow();
  });

  test("an unknown kind is refused when sealing, and uses nothing up", async () => {
    const phone = await RelayCrypto.phoneSide(KEY, PHONE_SALT, PC_SALT);
    await expect(phone.seal(3, new Uint8Array())).rejects.toThrow();
    const f = G.phoneToPc[0];
    expect(hex(await phone.seal(f.kind, unhex(f.payload)))).toBe(f.frame);
  });

  test("an unknown kind inside a well-sealed frame fails to open", async () => {
    // Seal kind 3 by hand with the pc->phone key and nonce 0, as a buggy or hostile PC would.
    const key = await crypto.subtle.importKey("raw", unhex(G.pcToPhoneKey), "AES-GCM", false, ["encrypt"]);
    const frame = new Uint8Array(
      await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce(0), tagLength: 128 }, key, new Uint8Array([3, 1])),
    );
    const phone = await RelayCrypto.phoneSide(KEY, PHONE_SALT, PC_SALT);
    await expect(phone.open(frame)).rejects.toThrow();
  });

  test("the error never carries the key or the payload", async () => {
    const phone = await RelayCrypto.phoneSide(KEY, PHONE_SALT, PC_SALT);
    const bad = unhex(G.pcToPhone[0].frame);
    bad[0] ^= 1;
    const err = await phone.open(bad).catch((e: unknown) => e as Error);
    expect(String(err)).not.toContain(G.key);
    expect(String(err)).not.toContain(G.pcToPhoneKey);
  });
});

test("the kinds are core's", () => {
  expect([TEXT, BINARY, CLOSE]).toEqual([0, 1, 2]);
});
