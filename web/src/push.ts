import { Capacitor } from "@capacitor/core";
import { PushNotifications } from "@capacitor/push-notifications";
import type { RelaySocket } from "./relaySocket";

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
  if (!launch) {
    const mine: Promise<string | null> = fetchToken().then(({ token, retry }) => {
      // FCM failing (no network, no Play services) is worth another try on the next socket; a denial is not.
      if (retry && launch === mine) launch = null;
      return token;
    });
    launch = mine;
  }
  const token = await launch;
  if (token) socket.registerPush(token);
}
