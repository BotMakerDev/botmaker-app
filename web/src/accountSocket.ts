import { loadConnections, removeConnection, upsertConnection, validEndpoint } from "./config";
import { devAccounts } from "./devAccount";
import { setDeviceFrameSource } from "./relaySocket";
import {
  checkCode, commit, deviceKeys, deviceProof, fromBase64Url, isBase64UrlBytes, openSealed, publicRaw, rekeyAuthValid,
  sameBytes, seal, toBase64Url,
} from "./seal";
import type { Endpoint } from "./types";

/*
 * The signed-in phone's account socket to the relay, `wss://<relay>/relay/account` (botmaker-relay AccountHub and
 * RelayMessage are the other end; every message is JSON text with "v":1, bytes base64url without padding):
 *
 *  1. `auth{idToken}` first, then `token{idToken}` with a fresh ID token every 50 minutes.
 *  2. The device: `register-device{publicKey, name}` the first time, `hello-device{deviceId}` after. The relay answers
 *     `device-challenge{ePub, nonce}`; the phone answers `device-proof{deviceId, mac}` (seal.deviceProof; the id is ""
 *     while registering), and a new device gets `device{deviceId}`. Device-scoped messages wait for the proof.
 *  3. `pcs` -> `pcs{list}` (sent unasked too, when a PC joins or leaves the account), `devices` -> `devices{list}`, `remove-device{deviceId}`, `delete-account`, and
 *     `send{pcId, repo}` (a catalog bot for Studio on that PC) -> `sent{pcId}` or `error{of:"send", reason}`.
 *  4. Joining, commit then reveal. The joiner sends `join{pcId, commit}` for a fresh salt, gets `join-pending`, takes
 *     ONE `join-nonce` per request (a later one is ignored), sends `join-reveal{requestId, salt}` and shows the code.
 *     An approved phone gets `join-request{…, publicKey, commit}`; it sends `join-open{requestId, nonce}` before any
 *     answer (a refuse too), checks the forwarded `join-reveal` salt against the commit before it shows a code (a
 *     mismatch refuses), and approves with the pairing sealed to the joiner's key. `error{of:"join-open",
 *     reason:"taken"}` means another approver won.
 *     A request stays until the relay settles it: after `rekey-due`, `busy` or `failed` the phone may answer again,
 *     and after a `join-open` `busy` open again with a fresh nonce.
 *  5. `pairing{pcId, sealed, stamp}`: taken only for this phone's own join of that PC once its code was shown (kept
 *     in localStorage for 10 minutes, so it survives a reconnect), or as a re-key of a pairing this phone holds (QR
 *     or account) when one of its `auths` verifies under the held relay key (seal.rekeyAuthValid; the relay cannot
 *     make one). A held PC's pairing that fails is said once per socket as `rejoinNeeded`.
 *     Opened with the device key, saved as a QR scan saves it (replacing the old pairing), then acked with the stamp.
 *     Any other pairing is ignored, never saved and never acked. A pcs answer forgets the account PCs not in it.
 *  6. Pilot pipes get the `device` frame (it holds an ID token) only for the PCs of the relay's last `pcs` answer.
 *
 * Nothing here logs a token, a key, a salt, a nonce or a pairing.
 */

export const ACCOUNT_URL = "wss://pilot.botmakerhub.com/relay/account";
/** Where this phone keeps the device id the relay gave it. */
export const DEVICE_ID_KEY = "botpilot.deviceId";
/** The PCs whose pairing came through the account (sign out forgets those, and keeps QR ones). */
export const ACCOUNT_PCS_KEY = "botpilot.accountPcs";
/** A fresh ID token this often (they last an hour; the relay closes 5 minutes after the last one expires). */
export const TOKEN_EVERY_MS = 50 * 60_000;
/** How long a send waits for the relay's answer. */
export const SEND_WAIT_MS = 15_000;

const ID = /^[a-z2-7]{26}$/;
const DEVICE_NAME_MAX = 64;

export interface PcEntry {
  pcId: string;
  name: string;
  online: boolean;
  approved: boolean;
}

export interface DeviceEntry {
  deviceId: string;
  name: string;
  lastSeen: string;
}

export interface JoinRequest {
  requestId: string;
  pcId: string;
  deviceId: string;
  deviceName: string;
}

export interface AccountError {
  of: string;
  reason: string;
  requestId?: string;
}

