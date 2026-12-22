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
const listeners = new Map<string, (data: unknown) => void>();
const socket = {
  on: (name: string, fn: (data: unknown) => void) => {
    listeners.set(name, fn);
    return () => listeners.delete(name);
  },
  pcs: vi.fn(async () => [
    { pcId, name: "Desktop", online: true, approved: true },
    { pcId: "other", name: "Laptop", online: false, approved: false },
  ]),
  join: vi.fn(async () => "id"), open: vi.fn(async () => {}), deleteAccount: vi.fn(),
} as unknown as AccountSocket;
const host = document.createElement("div");
let root: ReturnType<typeof createRoot>;
const probe = vi.fn(async () => ["Miner · running"]);
beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.useFakeTimers();
  localStorage.clear();
  upsertConnection(ep);
  root = createRoot(host);
  await act(async () => root.render([
    createElement(AccountHome, { key: "pcs", socket, onConnect: vi.fn(), probe }),
    createElement(JoinScreen, { key: "joins", socket, pcs: [] }),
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
test("askToJoinShowsCheckCode", async () => {
  await click("Ask to join");
  expect(socket.join).toHaveBeenCalledWith("other");
  act(() => listeners.get("joinPending")!({ pcId: "other", requestId: "id" }));
  act(() => listeners.get("checkCode")!({ pcId: "other", requestId: "id", role: "joiner", code: "012345" }));
  expect(host.textContent).toContain("012345");
});
test("approvedPhoneSeesApprovePrompt", async () => {
  act(() => listeners.get("joinRequest")!({ pcId, requestId: "r", deviceName: "Tablet" }));
  expect(host.textContent).toContain("Tablet");
  expect(host.textContent).not.toContain("Approve");
  await click("Compare");
  expect(socket.open).toHaveBeenCalledWith("r");
  act(() => listeners.get("checkCode")!({ pcId, requestId: "r", role: "approver", code: "023456" }));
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
