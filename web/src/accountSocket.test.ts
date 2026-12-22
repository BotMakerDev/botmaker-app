import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  ACCOUNT_PCS_KEY, DEVICE_ID_KEY, SEND_WAIT_MS, connectAccount, deviceFrame, type AccountSocket,
} from "./accountSocket";
import { loadConnections, parseUrl, upsertConnection } from "./config";
import { deviceFrameSource, setDeviceFrameSource } from "./relaySocket";
import {
  checkCode, commit, deviceKeys, fromBase64Url, importKeyPair, memoryKeyStore, openSealed, publicRaw, rekeyAuth, seal,
  toBase64Url,
} from "./seal";
import { FakeSocket } from "./testSocket";

/**
 * The phone's account socket against a hand-driven relay end: the test reads what the phone sent and answers with
 * the relay's own messages (botmaker-relay AccountHub / RelayMessage), field for field.
 */

const P = JSON.parse(readFileSync(join(process.cwd(), "src", "device-proof-golden.json"), "utf8")) as {
  devicePriv: string;
  devicePub: string;
  ePub: string;
  nonce: string;
  proofs: { name: string; deviceId: string; mac: string }[];
};
const HELLO_ID = P.proofs.find((p) => p.name === "hello-device")!.deviceId;

const PC_ID = "mfrggzdfmztwq2lknnwg23tpob";
const REQ = "abcdefghijklmnopqrstuvwxyz";
const OTHER_DEVICE = "zyxwvutsrqponmlkjihgfedcba";
const QR_PC = "qrqrqrqrqrqrqrqrqrqrqrqrqr";
const KEY = "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8";
/** The relay key a re-key mints (KEY is the one the phone holds). */
const NEW_KEY = "ICEiIyQlJicoKSorLC0uLzAxMjM0NTY3ODk6Ozw9Pj8";
/** A byte-identical copy of botmaker-core's `src/test/resources/rekey-auth-golden.json` (RelayAccount.rekeyAuth). */
const R = JSON.parse(readFileSync(join(process.cwd(), "src", "rekey-auth-golden.json"), "utf8")) as {
  oldK: string;
  pcId: string;
  t: string;
  k: string;
  auth: string;
};
const STAMP = "AAECAwQFBgcICQoLDA0ODw"; // 16 bytes
const enc = new TextEncoder();

function goldenKeys() {
  return importKeyPair(fromBase64Url(P.devicePriv), fromBase64Url(P.devicePub));
}

/** Waits for `cond`, letting Web Crypto's promises run (real setTimeout). */
async function until(cond: () => boolean, what = "condition") {
  for (let i = 0; i < 500; i++) {
    if (cond()) return;
    await new Promise((r) => setTimeout(r, 0));
  }
  throw new Error(`timed out waiting for ${what}`);
}

async function settle() {
  for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0));
}

function sent(ws: FakeSocket): Record<string, unknown>[] {
  return ws.sent.map((s) => JSON.parse(s) as Record<string, unknown>);
}

function sentOf(ws: FakeSocket, type: string) {
  return sent(ws).filter((m) => m.type === type);
}

function relay(ws: FakeSocket, msg: Record<string, unknown>) {
  ws.deliver(JSON.stringify({ ...msg, v: 1 }));
}

/** A pairing sealed to `keys`, as the relay carries it. */
async function sealTo(keys: CryptoKeyPair, pairing: { pcId: string; t: string; k: string; auths?: string[] }) {
  return toBase64Url(await seal(await publicRaw(keys), enc.encode(JSON.stringify(pairing))));
}

/** The relay's pcs answer: these PCs are the account's own. */
async function ownPcsAre(account: AccountSocket, ws: FakeSocket, pcIds: string[]) {
  const pcs = account.pcs();
  await until(() => sentOf(ws, "pcs").length >= 1);
  relay(ws, { type: "pcs", list: pcIds.map((pcId) => ({ pcId, name: "PC", online: true, approved: true })) });
  await pcs;
}

/** A connected account socket: auth sent, device proved (hello-device with the golden id, unless `register`). */
async function connected(opts: { keys?: CryptoKeyPair; register?: boolean; tokens?: string[] } = {}) {
  if (!opts.register) localStorage.setItem(DEVICE_ID_KEY, HELLO_ID);
  const keys = opts.keys ?? (await goldenKeys());
  const tokens = [...(opts.tokens ?? ["id-token-1", "id-token-2", "id-token-3"])];
  const getIdToken = vi.fn(async () => tokens.shift() ?? "id-token-n");
  const account = connectAccount(getIdToken, { keys, deviceName: "Test phone" });
  const ws = FakeSocket.instances[FakeSocket.instances.length - 1];
  ws.open();
  await until(() => ws.sent.length >= 2, "auth and the device hello");
  relay(ws, { type: "device-challenge", ePub: P.ePub, nonce: P.nonce });
  await until(() => sentOf(ws, "device-proof").length === 1, "the proof");
  if (opts.register) relay(ws, { type: "device", deviceId: HELLO_ID });
  await settle();
  return { account, ws, keys, getIdToken };
}