export interface AccountEvents {
  /** Another device of the account asks to join a PC this phone is approved for. */
  joinRequest: JoinRequest;
  /** This phone's join is stored and waits for an approver. */
  joinPending: { requestId: string; pcId: string };
  /** The code to compare, once the salt is revealed: as the joiner, or as the approver after the commit matched. */
  checkCode: { requestId: string; pcId: string; code: string; role: "joiner" | "approver" };
  /** This phone's join of the PC was refused (or its opener left). */
  joinRefused: { pcId: string };
  /** Another approver opened the request first: drop it from the screen. */
  joinTaken: { requestId: string };
  /** The joiner's reveal did not match its commit: refused, no code shown. */
  revealMismatch: { requestId: string };
  /** A pairing arrived and was saved like a QR scan. */
  pairing: { pcId: string; endpoint: Endpoint };
  /**
   * A re-key for a PC this phone holds a pairing for did not prove itself under the held key (missed too many
   * re-keys, or not from that PC): ignored, so the app may offer a join through the account. Once per PC per socket.
   */
  rejoinNeeded: { pcId: string };
  pcs: PcEntry[];
  devices: DeviceEntry[];
  /** The device id, once proved (registered or said hello). */
  device: { deviceId: string };
  /** The relay does not know this device any more (removed elsewhere): its id is forgotten. */
  deviceRemoved: Record<string, never>;
  error: AccountError;
  close: { code: number; reason: string };
}

type Listener<T> = (value: T) => void;

export interface AccountSocket {
  readonly deviceId: string | null;
  pcs(): Promise<PcEntry[]>;
  /** Asks to join `pcId`; resolves with the request id once the relay stored it. */
  join(pcId: string): Promise<string>;
  /** As an approver: opens the request with a fresh nonce (it alone may answer it then). */
  open(requestId: string): Promise<void>;
  /** Approves an opened, revealed and verified request: seals this phone's pairing of the PC to the joiner. */
  approve(requestId: string): Promise<void>;
  /** Refuses a request (opening it first if needed: the relay takes answers only from the opener). */
  refuse(requestId: string): Promise<void>;
  devices(): Promise<DeviceEntry[]>;
  /** Sends the catalog bot `repo` to `pcId`: `sent`, or the relay's reason. Rejects when no answer came. */
  send(pcId: string, repo: string): Promise<string>;
  removeDevice(deviceId: string): void;
  deleteAccount(freshToken?: string): void;
  on<K extends keyof AccountEvents>(event: K, fn: Listener<AccountEvents[K]>): () => void;
  close(): void;
}

export interface AccountOptions {
  /** The relay's account socket; the pairings it brings are saved for that same host. */
  url?: string;
  /** The device key pair; the app's IndexedDB one by default. */
  keys?: Promise<CryptoKeyPair> | CryptoKeyPair;
  /** The name the account's device list shows for this phone. */
  deviceName?: string;
}

/** The text frame a signed-in phone sends on a Pilot pipe after the token (botmaker-core PhoneBridge.device). */
export function deviceFrame(deviceId: string, pubRaw: Uint8Array, idToken: string): string {
  return JSON.stringify({ type: "device", deviceId, publicKey: toBase64Url(pubRaw), idToken });
}

function storedDeviceId(): string | null {
  try {
    const id = localStorage.getItem(DEVICE_ID_KEY);
    return id && ID.test(id) ? id : null;
  } catch {
    return null;
  }
}

function storeDeviceId(id: string | null) {
  try {
    if (id) localStorage.setItem(DEVICE_ID_KEY, id);
    else localStorage.removeItem(DEVICE_ID_KEY);
  } catch {
    /* ignore */
  }
}

/** Forgets this phone's device id (sign out, or removed): the next account socket registers anew. */
export function forgetDeviceId(): void {
  storeDeviceId(null);
}

