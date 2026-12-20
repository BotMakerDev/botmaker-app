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