beforeEach(() => {
  FakeSocket.instances = [];
  vi.stubGlobal("WebSocket", FakeSocket);
  localStorage.clear();
  setDeviceFrameSource(null);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("the socket", () => {
  test("dials the relay's account path", () => {
    connectAccount(async () => "t", { keys: deviceKeys(memoryKeyStore()) });
    expect(FakeSocket.instances[0].url).toBe("wss://pilot.botmakerhub.com/relay/account");
  });

  test("sendsAuthFirstThenTokenEvery50Min", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    const keys = await deviceKeys(memoryKeyStore());
    const tokens = ["first", "second", "third"];
    const getIdToken = vi.fn(async (_force: boolean) => tokens.shift()!);
    const account = connectAccount(getIdToken, { keys, deviceName: "Test phone" });
    account.pcs().catch(() => undefined); // asked before the socket is open: waits behind auth
    const ws = FakeSocket.instances[0];
    expect(ws.sent).toHaveLength(0);
    ws.open();
    await until(() => ws.sent.length >= 3, "auth, register and pcs");
    const out = sent(ws);
    expect(out[0]).toEqual({ type: "auth", v: 1, idToken: "first" });
    expect(out[1]).toEqual({ type: "register-device", v: 1, publicKey: toBase64Url(await publicRaw(keys)),
      name: "Test phone" });
    expect(out[2]).toEqual({ type: "pcs", v: 1 });
    expect(getIdToken).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(49 * 60_000);
    await settle();
    expect(sentOf(ws, "token")).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(60_000);
    await until(() => sentOf(ws, "token").length === 1, "the first fresh token");
    expect(sentOf(ws, "token")[0]).toEqual({ type: "token", v: 1, idToken: "second" });
    expect(getIdToken).toHaveBeenLastCalledWith(true);
    await vi.advanceTimersByTimeAsync(50 * 60_000);
    await until(() => sentOf(ws, "token").length === 2, "the second fresh token");
    expect(sentOf(ws, "token")[1].idToken).toBe("third");

    account.close();
    await vi.advanceTimersByTimeAsync(50 * 60_000);
    await settle();
    expect(sentOf(ws, "token")).toHaveLength(2);
  });
});

describe("device proof", () => {
  test("hello-device with the stored id, and the proof the relay checks (golden)", async () => {
    const { ws } = await connected();
    expect(sentOf(ws, "hello-device")).toEqual([{ type: "hello-device", v: 1, deviceId: HELLO_ID }]);
    const golden = P.proofs.find((p) => p.name === "hello-device")!;
    expect(sentOf(ws, "device-proof")).toEqual([{ type: "device-proof", v: 1, deviceId: HELLO_ID, mac: golden.mac }]);
  });

  test("register-device proves with the empty id, then keeps the id the relay gave", async () => {
    const { account, ws } = await connected({ register: true });
    const golden = P.proofs.find((p) => p.name === "register-device")!;
    expect(sentOf(ws, "device-proof")).toEqual([{ type: "device-proof", v: 1, deviceId: "", mac: golden.mac }]);
    expect(localStorage.getItem(DEVICE_ID_KEY)).toBe(HELLO_ID);
    expect(account.deviceId).toBe(HELLO_ID);
  });

  test("an unknown device forgets its id and says so", async () => {
    localStorage.setItem(DEVICE_ID_KEY, HELLO_ID);
    const account = connectAccount(async () => "t", { keys: await goldenKeys() });
    const removed = vi.fn();
    account.on("deviceRemoved", removed);
    const ws = FakeSocket.instances[0];
    ws.open();
    await until(() => ws.sent.length >= 2);
    relay(ws, { type: "error", of: "hello-device", reason: "unknown-device" });
    expect(removed).toHaveBeenCalledTimes(1);
    expect(localStorage.getItem(DEVICE_ID_KEY)).toBeNull();
  });

  test("deviceFrameOnlyToOwnPcs", async () => {
    const { account, ws, keys, getIdToken } = await connected();
    const source = deviceFrameSource();
    expect(source).not.toBeNull();
    // The account's PCs are not known yet: no PC gets the ID token.
    expect(await source!(PC_ID)).toBeNull();
    const pcs = account.pcs();
    await until(() => sentOf(ws, "pcs").length === 1);
    relay(ws, { type: "pcs", list: [{ pcId: PC_ID, name: "Desk", online: true, approved: true }] });
    await pcs;
    getIdToken.mockClear();
    getIdToken.mockResolvedValueOnce("pipe-token");
    expect(JSON.parse((await source!(PC_ID))!)).toEqual({
      type: "device", deviceId: HELLO_ID, publicKey: toBase64Url(await publicRaw(keys)), idToken: "pipe-token",
    });
    // A QR-paired PC of someone else's (not in this account's list) gets nothing, and no token is even fetched.
    expect(await source!(QR_PC)).toBeNull();
    expect(getIdToken).toHaveBeenCalledTimes(1);
    // The list is kept fresh: a PC that left the account stops getting it.
    relay(ws, { type: "pcs", list: [{ pcId: QR_PC, name: "Other", online: true, approved: true }] });
    expect(await source!(PC_ID)).toBeNull();
    expect(await source!(QR_PC)).not.toBeNull();
  });

  test("device messages wait for the proof", async () => {
    localStorage.setItem(DEVICE_ID_KEY, HELLO_ID);
    const account = connectAccount(async () => "t", { keys: await goldenKeys() });
    void account.join(PC_ID).catch(() => undefined);
    const ws = FakeSocket.instances[0];
    ws.open();
    await until(() => ws.sent.length >= 2);
    await settle();
    expect(sentOf(ws, "join")).toHaveLength(0);
    relay(ws, { type: "device-challenge", ePub: P.ePub, nonce: P.nonce });
    await until(() => sentOf(ws, "join").length === 1);
    const types = sent(ws).map((m) => m.type);
    expect(types.indexOf("device-proof")).toBeLessThan(types.indexOf("join"));
  });
});

test("deviceFrame: the pipe's text frame PhoneBridge reads", () => {
  const pub = Uint8Array.from({ length: 32 }, (_, i) => i);
  expect(JSON.parse(deviceFrame(HELLO_ID, pub, "tok"))).toEqual({
    type: "device", deviceId: HELLO_ID, publicKey: KEY, idToken: "tok",
  });
});

describe("joining (the joiner)", () => {
  test("join commits to a fresh salt, then reveals it after the nonce and shows the code", async () => {
    const { account, ws, keys } = await connected();
    const codes: { requestId: string; code: string; role: string }[] = [];
    account.on("checkCode", (c) => codes.push(c));
    const pending = account.join(PC_ID);
    await until(() => sentOf(ws, "join").length === 1);
    const j = sentOf(ws, "join")[0];
    expect(j.pcId).toBe(PC_ID);
    relay(ws, { type: "join-pending", requestId: REQ, pcId: PC_ID });
    expect(await pending).toBe(REQ);
    const nonce = crypto.getRandomValues(new Uint8Array(32));
    relay(ws, { type: "join-nonce", requestId: REQ, nonce: toBase64Url(nonce) });
    await until(() => codes.length === 1);
    const reveal = sentOf(ws, "join-reveal");
    expect(reveal).toHaveLength(1);
    expect(reveal[0].requestId).toBe(REQ);
    const salt = fromBase64Url(reveal[0].salt as string);
    expect(salt.length).toBe(32);
    const pub = await publicRaw(keys);
    expect(j.commit).toBe(toBase64Url(await commit(pub, salt)));
    expect(codes[0]).toEqual({ requestId: REQ, pcId: PC_ID, code: await checkCode(pub, salt, nonce), role: "joiner" });
  });

  test("two joins use two salts", async () => {
    const { account, ws } = await connected();
    void account.join(PC_ID);
    void account.join(PC_ID);
    await until(() => sentOf(ws, "join").length === 2);
    const [a, b] = sentOf(ws, "join");
    expect(a.commit).not.toBe(b.commit);
  });

  test("secondNonceIgnored", async () => {
    const { account, ws } = await connected();
    const codes: string[] = [];
    account.on("checkCode", (c) => codes.push(c.code));
    void account.join(PC_ID);
    await until(() => sentOf(ws, "join").length === 1);
    relay(ws, { type: "join-pending", requestId: REQ, pcId: PC_ID });
    const first = crypto.getRandomValues(new Uint8Array(32));
    const second = crypto.getRandomValues(new Uint8Array(32));
    relay(ws, { type: "join-nonce", requestId: REQ, nonce: toBase64Url(first) });
    relay(ws, { type: "join-nonce", requestId: REQ, nonce: toBase64Url(second) });
    await until(() => codes.length >= 1);
    await settle();
    expect(sentOf(ws, "join-reveal")).toHaveLength(1);
    expect(codes).toHaveLength(1);
    const salt = fromBase64Url(sentOf(ws, "join-reveal")[0].salt as string);
    expect(codes[0]).toBe(await checkCode(await publicRaw(await goldenKeys()), salt, first));
  });

  test("a nonce for a request this phone did not make is ignored", async () => {
    const { ws } = await connected();
    relay(ws, { type: "join-nonce", requestId: REQ, nonce: toBase64Url(new Uint8Array(32)) });
    await settle();
    expect(sentOf(ws, "join-reveal")).toHaveLength(0);
  });

  test("a refused join is said, and a join error rejects its promise", async () => {
    const { account, ws } = await connected();
    const refused = vi.fn();
    account.on("joinRefused", refused);
    const p = account.join(PC_ID);
    await until(() => sentOf(ws, "join").length === 1);
    relay(ws, { type: "error", of: "join", reason: "refused" });
    await expect(p).rejects.toThrow("refused");
    relay(ws, { type: "join-refused", pcId: PC_ID });
    expect(refused).toHaveBeenCalledWith({ pcId: PC_ID });
  });
});

describe("approving (an approved phone)", () => {
  /** A joiner's key and salt, and the join-request the relay sends approvers. */
  async function request(account: AccountSocket, ws: FakeSocket, opts: { deviceId?: string } = {}) {
    const joiner = await deviceKeys(memoryKeyStore());
    const joinerPub = await publicRaw(joiner);
    const salt = crypto.getRandomValues(new Uint8Array(32));
    const got = vi.fn();
    account.on("joinRequest", got);
    relay(ws, {
      type: "join-request", requestId: REQ, pcId: PC_ID, deviceId: opts.deviceId ?? OTHER_DEVICE,
      deviceName: "New phone", publicKey: toBase64Url(joinerPub), commit: toBase64Url(await commit(joinerPub, salt)),
    });
    expect(got).toHaveBeenCalledWith({ requestId: REQ, pcId: PC_ID, deviceId: opts.deviceId ?? OTHER_DEVICE,
      deviceName: "New phone" });
    return { joiner, joinerPub, salt };
  }

  test("open sends a fresh nonce; a matching reveal shows the code; approve seals the saved pairing", async () => {
    const { account, ws } = await connected();
    const ep = parseUrl(`https://pilot.botmakerhub.com/p/${PC_ID}#t=the-token&k=${KEY}`)!;
    upsertConnection(ep);
    const { joiner, joinerPub, salt } = await request(account, ws);
    const codes: { code: string; role: string }[] = [];
    account.on("checkCode", (c) => codes.push(c));
    await account.open(REQ);
    const opens = sentOf(ws, "join-open");
    expect(opens).toHaveLength(1);
    expect(opens[0].requestId).toBe(REQ);
    const nonce = fromBase64Url(opens[0].nonce as string);
    expect(nonce.length).toBe(32);
    await expect(account.approve(REQ)).rejects.toThrow(); // not before the reveal
    relay(ws, { type: "join-reveal", requestId: REQ, salt: toBase64Url(salt) });
    await until(() => codes.length === 1);
    expect(codes[0]).toMatchObject({ code: await checkCode(joinerPub, salt, nonce), role: "approver" });
    await account.approve(REQ);
    const approves = sentOf(ws, "approve");
    expect(approves).toHaveLength(1);
    expect(approves[0].requestId).toBe(REQ);
    const opened = await openSealed(joiner.privateKey, joinerPub, fromBase64Url(approves[0].sealed as string));
    expect(opened).toEqual({ pcId: PC_ID, t: "the-token", k: KEY });
  });

  test("revealMismatchRefused", async () => {
    const { account, ws } = await connected();
    await request(account, ws);
    const codes = vi.fn();
    const mismatch = vi.fn();
    account.on("checkCode", codes);
    account.on("revealMismatch", mismatch);
    await account.open(REQ);
    relay(ws, { type: "join-reveal", requestId: REQ, salt: toBase64Url(new Uint8Array(32).fill(9)) });
    await until(() => sentOf(ws, "refuse").length === 1);
    expect(sentOf(ws, "refuse")[0]).toEqual({ type: "refuse", v: 1, requestId: REQ });
    expect(mismatch).toHaveBeenCalledWith({ requestId: REQ });
    expect(codes).not.toHaveBeenCalled();
    await expect(account.approve(REQ)).rejects.toThrow();
    expect(sentOf(ws, "approve")).toHaveLength(0);
  });

  test("refuse opens first when it was not opened", async () => {
    const { account, ws } = await connected();
    await request(account, ws);
    await account.refuse(REQ);
    const types = sent(ws).map((m) => m.type);
    expect(types.indexOf("join-open")).toBeGreaterThan(-1);
    expect(types.indexOf("join-open")).toBeLessThan(types.indexOf("refuse"));
  });

  test("taken: another approver won; the request is dropped", async () => {
    const { account, ws } = await connected();
    await request(account, ws);
    const taken = vi.fn();
    account.on("joinTaken", taken);
    await account.open(REQ);
    relay(ws, { type: "error", of: "join-open", reason: "taken", requestId: REQ });
    expect(taken).toHaveBeenCalledWith({ requestId: REQ });
    await expect(account.approve(REQ)).rejects.toThrow();
    await expect(account.open(REQ)).rejects.toThrow();
  });

  test("errors carry the request they name", async () => {
    const { account, ws } = await connected();
    await request(account, ws);
    const errors: unknown[] = [];
    account.on("error", (e) => errors.push(e));
    relay(ws, { type: "error", of: "approve", reason: "rekey-due", requestId: REQ });
    expect(errors).toEqual([{ of: "approve", reason: "rekey-due", requestId: REQ }]);
  });

  test("rekeyDueThenSecondApproveWorks", async () => {
    const { account, ws, keys } = await connected();
    // The approver paired with this PC by QR.
    upsertConnection(parseUrl(`https://pilot.botmakerhub.com/p/${PC_ID}#t=the-token&k=${KEY}`)!);
    const { salt, joiner, joinerPub } = await request(account, ws);
    const codes = vi.fn();
    account.on("checkCode", codes);
    await account.open(REQ);
    relay(ws, { type: "join-reveal", requestId: REQ, salt: toBase64Url(salt) });
    await until(() => codes.mock.calls.length === 1);
    await account.approve(REQ);
    await until(() => sentOf(ws, "approve").length === 1);
    await expect(account.approve(REQ)).rejects.toThrow(); // one answer in flight at a time
    // The PC must re-key first: the relay keeps the request for this opener to answer afterwards.
    relay(ws, { type: "error", of: "approve", reason: "rekey-due", requestId: REQ });
    // The PC re-keys and the relay brings this phone its new pairing, with the PC's proof under the held key.
    const auth = await rekeyAuth(KEY, PC_ID, "new-token", NEW_KEY);
    relay(ws, { type: "pairing", pcId: PC_ID,
      sealed: await sealTo(keys, { pcId: PC_ID, t: "new-token", k: NEW_KEY, auths: [auth] }), stamp: STAMP });
    await until(() => sentOf(ws, "pairing-ack").length === 1);
    await account.approve(REQ);
    await until(() => sentOf(ws, "approve").length === 2);
    expect(sentOf(ws, "approve")[1].requestId).toBe(REQ);
    // The second approve seals the NEW pairing, not the stale one, and as a join pairing: no re-key proof.
    const opened = await openSealed(joiner.privateKey, joinerPub, fromBase64Url(sentOf(ws, "approve")[1].sealed as string));
    expect(opened).toStrictEqual({ pcId: PC_ID, t: "new-token", k: NEW_KEY });
    // A final error settles it: nothing more to answer.
    relay(ws, { type: "error", of: "approve", reason: "expired", requestId: REQ });
    await expect(account.approve(REQ)).rejects.toThrow();
  });

  test("busy and failed keep the request too; refuse can run again", async () => {
    const { account, ws } = await connected();
    await request(account, ws);
    await account.refuse(REQ);
    relay(ws, { type: "error", of: "refuse", reason: "busy", requestId: REQ });
    await account.refuse(REQ);
    relay(ws, { type: "error", of: "refuse", reason: "failed", requestId: REQ });
    await account.refuse(REQ);
    await until(() => sentOf(ws, "refuse").length === 3);
    expect(sentOf(ws, "join-open")).toHaveLength(1);
  });

  test("openBusyThenReopen", async () => {
    const { account, ws } = await connected();
    const { joinerPub, salt } = await request(account, ws);
    const codes: string[] = [];
    account.on("checkCode", (c) => codes.push(c.code));
    await account.open(REQ);
    await until(() => sentOf(ws, "join-open").length === 1);
    relay(ws, { type: "error", of: "join-open", reason: "busy", requestId: REQ });
    await account.open(REQ);
    await until(() => sentOf(ws, "join-open").length === 2);
    const [first, second] = sentOf(ws, "join-open");
    expect(second.nonce).not.toBe(first.nonce);
    relay(ws, { type: "join-reveal", requestId: REQ, salt: toBase64Url(salt) });
    await until(() => codes.length === 1);
    // The code uses the nonce the relay actually forwarded: the second one.
    expect(codes[0]).toBe(await checkCode(joinerPub, salt, fromBase64Url(second.nonce as string)));
  });

  test("a device never approves its own join", async () => {
    const { account, ws } = await connected();
    await request(account, ws, { deviceId: HELLO_ID });
    await expect(account.open(REQ)).rejects.toThrow();
    await expect(account.refuse(REQ)).rejects.toThrow();
    expect(sentOf(ws, "join-open")).toHaveLength(0);
  });

  test("approve needs this PC's pairing on the phone", async () => {
    const { account, ws } = await connected();
    const { salt } = await request(account, ws);
    await account.open(REQ);
    relay(ws, { type: "join-reveal", requestId: REQ, salt: toBase64Url(salt) });
    await settle();
    await expect(account.approve(REQ)).rejects.toThrow();
    expect(sentOf(ws, "approve")).toHaveLength(0);
  });
});

describe("pairings", () => {
  /** This phone asked to join `pcId` and was shown the check code: the one join a pairing may answer. */
  async function joinedWithCode(account: AccountSocket, ws: FakeSocket, pcId = PC_ID) {
    const codes = vi.fn();
    account.on("checkCode", codes);
    void account.join(pcId);
    await until(() => sentOf(ws, "join").length === 1);
    relay(ws, { type: "join-pending", requestId: REQ, pcId });
    relay(ws, { type: "join-nonce", requestId: REQ, nonce: toBase64Url(new Uint8Array(32).fill(7)) });
    await until(() => codes.mock.calls.length === 1);
  }

  async function sealed(
    keys: CryptoKeyPair,
    pairing: { pcId: string; t: string; k: string; auths?: unknown; auth?: string },
  ) {
    return toBase64Url(await seal(await publicRaw(keys), enc.encode(JSON.stringify(pairing))));
  }

  test("pairingSavedLikeQr", async () => {
    const { account, ws, keys } = await connected();
    await joinedWithCode(account, ws);
    const got = vi.fn();
    account.on("pairing", got);
    relay(ws, { type: "pairing", pcId: PC_ID, sealed: await sealed(keys, { pcId: PC_ID, t: "joined-token", k: KEY }),
      stamp: STAMP });
    await until(() => sentOf(ws, "pairing-ack").length === 1);
    expect(sentOf(ws, "pairing-ack")[0]).toEqual({ type: "pairing-ack", v: 1, pcId: PC_ID, stamp: STAMP });
    // What a scan of the same pairing's QR link saves (App.connect: upsertConnection(parseUrl(link))).
    const qr = parseUrl(`https://pilot.botmakerhub.com/p/${PC_ID}#t=joined-token&k=${KEY}`)!;
    const saved = loadConnections();
    expect(saved).toHaveLength(1);
    expect(saved[0].endpoint).toEqual(qr);
    expect(got).toHaveBeenCalledWith({ pcId: PC_ID, endpoint: qr });
    expect(JSON.parse(localStorage.getItem(ACCOUNT_PCS_KEY)!)).toEqual([PC_ID]);
  });

  test("unsolicitedPairingIgnored", async () => {
    const { account, ws, keys } = await connected();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const got = vi.fn();
    account.on("pairing", got);
    // Anyone can seal to a public key: no join of this PC, not an account PC, so not taken.
    relay(ws, { type: "pairing", pcId: PC_ID, sealed: await sealed(keys, { pcId: PC_ID, t: "evil", k: KEY }),
      stamp: STAMP });
    await settle();
    expect(sentOf(ws, "pairing-ack")).toHaveLength(0);
    expect(loadConnections()).toHaveLength(0);
    expect(got).not.toHaveBeenCalled();
    expect(JSON.stringify(warn.mock.calls)).not.toContain("evil");
    // A join that never reached its code does not count either.
    void account.join(PC_ID);
    await until(() => sentOf(ws, "join").length === 1);
    relay(ws, { type: "join-pending", requestId: REQ, pcId: PC_ID });
    relay(ws, { type: "pairing", pcId: PC_ID, sealed: await sealed(keys, { pcId: PC_ID, t: "evil", k: KEY }),
      stamp: STAMP });
    await settle();
    expect(sentOf(ws, "pairing-ack")).toHaveLength(0);
    expect(loadConnections()).toHaveLength(0);
  });

  test("a join's pairing is taken once: the join is spent", async () => {
    const { account, ws, keys } = await connected();
    await joinedWithCode(account, ws);
    relay(ws, { type: "pairing", pcId: PC_ID, sealed: await sealed(keys, { pcId: PC_ID, t: "one", k: KEY }),
      stamp: STAMP });
    await until(() => sentOf(ws, "pairing-ack").length === 1);
    expect(loadConnections()[0].endpoint.token).toBe("one");
    // Now an account PC: a later pairing is a re-key, and is taken (rekeyPairingForAccountPcAccepted).
    expect(JSON.parse(localStorage.getItem(ACCOUNT_PCS_KEY)!)).toEqual([PC_ID]);
  });

  test("pairingDoesNotOverwriteQr", async () => {
    const { account, ws, keys } = await connected();
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const qr = parseUrl(`https://pilot.botmakerhub.com/p/${PC_ID}#t=qr-token&k=${KEY}`)!;
    upsertConnection(qr);
    // Unsolicited: no join, not an account PC, and the relay does not list it as the account's own.
    relay(ws, { type: "pairing", pcId: PC_ID, sealed: await sealed(keys, { pcId: PC_ID, t: "evil", k: KEY }),
      stamp: STAMP });
    await settle();
    // A "re-key" for a PC the account does not own (another PC is listed) is unsolicited too.
    await ownPcsAre(account, ws, [QR_PC]);
    relay(ws, { type: "pairing", pcId: PC_ID, sealed: await sealed(keys, { pcId: PC_ID, t: "evil", k: KEY }),
      stamp: STAMP });
    await settle();
    expect(sentOf(ws, "pairing-ack")).toHaveLength(0);
    expect(loadConnections()).toHaveLength(1);
    expect(loadConnections()[0].endpoint).toEqual(qr);
    expect(localStorage.getItem(ACCOUNT_PCS_KEY)).toBeNull();
  });

  test("ownJoinReplacesQrPairing", async () => {
    const { account, ws, keys } = await connected();
    upsertConnection(parseUrl(`https://pilot.botmakerhub.com/p/${PC_ID}#t=dead-qr-token&k=${KEY}`)!);
    await joinedWithCode(account, ws);
    relay(ws, { type: "pairing", pcId: PC_ID, sealed: await sealed(keys, { pcId: PC_ID, t: "joined", k: KEY }),
      stamp: STAMP });
    await until(() => sentOf(ws, "pairing-ack").length === 1);
    expect(loadConnections()).toHaveLength(1);
    expect(loadConnections()[0].endpoint.token).toBe("joined");
    expect(JSON.parse(localStorage.getItem(ACCOUNT_PCS_KEY)!)).toEqual([PC_ID]);
  });

  test("pairingAfterReconnectAccepted", async () => {
    const first = await connected();
    await joinedWithCode(first.account, first.ws);
    first.ws.close(1006, ""); // the app went to the background before the approver answered
    const { ws, keys } = await connected({ keys: first.keys });
    // The relay re-sends the stored pairing after the new socket's hello-device.
    relay(ws, { type: "pairing", pcId: PC_ID, sealed: await sealed(keys, { pcId: PC_ID, t: "late", k: KEY }),
      stamp: STAMP });
    await until(() => sentOf(ws, "pairing-ack").length === 1);
    expect(loadConnections()[0].endpoint.token).toBe("late");
  });

  test("an own join older than 10 minutes is forgotten", async () => {
    const first = await connected();
    await joinedWithCode(first.account, first.ws);
    first.ws.close(1006, "");
    const now = Date.now();
    vi.spyOn(Date, "now").mockReturnValue(now + 11 * 60_000);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { ws, keys } = await connected({ keys: first.keys });
    relay(ws, { type: "pairing", pcId: PC_ID, sealed: await sealed(keys, { pcId: PC_ID, t: "late", k: KEY }),
      stamp: STAMP });
    await settle();
    expect(sentOf(ws, "pairing-ack")).toHaveLength(0);
    expect(loadConnections()).toHaveLength(0);
  });

  test("rekeyAuthMatchesCore", async () => {
    expect(await rekeyAuth(R.oldK, R.pcId, R.t, R.k)).toBe(R.auth);
  });

  /** A re-key pairing as the PC makes it: the new t and k, with the proofs under `oldKeys`, newest first. */
  async function rekey(keys: CryptoKeyPair, t: string, ...oldKeys: string[]) {
    const kept = oldKeys.length ? oldKeys : [KEY];
    const auths = await Promise.all(kept.map((old) => rekeyAuth(old, PC_ID, t, NEW_KEY)));
    return sealed(keys, { pcId: PC_ID, t, k: NEW_KEY, auths });
  }

  /** Two more 32-byte keys: a PC's relay keys between KEY (held) and NEW_KEY. */
  const MIDDLE_KEY = toBase64Url(new Uint8Array(32).fill(9));
  const OTHER_KEY = toBase64Url(new Uint8Array(32).fill(5));

  test("rekeyAcceptedAfterMissedRekey", async () => {
    const { ws, keys } = await connected();
    // The phone holds KEY; it was offline through the re-key KEY -> MIDDLE_KEY, and this one is MIDDLE_KEY -> NEW_KEY.
    upsertConnection(parseUrl(`https://pilot.botmakerhub.com/p/${PC_ID}#t=old-token&k=${KEY}`)!);
    relay(ws, { type: "pairing", pcId: PC_ID, sealed: await rekey(keys, "after-two", MIDDLE_KEY, KEY), stamp: STAMP });
    await until(() => sentOf(ws, "pairing-ack").length === 1);
    expect(loadConnections()[0].endpoint.token).toBe("after-two");
    expect(loadConnections()[0].endpoint.relay?.key).toBe(NEW_KEY);
  });

  test("rejoinNeededWhenNoAuthVerifies", async () => {
    const { account, ws, keys } = await connected();
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const held = parseUrl(`https://pilot.botmakerhub.com/p/${PC_ID}#t=old-token&k=${KEY}`)!;
    upsertConnection(held);
    const rejoin = vi.fn();
    account.on("rejoinNeeded", rejoin);
    // The held key is older than every kept one: no entry verifies.
    relay(ws, { type: "pairing", pcId: PC_ID, sealed: await rekey(keys, "x", MIDDLE_KEY, OTHER_KEY), stamp: STAMP });
    await until(() => rejoin.mock.calls.length === 1);
    expect(rejoin).toHaveBeenCalledWith({ pcId: PC_ID });
    // No proof at all: the same, said once per PC per socket.
    relay(ws, { type: "pairing", pcId: PC_ID, sealed: await sealed(keys, { pcId: PC_ID, t: "y", k: NEW_KEY }),
      stamp: STAMP });
    await settle();
    expect(rejoin).toHaveBeenCalledTimes(1);
    expect(sentOf(ws, "pairing-ack")).toHaveLength(0);
    expect(loadConnections()[0].endpoint).toEqual(held);
    // A new socket says it again.
    ws.close(1006, "");
    const next = await connected({ keys });
    const again = vi.fn();
    next.account.on("rejoinNeeded", again);
    relay(next.ws, { type: "pairing", pcId: PC_ID, sealed: await sealed(keys, { pcId: PC_ID, t: "y", k: NEW_KEY }),
      stamp: STAMP });
    await until(() => again.mock.calls.length === 1);
  });

  test("a pcId this phone holds nothing for never asks for a re-join", async () => {
    const { account, ws, keys } = await connected();
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const rejoin = vi.fn();
    account.on("rejoinNeeded", rejoin);
    relay(ws, { type: "pairing", pcId: PC_ID, sealed: await rekey(keys, "x", OTHER_KEY), stamp: STAMP });
    await settle();
    expect(rejoin).not.toHaveBeenCalled();
  });

  test("rekeyWithValidAuthReplacesQr", async () => {
    const { ws, keys } = await connected();
    upsertConnection(parseUrl(`https://pilot.botmakerhub.com/p/${PC_ID}#t=old-qr-token&k=${KEY}`)!);
    // No pcs answer: the relay's list has no say, the proof alone decides.
    relay(ws, { type: "pairing", pcId: PC_ID, sealed: await rekey(keys, "rekeyed"), stamp: STAMP });
    await until(() => sentOf(ws, "pairing-ack").length === 1);
    expect(loadConnections()).toHaveLength(1);
    expect(loadConnections()[0].endpoint.token).toBe("rekeyed");
    expect(loadConnections()[0].endpoint.relay?.key).toBe(NEW_KEY);
  });

  test("rekeyWithBadAuthIgnored", async () => {
    const { account, ws, keys } = await connected();
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const qr = parseUrl(`https://pilot.botmakerhub.com/p/${PC_ID}#t=qr-token&k=${KEY}`)!;
    upsertConnection(qr);
    localStorage.setItem(ACCOUNT_PCS_KEY, JSON.stringify([PC_ID]));
    await ownPcsAre(account, ws, [PC_ID]);
    const got = vi.fn();
    account.on("pairing", got);
    // Proof under a key this phone does not hold (the relay's guess), then a proof for other values, then garbage,
    // then not an array, then the old single `auth` field (no longer read).
    relay(ws, { type: "pairing", pcId: PC_ID, sealed: await rekey(keys, "evil", NEW_KEY), stamp: STAMP });
    relay(ws, { type: "pairing", pcId: PC_ID, sealed: await sealed(keys,
      { pcId: PC_ID, t: "evil", k: NEW_KEY, auths: [await rekeyAuth(KEY, PC_ID, "other", NEW_KEY)] }), stamp: STAMP });
    relay(ws, { type: "pairing", pcId: PC_ID,
      sealed: await sealed(keys, { pcId: PC_ID, t: "evil", k: NEW_KEY, auths: ["not-a-mac", 7] }), stamp: STAMP });
    relay(ws, { type: "pairing", pcId: PC_ID, sealed: await sealed(keys,
      { pcId: PC_ID, t: "evil", k: NEW_KEY, auths: await rekeyAuth(KEY, PC_ID, "evil", NEW_KEY) }), stamp: STAMP });
    relay(ws, { type: "pairing", pcId: PC_ID, sealed: await sealed(keys,
      { pcId: PC_ID, t: "evil", k: NEW_KEY, auth: await rekeyAuth(KEY, PC_ID, "evil", NEW_KEY) }), stamp: STAMP });
    await settle();
    expect(sentOf(ws, "pairing-ack")).toHaveLength(0);
    expect(loadConnections()).toHaveLength(1);
    expect(loadConnections()[0].endpoint).toEqual(qr);
    expect(got).not.toHaveBeenCalled();
  });

  test("rekeyWithoutAuthIgnored", async () => {
    const { account, ws, keys } = await connected();
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const held = parseUrl(`https://pilot.botmakerhub.com/p/${PC_ID}#t=old-token&k=${KEY}`)!;
    upsertConnection(held);
    // Even a PC the account brought and the relay lists as its own: no proof, no re-key.
    localStorage.setItem(ACCOUNT_PCS_KEY, JSON.stringify([PC_ID]));
    await ownPcsAre(account, ws, [PC_ID]);
    relay(ws, { type: "pairing", pcId: PC_ID, sealed: await sealed(keys, { pcId: PC_ID, t: "evil", k: NEW_KEY }),
      stamp: STAMP });
    await settle();
    expect(sentOf(ws, "pairing-ack")).toHaveLength(0);
    expect(loadConnections()[0].endpoint).toEqual(held);
  });

  test("a repeated pairing is acknowledged without requesting another join", async () => {
    const { account, ws, keys } = await connected();
    const rejoin = vi.fn();
    account.on("rejoinNeeded", rejoin);
    upsertConnection(parseUrl(`https://pilot.botmakerhub.com/p/${PC_ID}#t=qr-token&k=${KEY}`)!);
    relay(ws, { type: "pairing", pcId: PC_ID, sealed: await sealed(keys, { pcId: PC_ID, t: "qr-token", k: KEY }),
      stamp: STAMP });
    await until(() => sentOf(ws, "pairing-ack").length === 1);
    expect(rejoin).not.toHaveBeenCalled();
  });

  test("rekeyOfQrPairingDoesNotMarkAccountPc", async () => {
    const { ws, keys } = await connected();
    upsertConnection(parseUrl(`https://pilot.botmakerhub.com/p/${PC_ID}#t=qr-token&k=${KEY}`)!);
    relay(ws, { type: "pairing", pcId: PC_ID, sealed: await rekey(keys, "rekeyed"), stamp: STAMP });
    await until(() => sentOf(ws, "pairing-ack").length === 1);
    // Still a QR pairing: sign out keeps it.
    expect(localStorage.getItem(ACCOUNT_PCS_KEY)).toBeNull();
  });

  test("a pcs answer forgets account PCs the account no longer has", async () => {
    const { account, ws } = await connected();
    upsertConnection(parseUrl(`https://pilot.botmakerhub.com/p/${PC_ID}#t=removed&k=${KEY}`)!);
    localStorage.setItem(ACCOUNT_PCS_KEY, JSON.stringify([PC_ID, QR_PC]));
    await ownPcsAre(account, ws, [QR_PC]);
    expect(loadConnections()).toEqual([]);
    expect(JSON.parse(localStorage.getItem(ACCOUNT_PCS_KEY)!)).toEqual([QR_PC]);
  });

  test("an own PC with no saved pairing is not a re-key: ignored", async () => {
    const { account, ws, keys } = await connected();
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await ownPcsAre(account, ws, [PC_ID]);
    relay(ws, { type: "pairing", pcId: PC_ID, sealed: await sealed(keys, { pcId: PC_ID, t: "x", k: KEY }),
      stamp: STAMP });
    // A proof does not help either: no held key to check it under, so only an own join may bring this PC.
    relay(ws, { type: "pairing", pcId: PC_ID, sealed: await rekey(keys, "x"), stamp: STAMP });
    await settle();
    expect(sentOf(ws, "pairing-ack")).toHaveLength(0);
    expect(loadConnections()).toHaveLength(0);
  });

  test("rekeyPairingForAccountPcAccepted", async () => {
    const { account, ws, keys } = await connected();
    upsertConnection(parseUrl(`https://pilot.botmakerhub.com/p/${PC_ID}#t=old-token&k=${KEY}`)!);
    localStorage.setItem(ACCOUNT_PCS_KEY, JSON.stringify([PC_ID]));
    const got = vi.fn();
    account.on("pairing", got);
    relay(ws, { type: "pairing", pcId: PC_ID, sealed: await rekey(keys, "new-token"), stamp: STAMP });
    await until(() => sentOf(ws, "pairing-ack").length === 1);
    expect(loadConnections()).toHaveLength(1);
    expect(loadConnections()[0].endpoint.token).toBe("new-token");
    expect(got).toHaveBeenCalledTimes(1);
    expect(JSON.parse(localStorage.getItem(ACCOUNT_PCS_KEY)!)).toEqual([PC_ID]);
  });

  test("a tampered pairing is not saved and not acked", async () => {
    const { account, ws, keys } = await connected();
    await joinedWithCode(account, ws);
    const errors: unknown[] = [];
    account.on("error", (e) => errors.push(e));
    const blob = await seal(await publicRaw(keys), enc.encode(JSON.stringify({ pcId: PC_ID, t: "x", k: KEY })));
    blob[40] ^= 1;
    relay(ws, { type: "pairing", pcId: PC_ID, sealed: toBase64Url(blob), stamp: STAMP });
    await until(() => errors.length === 1);
    expect(errors[0]).toEqual({ of: "pairing", reason: "tampered" });
    expect(sentOf(ws, "pairing-ack")).toHaveLength(0);
    expect(loadConnections()).toHaveLength(0);
  });

  test("a pairing for another PC than it names is refused", async () => {
    const { account, ws, keys } = await connected();
    await joinedWithCode(account, ws);
    const errors: unknown[] = [];
    account.on("error", (e) => errors.push(e));
    const blob = await seal(await publicRaw(keys),
      enc.encode(JSON.stringify({ pcId: "aaaaaaaaaaaaaaaaaaaaaaaaaa", t: "x", k: KEY })));
    relay(ws, { type: "pairing", pcId: PC_ID, sealed: toBase64Url(blob), stamp: STAMP });
    await until(() => errors.length === 1);
    expect(sentOf(ws, "pairing-ack")).toHaveLength(0);
    expect(loadConnections()).toHaveLength(0);
  });
});

describe("lists and account", () => {
  test("pcs and devices resolve with the relay's lists", async () => {
    const { account, ws } = await connected();
    const pcs = account.pcs();
    await until(() => sentOf(ws, "pcs").length === 1);
    relay(ws, { type: "pcs", list: [{ pcId: PC_ID, name: "Desk", online: true, approved: false }] });
    expect(await pcs).toEqual([{ pcId: PC_ID, name: "Desk", online: true, approved: false }]);
    const devices = account.devices();
    await until(() => sentOf(ws, "devices").length === 1);
    relay(ws, { type: "devices", list: [{ deviceId: HELLO_ID, name: "Test phone", lastSeen: "2026-12-20T00:00:00Z" }] });
    expect(await devices).toEqual([{ deviceId: HELLO_ID, name: "Test phone", lastSeen: "2026-12-20T00:00:00Z" }]);
  });

  test("removeDevice and deleteAccount send their messages", async () => {
    const { account, ws } = await connected();
    account.removeDevice(OTHER_DEVICE);
    account.deleteAccount();
    await until(() => sentOf(ws, "delete-account").length === 1);
    expect(sentOf(ws, "remove-device")).toEqual([{ type: "remove-device", v: 1, deviceId: OTHER_DEVICE }]);
    expect(sentOf(ws, "delete-account")).toEqual([{ type: "delete-account", v: 1 }]);
  });

  test("a send resolves with sent or the relay's reason, in order, and is no account error", async () => {
    const { account, ws } = await connected();
    const errors = vi.fn();
    account.on("error", errors);
    const first = account.send(PC_ID, "Someone/Farm");
    const second = account.send(PC_ID, "Someone/Farm");
    await until(() => sentOf(ws, "send").length === 2);
    expect(sentOf(ws, "send")[0]).toEqual({ type: "send", v: 1, pcId: PC_ID, repo: "Someone/Farm" });
    relay(ws, { type: "sent", pcId: PC_ID });
    relay(ws, { type: "error", of: "send", reason: "busy" });
    expect(await first).toBe("sent");
    expect(await second).toBe("busy");
    expect(errors).not.toHaveBeenCalled();
  });

  test("a send given up on keeps its place: its late answer is not the next one's", async () => {
    const { account, ws } = await connected();
    vi.useFakeTimers();
    const lost = account.send(PC_ID, "Someone/Farm");
    const refused = expect(lost).rejects.toThrow();
    vi.advanceTimersByTime(SEND_WAIT_MS);
    await refused;
    const next = account.send(PC_ID, "Someone/Farm");
    relay(ws, { type: "sent", pcId: PC_ID });
    relay(ws, { type: "error", of: "send", reason: "offline" });
    expect(await next).toBe("offline");
  });

  test("a close rejects what waits, and is said", async () => {
    const { account, ws } = await connected();
    const closed = vi.fn();
    account.on("close", closed);
    const pcs = account.pcs();
    ws.close(1008, "Token expired");
    await expect(pcs).rejects.toThrow();
    expect(closed).toHaveBeenCalledWith({ code: 1008, reason: "Token expired" });
  });
});