/** The PCs whose pairing the account brought. */
export function accountPcs(): string[] {
  try {
    const list = JSON.parse(localStorage.getItem(ACCOUNT_PCS_KEY) ?? "[]") as unknown;
    return Array.isArray(list) ? list.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

function rememberAccountPc(pcId: string) {
  const list = accountPcs();
  if (list.includes(pcId)) return;
  try {
    localStorage.setItem(ACCOUNT_PCS_KEY, JSON.stringify([...list, pcId]));
  } catch {
    /* ignore */
  }
}

/** Forgets the account PCs the account no longer has (the relay's pcs answer): only a removal, never an addition. */
function keepAccountPcs(own: Set<string>) {
  const list = accountPcs();
  const kept = list.filter((pcId) => own.has(pcId));
  if (kept.length === list.length) return;
  for (const { endpoint } of loadConnections()) {
    const id = endpoint.relay?.pcId;
    if (id && list.includes(id) && !own.has(id)) removeConnection(endpoint);
  }
  try {
    if (kept.length) localStorage.setItem(ACCOUNT_PCS_KEY, JSON.stringify(kept));
    else localStorage.removeItem(ACCOUNT_PCS_KEY);
  } catch {
    /* ignore */
  }
}

/** Where this phone keeps its outstanding joins, so their pairing is still taken after a reconnect. */
export const OWN_JOINS_KEY = "botpilot.ownJoins";

/** An own join as kept between sockets. */
interface KeptJoin {
  pcId: string;
  requestId: string;
  codeShown: boolean;
  createdAt: number;
}

/** The kept own joins younger than a join request's life on the relay (expired ones are dropped). */
function keptJoins(): KeptJoin[] {
  let list: unknown;
  try {
    list = JSON.parse(localStorage.getItem(OWN_JOINS_KEY) ?? "[]");
  } catch {
    list = [];
  }
  const now = Date.now();
  const all = Array.isArray(list) ? list : [];
  const fresh = all.filter((j): j is KeptJoin => typeof j === "object" && j !== null && isId(j.pcId)
    && isId(j.requestId) && typeof j.codeShown === "boolean" && typeof j.createdAt === "number"
    && now - j.createdAt >= 0 && now - j.createdAt < JOIN_TTL_MS);
  if (fresh.length !== all.length) saveKeptJoins(fresh);
  return fresh;
}

function saveKeptJoins(list: KeptJoin[]) {
  try {
    if (list.length) localStorage.setItem(OWN_JOINS_KEY, JSON.stringify(list));
    else localStorage.removeItem(OWN_JOINS_KEY);
  } catch {
    /* ignore */
  }
}

/** Adds or updates the kept join of `requestId`. */
function keepJoin(join: KeptJoin) {
  saveKeptJoins([...keptJoins().filter((j) => j.requestId !== join.requestId), join]);
}

/** Forgets the kept joins matching `drop`. */
function dropKeptJoins(drop: (j: KeptJoin) => boolean) {
  saveKeptJoins(keptJoins().filter((j) => !drop(j)));
}

/** Forgets every outstanding join (sign out): another account's pairing is never taken as this one's answer. */
export function forgetOwnJoins(): void {
  saveKeptJoins([]);
}

function defaultName(): string {
  const ua = typeof navigator !== "undefined" ? navigator.userAgent : "";
  return /Android/i.test(ua) ? "BotMaker on Android" : "BotMaker in a browser";
}

/** One message read off the socket, if it is a version-1 object with a type. */
function parse(text: string): Record<string, unknown> | null {
  try {
    const o = JSON.parse(text) as unknown;
    if (typeof o !== "object" || o === null || Array.isArray(o)) return null;
    const m = o as Record<string, unknown>;
    return m.v === 1 && typeof m.type === "string" ? m : null;
  } catch {
    return null;
  }
}

const isId = (v: unknown): v is string => typeof v === "string" && ID.test(v);
const isText = (v: unknown): v is string => typeof v === "string";

/** A join this phone made: before `join-pending` it has no request id. */
interface OwnJoin {
  pcId: string;
  salt: Uint8Array;
  requestId: string | null;
  nonceTaken: boolean;
  /** The check code was shown: only now may a pairing answer this join. */
  codeShown: boolean;
  /** When it was asked (Date.now()); a kept join expires with the relay's request. */
  createdAt: number;
  resolve: (requestId: string) => void;
  reject: (e: Error) => void;
}

/**
 * Relay errors after which the request stays, for this opener to answer again (AccountHub: `rekey-due` keeps it for
 * after the re-key; `busy` never ran; `failed` was a store error). Any other error settles it.
 */
const RETRYABLE = new Set(["rekey-due", "busy", "failed"]);
/** A join request's life on the relay (AccountHub.JOIN_TTL); a held one older than this is forgotten. */
export const JOIN_TTL_MS = 10 * 60_000;

/** A request this phone may approve. */
interface Request {
  requestId: string;
  pcId: string;
  deviceId: string;
  publicKey: Uint8Array;
  commit: Uint8Array;
  nonce: Uint8Array | null;
  /** Set once the reveal matched the commit. */
  verified: boolean;
  /** An approve or refuse is out and not refused by the relay: no second one. */
  answering: boolean;
  /** When the join-request came (Date.now()). */
  at: number;
}

/** Messages that need the device proved first (the relay refuses them with `no-device` otherwise). */
const DEVICE_SCOPED = new Set(["join", "join-open", "join-reveal", "approve", "refuse", "pairing-ack"]);

/**
 * Opens the account socket. `getIdToken(forceRefresh)` gives the signed-in user's Firebase ID token (account.ts).
 */
export function connectAccount(
  getIdToken: (forceRefresh: boolean) => Promise<string>,
  opts: AccountOptions = {},
): AccountSocket {
  const url = opts.url ?? devAccounts?.url ?? ACCOUNT_URL;
  const relayAt = new URL(url);
  const secure = relayAt.protocol === "wss:";
  const relayHost = relayAt.hostname;
  const relayPort = Number(relayAt.port) || (secure ? 443 : 80);
  const keys = Promise.resolve(opts.keys ?? deviceKeys());
  const pub = keys.then(publicRaw);
  // Not awaited by anything else at first: a failure here is the socket's, below.
  pub.catch(() => undefined);
  const name = (opts.deviceName ?? defaultName()).slice(0, DEVICE_NAME_MAX);

  const listeners = new Map<string, Set<Listener<never>>>();
  const emit = <K extends keyof AccountEvents>(event: K, value: AccountEvents[K]) => {
    for (const fn of listeners.get(event) ?? []) (fn as Listener<AccountEvents[K]>)(value);
  };

  let deviceId = storedDeviceId();
  /** The account's own PCs, from the relay's last `pcs` answer; null until one came. */
  let ownPcs: Set<string> | null = null;
  /** The PCs this socket already said `rejoinNeeded` for. */
  const rejoinSaid = new Set<string>();
  /** The id named in the outstanding proof: the stored one (hello) or "" (register); null when none is due. */
  let proving: string | null = null;
  let authed = false;
  let proved = false;
  let closed = false;
  let timer: ReturnType<typeof setInterval> | null = null;
  const queue: { type: string; text: string }[] = [];
  const pcsWaiting: { resolve: (l: PcEntry[]) => void; reject: (e: Error) => void }[] = [];
  const devicesWaiting: { resolve: (l: DeviceEntry[]) => void; reject: (e: Error) => void }[] = [];
  /** Sends not answered yet, oldest first: the relay answers one socket's messages in order. */
  const sendsWaiting: { resolve: (answer: string) => void; reject: (e: Error) => void }[] = [];
  const joins: OwnJoin[] = [];
  const requests = new Map<string, Request>();

  const ws = new WebSocket(url);

  const write = (type: string, fields: Record<string, unknown> = {}) => {
    if (closed) return;
    queue.push({ type, text: JSON.stringify({ type, v: 1, ...fields }) });
    flush();
  };

  /** Sends what may go now, in order; device-scoped messages wait for the proof. */
  function flush() {
    if (!authed || closed || ws.readyState !== WebSocket.OPEN) return;
    for (let i = 0; i < queue.length; ) {
      if (DEVICE_SCOPED.has(queue[i].type) && !proved) {
        i++;
        continue;
      }
      ws.send(queue[i].text);
      queue.splice(i, 1);
    }
  }

  function finish(code: number, reason: string) {
    if (closed) return;
    closed = true;
    if (timer) clearInterval(timer);
    timer = null;
    const gone = new Error(reason || "account socket closed");
    for (const w of pcsWaiting.splice(0)) w.reject(gone);
    for (const w of devicesWaiting.splice(0)) w.reject(gone);
    for (const w of sendsWaiting.splice(0)) w.reject(gone);
    for (const j of joins.splice(0)) if (!j.requestId) j.reject(gone);
    requests.clear();
    if (reason === "Device removed") {
      deviceId = null;
      storeDeviceId(null);
      setDeviceFrameSource(null);
      emit("deviceRemoved", {});
    }
    emit("close", { code, reason });
  }

  ws.onopen = async () => {
    let token: string;
    let raw: Uint8Array;
    try {
      raw = await pub;
      token = await getIdToken(false);
    } catch {
      ws.close(1000);
      finish(1000, "Not signed in");
      return;
    }
    if (closed || ws.readyState !== WebSocket.OPEN) return;
    ws.send(JSON.stringify({ type: "auth", v: 1, idToken: token }));
    authed = true;
    if (deviceId) {
      proving = deviceId;
      ws.send(JSON.stringify({ type: "hello-device", v: 1, deviceId }));
    } else {
      proving = "";
      ws.send(JSON.stringify({ type: "register-device", v: 1, publicKey: toBase64Url(raw), name }));
    }
    flush();
    timer = setInterval(() => {
      getIdToken(true).then(
        (fresh) => {
          if (!closed && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "token", v: 1, idToken: fresh }));
        },
        () => undefined, // the relay closes the socket once the last token expires; the app reconnects
      );
    }, TOKEN_EVERY_MS);
  };

  ws.onclose = (ev: CloseEvent) => finish(ev.code, ev.reason);
  ws.onerror = () => undefined;
  ws.onmessage = (ev: MessageEvent) => {
    if (closed || typeof ev.data !== "string") return;
    const m = parse(ev.data);
    if (m) void handle(m);
  };

  /** The device is proved: device-scoped messages go, and Pilot pipes get its device frame. */
  function provedAs(id: string) {
    proved = true;
    deviceId = id;
    // The frame carries an ID token: only for a PC the relay lists as this account's own. A PC paired by QR that
    // someone else owns gets nothing, and neither does any PC before the list is known (a later pipe sends it).
    setDeviceFrameSource(async (pcId) => {
      if (!ownPcs?.has(pcId)) return null;
      return deviceFrame(id, await pub, await getIdToken(false));
    });
    flush();
    emit("device", { deviceId: id });
  }

  async function handle(m: Record<string, unknown>) {
    switch (m.type) {
      case "device-challenge":
        return challenge(m);
      case "device":
        if (isId(m.deviceId) && proving === "") {
          proving = null;
          storeDeviceId(m.deviceId);
          provedAs(m.deviceId);
        }
        return;
      case "pcs":
        if (Array.isArray(m.list)) {
          const list = m.list.filter((e): e is PcEntry => typeof e === "object" && e !== null && isId(e.pcId)
            && isText(e.name) && typeof e.online === "boolean" && typeof e.approved === "boolean")
            .map((e) => ({ pcId: e.pcId, name: e.name, online: e.online, approved: e.approved }));
          ownPcs = new Set(list.map((e) => e.pcId));
          keepAccountPcs(ownPcs);
          for (const w of pcsWaiting.splice(0)) w.resolve(list);
          emit("pcs", list);
        }
        return;
      case "devices":
        if (Array.isArray(m.list)) {
          const list = m.list.filter((e): e is DeviceEntry => typeof e === "object" && e !== null && isId(e.deviceId)
            && isText(e.name) && isText(e.lastSeen))
            .map((e) => ({ deviceId: e.deviceId, name: e.name, lastSeen: e.lastSeen }));
          for (const w of devicesWaiting.splice(0)) w.resolve(list);
          emit("devices", list);
        }
        return;
      case "sent":
        sendsWaiting.shift()?.resolve("sent");
        return;
      case "join-pending":
        return joinPending(m);
      case "join-nonce":
        return joinNonce(m);
      case "join-refused":
        if (isId(m.pcId)) {
          const pcId = m.pcId;
          for (let i = joins.length - 1; i >= 0; i--) if (joins[i].pcId === pcId && joins[i].requestId) joins.splice(i, 1);
          dropKeptJoins((j) => j.pcId === pcId);
          emit("joinRefused", { pcId });
        }
        return;
      case "join-request":
        return joinRequest(m);
      case "join-reveal":
        return joinReveal(m);
      case "pairing":
        return pairing(m);
      case "error":
        return error(m);
    }
  }

  async function challenge(m: Record<string, unknown>) {
    if (proving === null || !isBase64UrlBytes(m.ePub, 32) || !isBase64UrlBytes(m.nonce, 32)) return;
    const id = proving;
    try {
      const pair = await keys;
      const mac = await deviceProof(pair.privateKey, await pub, fromBase64Url(m.ePub), fromBase64Url(m.nonce), id);
      if (closed) return;
      ws.send(JSON.stringify({ type: "device-proof", v: 1, deviceId: id, mac: toBase64Url(mac) }));
    } catch {
      emit("error", { of: "device-proof", reason: "failed" });
      return;
    }
    // The relay handles this socket's messages in order: what follows the proof sees the device. A new device's id
    // comes in `device`; a hello's is the one it named.
    if (id !== "") {
      proving = null;
      provedAs(id);
    }
  }

  function joinPending(m: Record<string, unknown>) {
    if (!isId(m.requestId) || !isId(m.pcId)) return;
    const j = joins.find((x) => x.requestId === null && x.pcId === m.pcId);
    if (!j) return;
    j.requestId = m.requestId;
    keepJoin({ pcId: j.pcId, requestId: j.requestId, codeShown: false, createdAt: j.createdAt });
    j.resolve(m.requestId);
    emit("joinPending", { requestId: m.requestId, pcId: m.pcId });
  }

  async function joinNonce(m: Record<string, unknown>) {
    if (!isId(m.requestId) || !isBase64UrlBytes(m.nonce, 32)) return;
    const j = joins.find((x) => x.requestId === m.requestId);
    // One nonce per request: a second one (a replay, or a relay trying another) is ignored.
    if (!j || j.nonceTaken) return;
    j.nonceTaken = true;
    const nonce = fromBase64Url(m.nonce);
    write("join-reveal", { requestId: j.requestId, salt: toBase64Url(j.salt) });
    const code = await checkCode(await pub, j.salt, nonce);
    j.codeShown = true;
    keepJoin({ pcId: j.pcId, requestId: j.requestId!, codeShown: true, createdAt: j.createdAt });
    emit("checkCode", { requestId: j.requestId!, pcId: j.pcId, code, role: "joiner" });
  }

  function joinRequest(m: Record<string, unknown>) {
    if (!isId(m.requestId) || !isId(m.pcId) || !isId(m.deviceId) || !isText(m.deviceName)
      || !isBase64UrlBytes(m.publicKey, 32) || !isBase64UrlBytes(m.commit, 32)) {
      return;
    }
    if (requests.has(m.requestId)) return;
    // An answered request stays until the relay settles it, and an approve's success is silent: forget the old ones.
    const now = Date.now();
    for (const [id, r] of requests) if (now - r.at > JOIN_TTL_MS) requests.delete(id);
    requests.set(m.requestId, {
      requestId: m.requestId, pcId: m.pcId, deviceId: m.deviceId, publicKey: fromBase64Url(m.publicKey),
      commit: fromBase64Url(m.commit), nonce: null, verified: false, answering: false, at: now,
    });
    emit("joinRequest", { requestId: m.requestId, pcId: m.pcId, deviceId: m.deviceId, deviceName: m.deviceName });
  }

  async function joinReveal(m: Record<string, unknown>) {
    if (!isId(m.requestId) || !isBase64UrlBytes(m.salt, 32)) return;
    const r = requests.get(m.requestId);
    if (!r || !r.nonce || r.verified) return;
    const salt = fromBase64Url(m.salt);
    // The commit first: a salt that does not match it is a swapped key, refused before any code is shown.
    if (!sameBytes(await commit(r.publicKey, salt), r.commit)) {
      requests.delete(r.requestId);
      write("refuse", { requestId: r.requestId });
      emit("revealMismatch", { requestId: r.requestId });
      return;
    }
    r.verified = true;
    const code = await checkCode(r.publicKey, salt, r.nonce);
    emit("checkCode", { requestId: r.requestId, pcId: r.pcId, code, role: "approver" });
  }

  async function pairing(m: Record<string, unknown>) {
    if (!isId(m.pcId) || !isText(m.sealed) || !isBase64UrlBytes(m.stamp, 16)) return;
    const pcId = m.pcId;
    const stamp = m.stamp;
    // Anyone, a hostile relay too, can seal to a public key. Taken only:
    // - as the answer to this phone's own join of that PC once its code was shown (kept across reconnects: the relay
    //   re-sends an unacked pairing after hello-device), the user's explicit choice, so it replaces a QR pairing;
    // - as a re-key of a pairing this phone holds (QR or account), when one of its `auths` proves it under the held
    //   relay key: only that PC knows the key, so no relay-supplied list enters the decision.
    const ownJoin = joins.some((j) => j.pcId === pcId && j.requestId !== null && j.codeShown)
      || keptJoins().some((j) => j.pcId === pcId && j.codeShown);
    const heldKey = loadConnections().find((c) => c.endpoint.relay?.pcId === pcId)?.endpoint.relay?.key;
    if (!ownJoin && heldKey === undefined) {
      console.warn("account: pairing not asked for, ignored", pcId);
      return;
    }
    let endpoint: Endpoint;
    let opened: Awaited<ReturnType<typeof openSealed>>;
    try {
      const pair = await keys;
      opened = await openSealed(pair.privateKey, await pub, fromBase64Url(m.sealed));
      if (opened.pcId !== pcId) throw new Error("pairing for another PC");
      endpoint = {
        host: relayHost, port: relayPort, token: opened.t, secure, relay: { pcId: opened.pcId, key: opened.k },
      };
      if (!validEndpoint(endpoint)) throw new Error("not a usable pairing");
    } catch {
      emit("error", { of: "pairing", reason: "tampered" });
      return;
    }
    if (closed) return;
    const previous = loadConnections().find((c) => c.endpoint.relay?.pcId === pcId)?.endpoint;
    const held = previous?.relay?.key;
    if (!ownJoin && held === opened.k && previous?.token === opened.t) {
      write("pairing-ack", { pcId, stamp });
      return;
    }
    const proven = held !== undefined && (await rekeyAuthValid(held, opened));
    if (closed) return;
    // Re-checked after the last await, with no await from here on: the join may have been answered or refused
    // meanwhile (a duplicate pairing then finds it spent).
    const answersJoin = joins.some((j) => j.pcId === pcId && j.requestId !== null && j.codeShown)
      || keptJoins().some((j) => j.pcId === pcId && j.codeShown);
    if (!answersJoin && !proven) {
      console.warn("account: re-key without valid proof, ignored", pcId);
      if (held !== undefined && !rejoinSaid.has(pcId)) {
        rejoinSaid.add(pcId);
        emit("rejoinNeeded", { pcId });
      }
      return;
    }
    // The PC's joins are answered: no second pairing for them. Re-checked after the awaits (a join-refused or a
    // duplicate pairing may have removed them meanwhile).
    for (let i = joins.length - 1; i >= 0; i--) if (joins[i].pcId === pcId && joins[i].requestId !== null) joins.splice(i, 1);
    dropKeptJoins((j) => j.pcId === pcId);
    // Saved exactly as a QR scan saves it (App.connect), so Pilot itself needs no change. Acked only once saved.
    upsertConnection(endpoint);
    // A join brings an account PC; a re-key keeps what the pairing was (a QR one stays QR: sign out keeps it).
    if (answersJoin) rememberAccountPc(pcId);
    write("pairing-ack", { pcId, stamp });
    emit("pairing", { pcId, endpoint });
  }

  function error(m: Record<string, unknown>) {
    if (!isText(m.of) || !isText(m.reason)) return;
    const e: AccountError = { of: m.of, reason: m.reason };
    if (isId(m.requestId)) e.requestId = m.requestId;
    switch (e.of) {
      case "pcs":
        for (const w of pcsWaiting.splice(0)) w.reject(new Error(e.reason));
        break;
      case "devices":
        for (const w of devicesWaiting.splice(0)) w.reject(new Error(e.reason));
        break;
      case "send":
        // An answer, not a failure of the account: whoever sent says it.
        sendsWaiting.shift()?.resolve(e.reason);
        return;
      case "join": {
        const i = joins.findIndex((x) => x.requestId === null);
        if (i >= 0) joins.splice(i, 1)[0].reject(new Error(e.reason));
        break;
      }
      case "join-reveal": {
        const i = joins.findIndex((x) => x.requestId === e.requestId);
        if (i >= 0) joins.splice(i, 1);
        if (e.requestId) dropKeptJoins((j) => j.requestId === e.requestId);
        break;
      }
      case "join-open":
        if (e.reason === "taken" && e.requestId) {
          requests.delete(e.requestId);
          emit("joinTaken", { requestId: e.requestId });
          return;
        }
        if (e.requestId) {
          const r = requests.get(e.requestId);
          // Busy: the relay never ran it, so the request is not opened; open() may send a fresh nonce.
          if (r && e.reason === "busy") r.nonce = null;
          else requests.delete(e.requestId);
        }
        break;
      case "approve":
      case "refuse":
        if (e.requestId) {
          const r = requests.get(e.requestId);
          // The request stays on the relay for this opener (re-key due, busy, store failure): answer again later.
          if (r && RETRYABLE.has(e.reason)) r.answering = false;
          else requests.delete(e.requestId);
        }
        break;
      case "hello-device":
        if (e.reason === "unknown-device") {
          proving = null;
          proved = false;
          deviceId = null;
          storeDeviceId(null);
          setDeviceFrameSource(null);
          emit("deviceRemoved", {});
        }
        break;
    }
    emit("error", e);
  }

  function approverRequest(requestId: string): Request {
    const r = requests.get(requestId);
    if (!r) throw new Error("no such join request");
    // A device never approves its own join (the relay refuses it too).
    if (deviceId && r.deviceId === deviceId) throw new Error("this phone's own join request");
    return r;
  }

  function sendOpen(r: Request) {
    r.nonce = crypto.getRandomValues(new Uint8Array(32));
    write("join-open", { requestId: r.requestId, nonce: toBase64Url(r.nonce) });
  }

  return {
    get deviceId() {
      return deviceId;
    },
    pcs() {
      return new Promise<PcEntry[]>((resolve, reject) => {
        if (closed) return reject(new Error("account socket closed"));
        pcsWaiting.push({ resolve, reject });
        write("pcs");
      });
    },
    async join(pcId: string) {
      if (closed) throw new Error("account socket closed");
      if (!ID.test(pcId)) throw new TypeError("not a PC id");
      const salt = crypto.getRandomValues(new Uint8Array(32));
      const c = await commit(await pub, salt);
      return new Promise<string>((resolve, reject) => {
        if (closed) return reject(new Error("account socket closed"));
        joins.push({
          pcId, salt, requestId: null, nonceTaken: false, codeShown: false, createdAt: Date.now(), resolve, reject,
        });
        write("join", { pcId, commit: toBase64Url(c) });
      });
    },
    async open(requestId: string) {
      const r = approverRequest(requestId);
      if (r.nonce) return;
      sendOpen(r);
    },
    async approve(requestId: string) {
      const r = approverRequest(requestId);
      if (!r.nonce || !r.verified) throw new Error("not revealed and checked yet");
      if (r.answering) throw new Error("already answered");
      // An approved phone can approve only because it holds the PC's pairing.
      const saved = loadConnections().find((c) => c.endpoint.relay?.pcId === r.pcId)?.endpoint;
      if (!saved?.relay) throw new Error("this phone has no pairing for that PC");
      const plaintext = new TextEncoder().encode(JSON.stringify({ pcId: r.pcId, t: saved.token, k: saved.relay.key }));
      const sealed = await seal(r.publicKey, plaintext);
      if (requests.get(requestId) !== r || r.answering) throw new Error("the request changed meanwhile");
      // Kept until the relay settles it: a retryable error lets approve() run again (see error()).
      r.answering = true;
      write("approve", { requestId, sealed: toBase64Url(sealed) });
    },
    async refuse(requestId: string) {
      const r = approverRequest(requestId);
      if (r.answering) throw new Error("already answered");
      if (!r.nonce) sendOpen(r);
      r.answering = true;
      write("refuse", { requestId });
    },
    devices() {
      return new Promise<DeviceEntry[]>((resolve, reject) => {
        if (closed) return reject(new Error("account socket closed"));
        devicesWaiting.push({ resolve, reject });
        write("devices");
      });
    },
    send(pcId: string, repo: string) {
      return new Promise<string>((resolve, reject) => {
        if (closed) return reject(new Error("account socket closed"));
        // A send given up on keeps its place in the queue, so a late answer never settles the next one.
        const late = setTimeout(() => reject(new Error("no answer")), SEND_WAIT_MS);
        sendsWaiting.push({
          resolve: (answer) => { clearTimeout(late); resolve(answer); },
          reject: (e) => { clearTimeout(late); reject(e); },
        });
        write("send", { pcId, repo });
      });
    },
    removeDevice(id: string) {
      if (!ID.test(id)) throw new TypeError("not a device id");
      write("remove-device", { deviceId: id });
    },
    deleteAccount(freshToken) {
      if (freshToken) write("token", { idToken: freshToken });
      write("delete-account");
    },
    on(event, fn) {
      let set = listeners.get(event);
      if (!set) listeners.set(event, (set = new Set()));
      set.add(fn as Listener<never>);
      return () => set.delete(fn as Listener<never>);
    },
    close() {
      if (closed) return;
      ws.close(1000);
      finish(1000, "");
    },
  };
}
