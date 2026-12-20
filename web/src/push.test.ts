import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

/**
 * FCM wake registration. The two Capacitor modules are replaced by a plugin that the test drives, and push.ts is
 * imported fresh for each test: its "asked once this launch" memory is module state, so a fresh import is a launch.
 */

const TOKEN = "fcm-secret-token-value";

type Permission = "granted" | "denied" | "prompt";

class FakePlugin {
  permission: Permission = "prompt";
  /** What the system dialog answers when asked. */
  answer: Permission = "granted";
  asked = 0;
  registered = 0;
  listeners = new Map<string, (event: unknown) => void>();
  removed: string[] = [];
  /** What `register()` answers with, as FCM would. */
  token: string | null = TOKEN;
  fail = false;

  checkPermissions = vi.fn(async () => ({ receive: this.permission }));
  requestPermissions = vi.fn(async () => {
    this.asked++;
    this.permission = this.answer;
    return { receive: this.permission };
  });
  register = vi.fn(async () => {
    this.registered++;
    queueMicrotask(() => {
      if (this.fail) this.listeners.get("registrationError")?.({ error: "SERVICE_NOT_AVAILABLE" });
      else if (this.token) this.listeners.get("registration")?.({ value: this.token });
    });
  });
  addListener = vi.fn(async (name: string, fn: (event: unknown) => void) => {
    this.listeners.set(name, fn);
    return { remove: async () => void this.removed.push(name) };
  });
}

let plugin: FakePlugin;
let native: boolean;
let logs: unknown[][];

async function load() {
  vi.resetModules();
  vi.doMock("@capacitor/core", () => ({ Capacitor: { isNativePlatform: () => native } }));
  vi.doMock("@capacitor/push-notifications", () => ({ PushNotifications: plugin }));
  return (await import("./push")).registerPush;
}

function socket() {
  return { registerPush: vi.fn() };
}

beforeEach(() => {
  plugin = new FakePlugin();
  native = true;
  logs = [];
  for (const level of ["log", "info", "warn", "error", "debug"] as const) {
    vi.spyOn(console, level).mockImplementation((...args: unknown[]) => void logs.push(args));
  }
});

afterEach(() => {
  vi.doUnmock("@capacitor/core");
  vi.doUnmock("@capacitor/push-notifications");
  vi.restoreAllMocks();
  expect(JSON.stringify(logs)).not.toContain(TOKEN);
});

describe("registerPush", () => {
  test("noPushInBrowser: off the native app nothing is asked, registered or sent", async () => {
    native = false;
    const registerPush = await load();
    const s = socket();
    await registerPush(s as never);
    expect(plugin.checkPermissions).not.toHaveBeenCalled();
    expect(plugin.requestPermissions).not.toHaveBeenCalled();
    expect(plugin.register).not.toHaveBeenCalled();
    expect(s.registerPush).not.toHaveBeenCalled();
  });

  test("registersAfterPaired: asks once, gets the token, hands it to the relay socket (which waits for paired)", async () => {
    const registerPush = await load();
    const s = socket();
    await registerPush(s as never);
    expect(plugin.asked).toBe(1);
    expect(plugin.registered).toBe(1);
    expect(s.registerPush).toHaveBeenCalledExactlyOnceWith(TOKEN);
  });

  test("a permission already granted is not asked again", async () => {
    plugin.permission = "granted";
    const registerPush = await load();
    const s = socket();
    await registerPush(s as never);
    expect(plugin.requestPermissions).not.toHaveBeenCalled();
    expect(s.registerPush).toHaveBeenCalledWith(TOKEN);
  });

  test("permissionDeniedIsQuiet: no error, no token, and no second ask until the next launch", async () => {
    plugin.answer = "denied";
    const registerPush = await load();
    const first = socket();
    await expect(registerPush(first as never)).resolves.toBeUndefined();
    const second = socket(); // the app reconnects
    await expect(registerPush(second as never)).resolves.toBeUndefined();
    expect(plugin.asked).toBe(1);
    expect(plugin.register).not.toHaveBeenCalled();
    expect(first.registerPush).not.toHaveBeenCalled();
    expect(second.registerPush).not.toHaveBeenCalled();
    expect(logs).toEqual([]);

    plugin.permission = "prompt"; // Android still allows a prompt on the next launch (a first denial is not final)
    const again = await load(); // next launch: asked again
    await again(socket() as never);
    expect(plugin.asked).toBe(2);
  });

  test("a permission denied in an earlier launch is not asked for at all", async () => {
    plugin.permission = "denied";
    const registerPush = await load();
    await registerPush(socket() as never);
    expect(plugin.requestPermissions).not.toHaveBeenCalled();
    expect(plugin.register).not.toHaveBeenCalled();
  });

  test("a reconnect hands the same token to the new socket without asking FCM again", async () => {
    const registerPush = await load();
    await registerPush(socket() as never);
    const next = socket();
    await registerPush(next as never);
    expect(plugin.registered).toBe(1);
    expect(next.registerPush).toHaveBeenCalledWith(TOKEN);
  });

  test("two sockets asking at once share one permission prompt and one registration", async () => {
    const registerPush = await load();
    const a = socket();
    const b = socket();
    await Promise.all([registerPush(a as never), registerPush(b as never)]);
    expect(plugin.asked).toBe(1);
    expect(plugin.registered).toBe(1);
    expect(a.registerPush).toHaveBeenCalledWith(TOKEN);
    expect(b.registerPush).toHaveBeenCalledWith(TOKEN);
  });

  test("a registration error is quiet, and the next socket tries FCM again without a new prompt", async () => {
    plugin.fail = true;
    const registerPush = await load();
    const s = socket();
    await expect(registerPush(s as never)).resolves.toBeUndefined();
    expect(s.registerPush).not.toHaveBeenCalled();
    plugin.fail = false;
    const next = socket();
    await registerPush(next as never);
    expect(plugin.asked).toBe(1);
    expect(plugin.registered).toBe(2);
    expect(next.registerPush).toHaveBeenCalledWith(TOKEN);
  });

  test("a plugin that throws is swallowed", async () => {
    plugin.checkPermissions.mockRejectedValue(new Error("not implemented"));
    const registerPush = await load();
    await expect(registerPush(socket() as never)).resolves.toBeUndefined();
  });

  test("a tap on a notification adds no handler: the app opens as it does from its icon", async () => {
    const registerPush = await load();
    await registerPush(socket() as never);
    expect([...plugin.listeners.keys()].filter((n) => n === "pushNotificationActionPerformed")).toEqual([]);
  });
});

