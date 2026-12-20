import { Capacitor } from "@capacitor/core";
import { PushNotifications } from "@capacitor/push-notifications";
import { PAIRING_CHANGED, RelaySocket, type RelayCloseEvent } from "./relaySocket";
import type { Endpoint } from "./types";

/*
 * FCM wake registration. When a run asks a question and no phone is connected, the relay pushes a fixed text to the
 * FCM tokens it holds. This gets this phone's token and gives it to the relay socket, which sends it after `paired`.
 *
 * Only in the native app, only through the relay, and quietly: a refusal of the notification permission, an FCM
 * failure or a missing plugin shows nothing. The permission is asked at most once per launch (a denial is not
 * asked again until the app is started again). The token is never logged.
 *
 * A tap on the notification needs no code: Android opens the launcher activity, and the app restores its last
 * connection as it does from its icon (config.ts initialEndpoint). There is deliberately no
 * `pushNotificationActionPerformed` handler that could start a pairing.
 */

/** Settled for this launch: the FCM token, or null when the permission was denied (never asked again). */
let launch: Promise<string | null> | null = null;

/** Asks for the permission when it is not decided, then for the token. Null for a denial or a failure. */
async function fetchToken(): Promise<{ token: string | null; retry: boolean }> {
  let state: string;
  try {
    state = (await PushNotifications.checkPermissions()).receive;
    if (state === "prompt" || state === "prompt-with-rationale") {
      state = (await PushNotifications.requestPermissions()).receive;
    }
  } catch {
    return { token: null, retry: false }; // no plugin, or it failed: no second prompt in this launch
  }
  if (state !== "granted") return { token: null, retry: false };
  const token = await new Promise<string | null>((resolve) => {
    const handles: Promise<{ remove: () => Promise<void> }>[] = [];
    const done = (value: string | null) => {
      for (const h of handles) void h.then((x) => x.remove()).catch(() => undefined);
      resolve(value);
    };
    handles.push(PushNotifications.addListener("registration", (t) => done(t.value || null)));
    handles.push(PushNotifications.addListener("registrationError", () => done(null)));
    PushNotifications.register().catch(() => done(null));
  });
  return { token, retry: token === null };
}

/**
 * Registers this phone's FCM token with the relay behind `socket`. Resolves when done, never rejects, and does
 * nothing in a browser. A second call in the same launch (the app reconnected) reuses the token.
 */
export async function registerPush(socket: Pick<RelaySocket, "registerPush">): Promise<void> {
  if (!Capacitor.isNativePlatform()) return;
  const token = await registerToken();
  if (token) socket.registerPush(token);
}

/** This launch's token: fetched once (asking for the permission if undecided), then reused. */
function registerToken(): Promise<string | null> {
  if (!launch) {
    const mine: Promise<string | null> = fetchToken().then(({ token, retry }) => {
      // FCM failing (no network, no Play services) is worth another try on the next socket; a denial is not.
      if (retry && launch === mine) launch = null;
      return token;
    });
    launch = mine;
  }
  return launch;
}

/*
 * Unregistration. A person who forgets a relay PC in the app must stop getting that PC's pushes (spec § Waking).
 * The relay takes `unregister-push` only on a confirmed phone socket, so the app opens one for that alone: hello,
 * token frame, `paired`, `unregister-push`, then the relay's `push-ack`, close. When that cannot be done now (the PC
 * is off, no network, the relay answers `push-nack`), a debt is kept in localStorage and tried again at later
 * launches, until it is done, the PC refuses the pairing (a token reset there already forgot every registration),
 * the same PC is saved again (it is wanted after all), or it expires: 7 days, or 10 failed attempts.
 *
 * A debt keeps only what that socket needs: the relay's address, the pcId, the key (to seal the token frame) and the
 * pairing token (the PC confirms the phone with it, and only a confirmed phone may unregister). No label, no history.
 */

const DEBTS_KEY = "botpilot.pushDebts";
/** At most this many forgotten PCs are remembered for unregistration; the oldest goes first. */
export const MAX_DEBTS = 8;
/** A debt older than this is dropped, tried or not. */
export const DEBT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
/** A debt that failed this many times is dropped. */
export const DEBT_MAX_ATTEMPTS = 10;
/** How long one unregistration socket may take, from dial to `push-ack`. */
export const UNREGISTER_TIMEOUT_MS = 20_000;

/** How one unregistration attempt ended. */
export type UnregisterResult = "done" | "refused" | "failed";

/** One owed unregistration: what its socket needs, when it was made, and how many attempts failed. */
export interface PushDebt {
  host: string;
  port: number;
  secure: boolean;
  token: string;
  pcId: string;
  key: string;
  createdAt: number;
  attempts: number;
}

/** A RelaySocket as unregistration uses it (tests pass their own). */
export type OpenSocket = (ep: Endpoint) => Pick<RelaySocket, "unregisterPush" | "close"> & {
  onrelaypaired: (() => void) | null;
  onpushanswer: ((of: string, stored: boolean) => void) | null;
  onclose: ((ev: RelayCloseEvent) => void) | null;
};

const realSocket: OpenSocket = (ep) => new RelaySocket(ep);

