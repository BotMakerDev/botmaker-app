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
 * token frame, `paired`, `unregister-push`, close. When that cannot be done now (the PC is off, no network), the
 * debt is kept in localStorage and tried again at later launches, until it is done, the PC refuses the pairing (a
 * token reset there already forgot every registration), or the same PC is saved again (it is wanted after all).
 */

const DEBTS_KEY = "botpilot.pushDebts";
/** At most this many forgotten PCs are remembered for unregistration; the oldest goes first. */
export const MAX_DEBTS = 8;
/** How long one unregistration socket may take, from dial to `paired`. */
export const UNREGISTER_TIMEOUT_MS = 20_000;

/** How one unregistration attempt ended. */
export type UnregisterResult = "done" | "refused" | "failed";

/** A RelaySocket as unregistration uses it (tests pass their own). */
export type OpenSocket = (ep: Endpoint) => Pick<RelaySocket, "unregisterPush" | "close"> & {
  onrelaypaired: (() => void) | null;
  onclose: ((ev: RelayCloseEvent) => void) | null;
};

const realSocket: OpenSocket = (ep) => new RelaySocket(ep);

function loadDebts(): Endpoint[] {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(DEBTS_KEY) ?? "[]");
    return Array.isArray(parsed) ? (parsed as Endpoint[]).filter((ep) => ep && ep.relay) : [];
  } catch {
    return [];
  }
}

function saveDebts(debts: Endpoint[]) {
  try {
    if (debts.length === 0) localStorage.removeItem(DEBTS_KEY);
    else localStorage.setItem(DEBTS_KEY, JSON.stringify(debts.slice(-MAX_DEBTS)));
  } catch {
    // Storage full or off: the debt is lost, and the PC's pushes stop at its next token reset.
  }
}

/** The forgotten PCs whose unregistration is still owed, for tests. */
export function pushDebts(): Endpoint[] {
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
    socket.onrelaypaired = () => {
      socket.unregisterPush(token);
      socket.close();
      settle("done");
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
    saveDebts([...loadDebts().filter((d) => d.relay?.pcId !== pcId), ep]);
  }
  return result;
}

/**
 * Tries every owed unregistration once, one after the other. A PC saved again since (`saved` holds its pcId) is
 * dropped from the debts without a try: the person wants its pushes again. Never rejects.
 */
export async function retryPushDebts(saved: readonly string[], open: OpenSocket = realSocket): Promise<void> {
  if (!Capacitor.isNativePlatform()) return;
  const debts = loadDebts().filter((d) => !saved.includes(d.relay!.pcId));
  saveDebts(debts);
  if (debts.length === 0) return;
  const token = await tokenIfGranted();
  if (!token) return;
  const left: Endpoint[] = [];
  for (const ep of debts) {
    if ((await unregisterOnce(ep, token, open)) === "failed") left.push(ep);
  }
  // A PC forgotten while this ran is added after it; keep both.
  const added = loadDebts().filter((d) => !debts.some((x) => x.relay!.pcId === d.relay!.pcId));
  saveDebts([...left, ...added]);
}