describe("forgetRelayPush (I3: a forgotten PC stops waking this phone)", () => {
  const relayEp = (pcId: string) => ({
    host: "pilot.botmakerhub.com", port: 443, token: "t", secure: true,
    relay: { pcId, key: "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8" },
  });
  const A = "mfrggzdfmztwq2lknnwg23tpob";
  const B = "nbswy3dpeb3w64tmmqqgc3tpob";

  /**
   * Short relay sockets the test settles: paired then the relay acks the unregister ("paired"), nacks it
   * ("nacked"), or never answers it (an old relay: "unanswered"); refused, dropped or silent.
   */
  function opener(outcome: "paired" | "nacked" | "unanswered" | "refused" | "drop" | "silent") {
    const opened: { pcId: string; unregistered: string[]; closed: boolean }[] = [];
    const open = (ep: { relay?: { pcId: string } }) => {
      const record = { pcId: ep.relay!.pcId, unregistered: [] as string[], closed: false };
      opened.push(record);
      const s = {
        onrelaypaired: null as (() => void) | null,
        onpushanswer: null as ((of: string, stored: boolean) => void) | null,
        onclose: null as ((ev: { code: number; reason: string }) => void) | null,
        unregisterPush: (t: string) => {
          record.unregistered.push(t);
          if (outcome === "unanswered") return;
          queueMicrotask(() => s.onpushanswer?.("unregister-push", outcome === "paired"));
        },
        close: () => void (record.closed = true),
      };
      queueMicrotask(() => {
        if (outcome === "paired" || outcome === "nacked" || outcome === "unanswered") s.onrelaypaired?.();
        else if (outcome === "refused") s.onclose?.({ code: 1008, reason: "The pairing changed: scan the code again." });
        else if (outcome === "drop") s.onclose?.({ code: 1000, reason: "This PC is offline." });
      });
      return s;
    };
    return { open, opened };
  }

  async function loadPush() {
    vi.resetModules();
    vi.doMock("@capacitor/core", () => ({ Capacitor: { isNativePlatform: () => native } }));
    vi.doMock("@capacitor/push-notifications", () => ({ PushNotifications: plugin }));
    return import("./push");
  }

  beforeEach(() => {
    localStorage.clear();
    plugin.permission = "granted";
  });

  const pcIds = (debts: { pcId: string }[]) => debts.map((d) => d.pcId);

  test("a relay push-nack, or no answer at all, leaves a debt", async () => {
    vi.useFakeTimers();
    try {
      const push = await loadPush();
      expect(await push.forgetRelayPush(relayEp(A), opener("nacked").open as never)).toBe("failed");
      const old = push.forgetRelayPush(relayEp(B), opener("unanswered").open as never);
      await vi.advanceTimersByTimeAsync(push.UNREGISTER_TIMEOUT_MS);
      expect(await old).toBe("failed");
      expect(pcIds(push.pushDebts())).toEqual([A, B]);
    } finally {
      vi.useRealTimers();
    }
  });

  test("a debt keeps only what its socket needs, never the PC's label", async () => {
    const push = await loadPush();
    await push.forgetRelayPush({ ...relayEp(A), label: "My desk" } as never, opener("drop").open as never);
    const stored = JSON.parse(localStorage.getItem("botpilot.pushDebts")!);
    expect(Object.keys(stored[0]).sort())
      .toEqual(["attempts", "createdAt", "host", "key", "pcId", "port", "secure", "token"]);
  });

  test("a debt expires after 7 days, tried or not", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date("2026-12-01T00:00:00Z"));
      const push = await loadPush();
      await push.forgetRelayPush(relayEp(A), opener("drop").open as never);
      vi.setSystemTime(Date.now() + push.DEBT_MAX_AGE_MS - 1000);
      expect(pcIds(push.pushDebts())).toEqual([A]);
      vi.setSystemTime(Date.now() + 2000);
      const retry = opener("drop");
      await push.retryPushDebts([], retry.open as never);
      expect(retry.opened).toEqual([]);
      expect(push.pushDebts()).toEqual([]);
      expect(localStorage.getItem("botpilot.pushDebts")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  test("a debt is dropped after 10 failed attempts", async () => {
    const push = await loadPush();
    await push.forgetRelayPush(relayEp(A), opener("drop").open as never);   // attempt 1
    let sockets = 1;
    for (let i = 2; i <= push.DEBT_MAX_ATTEMPTS; i++) {
      const retry = opener("drop");
      await push.retryPushDebts([], retry.open as never);
      sockets += retry.opened.length;
    }
    expect(sockets).toBe(push.DEBT_MAX_ATTEMPTS);
    expect(push.pushDebts()).toEqual([]);
    const after = opener("drop");
    await push.retryPushDebts([], after.open as never);
    expect(after.opened).toEqual([]);
  });

  test("an older build's debt (a whole saved PC) is dropped, not used", async () => {
    localStorage.setItem("botpilot.pushDebts", JSON.stringify([relayEp(A)]));
    const push = await loadPush();
    expect(push.pushDebts()).toEqual([]);
    expect(localStorage.getItem("botpilot.pushDebts")).toBeNull();
  });

  test("a paired short socket sends unregister-push with this phone's token, then closes; no debt", async () => {
    const push = await loadPush();
    const { open, opened } = opener("paired");
    expect(await push.forgetRelayPush(relayEp(A), open as never)).toBe("done");
    expect(opened).toEqual([{ pcId: A, unregistered: [TOKEN], closed: true }]);
    expect(push.pushDebts()).toEqual([]);
    expect(plugin.requestPermissions).not.toHaveBeenCalled();
  });

  test("an unreachable PC leaves a debt, paid at a later launch", async () => {
    const push = await loadPush();
    expect(await push.forgetRelayPush(relayEp(A), opener("drop").open as never)).toBe("failed");
    expect(pcIds(push.pushDebts())).toEqual([A]);

    const next = await loadPush(); // a later launch
    const ok = opener("paired");
    await next.retryPushDebts([], ok.open as never);
    expect(ok.opened.map((o) => o.unregistered)).toEqual([[TOKEN]]);
    expect(next.pushDebts()).toEqual([]);
  });

  test("a PC that refuses the pairing already forgot every registration (token reset): no debt", async () => {
    const push = await loadPush();
    expect(await push.forgetRelayPush(relayEp(A), opener("refused").open as never)).toBe("refused");
    expect(push.pushDebts()).toEqual([]);
  });

  test("a debt for a PC saved again since is dropped without a socket", async () => {
    const push = await loadPush();
    await push.forgetRelayPush(relayEp(A), opener("drop").open as never);
    await push.forgetRelayPush(relayEp(B), opener("drop").open as never);
    const retry = opener("drop");
    await push.retryPushDebts([A], retry.open as never);
    expect(retry.opened.map((o) => o.pcId)).toEqual([B]);
    expect(pcIds(push.pushDebts())).toEqual([B]);
  });

  test("a socket that never pairs times out into a debt", async () => {
    vi.useFakeTimers();
    try {
      const push = await loadPush();
      const { open, opened } = opener("silent");
      const result = push.forgetRelayPush(relayEp(A), open as never);
      await vi.advanceTimersByTimeAsync(push.UNREGISTER_TIMEOUT_MS);
      expect(await result).toBe("failed");
      expect(opened[0].closed).toBe(true);
      expect(pcIds(push.pushDebts())).toEqual([A]);
    } finally {
      vi.useRealTimers();
    }
  });

  test("nothing for a direct PC, when push was never granted, or in a browser; forgetting never prompts", async () => {
    const push = await loadPush();
    const { open, opened } = opener("paired");
    expect(await push.forgetRelayPush({ host: "100.64.0.1", port: 1, token: "t", secure: false }, open as never))
      .toBeNull();
    plugin.permission = "denied";
    expect(await push.forgetRelayPush(relayEp(A), open as never)).toBeNull();
    plugin.permission = "prompt";
    expect(await push.forgetRelayPush(relayEp(A), open as never)).toBeNull();
    expect(plugin.requestPermissions).not.toHaveBeenCalled();
    native = false;
    plugin.permission = "granted";
    const browser = await loadPush();
    expect(await browser.forgetRelayPush(relayEp(A), open as never)).toBeNull();
    expect(opened).toEqual([]);
  });
});