function debtOf(ep: Endpoint, now: number): PushDebt {
  return {
    host: ep.host, port: ep.port, secure: ep.secure, token: ep.token,
    pcId: ep.relay!.pcId, key: ep.relay!.key, createdAt: now, attempts: 1,
  };
}

function endpointOf(d: PushDebt): Endpoint {
  return { host: d.host, port: d.port, secure: d.secure, token: d.token, relay: { pcId: d.pcId, key: d.key } };
}

function live(d: PushDebt, now: number): boolean {
  return now - d.createdAt < DEBT_MAX_AGE_MS && d.attempts < DEBT_MAX_ATTEMPTS;
}

function isDebt(d: unknown): d is PushDebt {
  if (typeof d !== "object" || d === null) return false;
  const o = d as Record<string, unknown>;
  return typeof o.host === "string" && typeof o.port === "number" && typeof o.secure === "boolean"
    && typeof o.token === "string" && typeof o.pcId === "string" && typeof o.key === "string"
    && typeof o.createdAt === "number" && typeof o.attempts === "number";
}

/** The live debts; expired ones (and anything unreadable, such as an earlier build's) are dropped from storage. */
function loadDebts(): PushDebt[] {
  let stored: unknown[] = [];
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(DEBTS_KEY) ?? "[]");
    if (Array.isArray(parsed)) stored = parsed;
  } catch {
    // Unreadable: treated as none, and overwritten below.
  }
  const now = Date.now();
  const debts = stored.filter(isDebt).filter((d) => live(d, now));
  if (debts.length !== stored.length) saveDebts(debts);
  return debts;
}

function saveDebts(debts: PushDebt[]) {
  const now = Date.now();
  const kept = debts.filter((d) => live(d, now)).slice(-MAX_DEBTS);
  try {
    if (kept.length === 0) localStorage.removeItem(DEBTS_KEY);
    else localStorage.setItem(DEBTS_KEY, JSON.stringify(kept));
  } catch {
    // Storage full or off: the debt is lost, and the PC's pushes stop at its next token reset.
  }
}

/** The forgotten PCs whose unregistration is still owed, for tests. */
export function pushDebts(): PushDebt[] {
  return loadDebts();
}

/** This launch's FCM token without ever showing the permission prompt: null when push was never granted. */
async function tokenIfGranted(): Promise<string | null> {
  if (launch) return launch;
  try {
    if ((await PushNotifications.checkPermissions()).receive !== "granted") return null;
  } catch {
    return null;
  }
  return registerToken();
}

/** One short relay socket that says `unregister-push` and closes. */
function unregisterOnce(ep: Endpoint, token: string, open: OpenSocket): Promise<UnregisterResult> {
  return new Promise((resolve) => {
    let socket: ReturnType<OpenSocket>;
    try {
      socket = open(ep);
    } catch {
      resolve("failed");
      return;
    }
    let settled = false;
    const settle = (result: UnregisterResult) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      resolve(result);
    };
    const timer = window.setTimeout(() => {
      socket.close();
      settle("failed");
    }, UNREGISTER_TIMEOUT_MS);
    socket.onrelaypaired = () => socket.unregisterPush(token);
    // Done only once the relay stored it: a nack (busy, database down), or a relay too old to answer, is a debt.
    socket.onpushanswer = (of, stored) => {
      if (of !== "unregister-push") return;
      socket.close();
      settle(stored ? "done" : "failed");
    };
    socket.onclose = (ev) => settle(ev.code === 1008 && ev.reason === PAIRING_CHANGED ? "refused" : "failed");
  });
}

/**
 * The person forgot `ep`: unregister this phone's pushes for that PC. Native app and relay PCs only; nothing when push
 * was never granted (nothing was registered). A failure keeps the debt for {@link retryPushDebts}. Never rejects.
 */
export async function forgetRelayPush(ep: Endpoint, open: OpenSocket = realSocket): Promise<UnregisterResult | null> {
  if (!Capacitor.isNativePlatform() || !ep.relay) return null;
  const token = await tokenIfGranted();
  if (!token) return null;
  const result = await unregisterOnce(ep, token, open);
  if (result === "failed") {
    const pcId = ep.relay.pcId;
    saveDebts([...loadDebts().filter((d) => d.pcId !== pcId), debtOf(ep, Date.now())]);
  }
  return result;
}

/**
 * Tries every owed unregistration once, one after the other. A PC saved again since (`saved` holds its pcId) is
 * dropped from the debts without a try: the person wants its pushes again. Never rejects.
 */
export async function retryPushDebts(saved: readonly string[], open: OpenSocket = realSocket): Promise<void> {
  if (!Capacitor.isNativePlatform()) return;
  const debts = loadDebts().filter((d) => !saved.includes(d.pcId));
  saveDebts(debts);
  if (debts.length === 0) return;
  const token = await tokenIfGranted();
  if (!token) return;
  const left: PushDebt[] = [];
  for (const debt of debts) {
    // One more failure; past DEBT_MAX_ATTEMPTS (or 7 days) saveDebts lets it go.
    if ((await unregisterOnce(endpointOf(debt), token, open)) === "failed") {
      left.push({ ...debt, attempts: debt.attempts + 1 });
    }
  }
  // A PC forgotten while this ran is added after it; keep both.
  const added = loadDebts().filter((d) => !debts.some((x) => x.pcId === d.pcId));
  saveDebts([...left, ...added]);
}
