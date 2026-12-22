import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { AccountHome, clearAccountPairings, requestDeletion } from "./AccountHome";
import { ACCOUNT_PCS_KEY, type AccountSocket } from "./accountSocket";
import { loadConnections, parseUrl, upsertConnection } from "./config";
import { JoinScreen } from "./JoinScreen";
import type { AuthBackend } from "./account";

const pcId = "mfrggzdfmztwq2lknnwg23tpob";
const ep = parseUrl(`https://pilot.botmakerhub.com/p/${pcId}#t=the-token&k=AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8`)!;
const listeners = new Map<string, Set<(data: unknown) => void>>();
const emit = (name: string, data: unknown) => [...listeners.get(name) ?? []].forEach(fn => fn(data));
const PCS = [
  { pcId, name: "Desktop", online: true, approved: true },
  { pcId: "other", name: "Laptop", online: false, approved: false },
];
const socket = {
  on: (name: string, fn: (data: unknown) => void) => {
    listeners.set(name, (listeners.get(name) ?? new Set()).add(fn));
    return () => listeners.get(name)!.delete(fn);
  },
  pcs: vi.fn(async () => {
    emit("pcs", PCS);
    return PCS;
  }),
  join: vi.fn(async () => "id"), open: vi.fn(async () => {}), deleteAccount: vi.fn(),
} as unknown as AccountSocket;
const host = document.createElement("div");
let root: ReturnType<typeof createRoot>;
const probe = vi.fn(async () => ["Miner · running"]);
const onConnect = vi.fn();
beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("scrollTo", vi.fn());
  vi.useFakeTimers();
  localStorage.clear();
  upsertConnection(ep);
  root = createRoot(host);
  await act(async () => root.render([
    createElement(AccountHome, { key: "pcs", socket, onConnect, probe }),
    createElement(JoinScreen, { key: "joins", socket, pcs: PCS }),
  ]));
});
afterEach(() => {
  act(() => root.unmount());
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  localStorage.clear();
});
const click = async (label: string) => act(async () => {
  Array.from(host.querySelectorAll("button")).find(b => b.textContent?.includes(label))!.click();
});

test("homeListsPcsWithOnlineAndRuns", async () => {
  expect(host.textContent).toMatch(/Desktop.*Online.*Miner.*Laptop.*Offline/);
  expect(probe).toHaveBeenCalledTimes(1);
  await click("Refresh");
  await act(async () => vi.advanceTimersByTimeAsync(30000).then(() => {}));
  expect(probe).toHaveBeenCalledTimes(3);
  Object.defineProperty(document, "hidden", { configurable: true, value: true });
  await act(async () => vi.advanceTimersByTimeAsync(30000).then(() => {}));
  expect(probe).toHaveBeenCalledTimes(3);
  Reflect.deleteProperty(document, "hidden");
});
/** The PC this phone has not joined yet. */
const laptop = () => Array.from(host.querySelectorAll<HTMLElement>(".box")).find(b => b.textContent!.startsWith("Laptop"))!;
const press = async () => {
  await act(async () => emit("pcs", PCS.map(pc => ({ ...pc, online: true }))));
  await act(async () => laptop().querySelector("button")!.click());
};

test("anOfflinePcIsNotAsked", () => {
  expect(laptop().querySelector("button")!.disabled).toBe(true);
  expect(laptop().textContent).toContain("Open Studio on this PC");
});
test("onePressJoinsShowsTheCodeAndOpensThePc", async () => {
  await press();
  expect(socket.join).toHaveBeenCalledWith("other");
  expect(laptop().querySelector("button")!.disabled).toBe(true);
  act(() => emit("joinPending", { pcId: "other", requestId: "id" }));
  expect(host.textContent).toContain("Studio on that PC is asking");
  act(() => emit("checkCode", { pcId: "other", requestId: "id", role: "joiner", code: "012345" }));
  expect(host.textContent).toContain("012345");
  expect(onConnect).not.toHaveBeenCalled();
  await act(async () => emit("pairing", { pcId: "other", endpoint: ep }));
  expect(onConnect).toHaveBeenCalledExactlyOnceWith(ep);
});
test("aRefusedOrFailedJoinMayBeAskedAgain", async () => {
  await press();
  act(() => emit("joinRefused", { pcId: "other" }));
  expect(laptop().querySelector("button")!.disabled).toBe(false);
  vi.mocked(socket.join).mockRejectedValueOnce(new Error("refused"));
  await press();
  expect(laptop().querySelector("button")!.disabled).toBe(false);
  expect(host.textContent).toContain("Could not ask this PC");
});
test("aJoinTheRelayLostMayBeAskedAgain", async () => {
  await press();
  act(() => emit("joinPending", { pcId: "other", requestId: "id" }));
  act(() => emit("error", { of: "join-reveal", reason: "busy", requestId: "id" }));
  expect(laptop().querySelector("button")!.disabled).toBe(false);
  expect(host.textContent).not.toContain("Joining");
});
test("aPairingNotAskedForHereOpensNothing", async () => {
  await act(async () => emit("pairing", { pcId, endpoint: ep }));
  expect(onConnect).not.toHaveBeenCalled();
});
test("aListTheRelaySendsUnaskedShowsAtOnce", async () => {
  await act(async () => emit("pcs", [...PCS, { pcId: "new", name: "Tower", online: true, approved: false }]));
  expect(host.textContent).toMatch(/Tower.*Online/);
  await act(async () => emit("pcs", []));
  expect(host.textContent).toContain("No PC yet");
});
test("approvedPhoneSeesApprovePrompt", async () => {
  act(() => emit("joinRequest", { pcId, requestId: "r", deviceName: "Tablet" }));
  expect(host.textContent).toContain("Tablet");
  expect(host.textContent).not.toContain("Approve");
  await click("Compare");
  expect(socket.open).toHaveBeenCalledWith("r");
  act(() => emit("checkCode", { pcId, requestId: "r", role: "approver", code: "023456" }));
  expect(host.textContent).toContain("Approve");
});
test("signOutKeepsQrPairings", () => {
  upsertConnection({ ...ep, relay: { ...ep.relay!, pcId: "afrggzdfmztwq2lknnwg23tpob" } });
  localStorage.setItem(ACCOUNT_PCS_KEY, JSON.stringify([pcId]));
  clearAccountPairings();
  expect(loadConnections().map(c => c.endpoint.relay?.pcId)).toEqual(["afrggzdfmztwq2lknnwg23tpob"]);
});
test("deleteAccountNeedsFreshSignIn", async () => {
  const backend = { signIn: vi.fn(async () => "other"), idToken: vi.fn(async () => "fresh") } as unknown as AuthBackend;
  await expect(requestDeletion(backend, "google", "me", socket)).rejects.toThrow();
  expect(socket.deleteAccount).not.toHaveBeenCalled();
  await requestDeletion(backend, "google", "other", socket);
  expect(socket.deleteAccount).toHaveBeenCalledWith("fresh");
});
