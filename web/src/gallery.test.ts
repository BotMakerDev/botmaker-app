import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { AccountSocket } from "./accountSocket";
import type { Bot } from "./catalog";
import { Gallery } from "./Gallery";
import type { Account } from "./useAccount";

const FARM: Bot = {
  repo: "Someone/Farm", name: "Farm", owner: "Someone", description: "Farms ore.", rankLabel: "Community", tag: "v1",
  downloads: 1, sendable: true,
};
const LOGIN: Bot = { ...FARM, repo: "Someone/Login", name: "Login", description: "", sendable: false };

const send = vi.fn(async () => "sent");
const socket = {
  pcs: vi.fn(async () => [
    { pcId: "desk", name: "Desktop", online: true, approved: false },
    { pcId: "lap", name: "Laptop", online: false, approved: true },
  ]),
  send,
} as unknown as AccountSocket;
const signedIn: Account = {
  supported: true, notice: null, session: { uid: "me", provider: "google" }, name: "Me", socket, pcs: [], pairings: 0,
  message: "", busy: false, login: vi.fn(async () => {}), leave: vi.fn(async () => {}),
};
const signedOut: Account = { ...signedIn, session: null, socket: null };

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  host = document.createElement("div");
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

const load = vi.fn(async () => [FARM, LOGIN]);
const show = (account: Account, visible = true, from: () => Promise<Bot[]> = load) =>
  act(async () => root.render(createElement(Gallery, { account, visible, load: from })));
const buttons = (label: string) => Array.from(host.querySelectorAll("button")).filter((b) => b.textContent === label);
const click = (label: string) => act(async () => buttons(label)[0].click());

test("the catalog is read once, when the tab first opens", async () => {
  await show(signedIn, false);
  expect(load).not.toHaveBeenCalled();
  await show(signedIn, true);
  await show(signedIn, false);
  await show(signedIn, true);
  expect(load).toHaveBeenCalledTimes(1);
  expect(host.textContent).toContain("by Someone · v1 · 1 download");
});

test("a bot with no file for Studio offers no send", async () => {
  await show(signedIn);
  expect(host.textContent).toContain("Login");
  expect(buttons("Send to my PC")).toHaveLength(1);
});

test("a bot goes to an online PC, and the answer is said", async () => {
  await show(signedIn);
  await click("Send to my PC");
  expect(host.textContent).toMatch(/Desktop.*Laptop.*Offline/);
  expect(buttons("Send")).toHaveLength(1);
  await click("Send");
  expect(send).toHaveBeenCalledWith("desk", "Someone/Farm");
  expect(host.querySelector('[role="status"]')!.textContent).toBe("Sent. Studio on Desktop asks before it opens the bot.");
});

test("an answer that never came is not said as a refusal", async () => {
  send.mockRejectedValueOnce(new Error("no answer"));
  await show(signedIn);
  await click("Send to my PC");
  await click("Send");
  expect(host.querySelector('[role="status"]')!.textContent).toContain("may not have been sent");
  expect(buttons("Send")[0].disabled).toBe(false);
});

test("signed out, the sheet offers the sign-in, then the PCs", async () => {
  await show(signedOut);
  await click("Send to my PC");
  await click("Sign in with GitHub");
  expect(signedOut.login).toHaveBeenCalledWith("github");
  await show(signedIn);
  expect(host.textContent).toContain("Desktop");
});

test("a catalog that cannot be read says so and is tried again on demand", async () => {
  const from = vi.fn(async () => [FARM]).mockRejectedValueOnce(new Error("offline"));
  await show(signedIn, true, from);
  expect(host.querySelector('[role="alert"]')).not.toBeNull();
  await click("Try again");
  expect(host.querySelector('[role="alert"]')).toBeNull();
  expect(host.textContent).toContain("Farm");
  expect(from).toHaveBeenCalledTimes(2);
});
