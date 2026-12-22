import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { App } from "./App";
import { upsertConnection } from "./config";
import { FakeSocket } from "./testSocket";

/** The whole app over a socket of the test: what the tabs keep, and what they ask of the PC. */

vi.mock("./Renderer", () => ({ Renderer: () => null }));   // jsdom has no canvas
vi.mock("./useAppUpdate", () => ({ useAppUpdate: () => ({ available: false, latest: null }) }));

const DESK = { host: "10.0.0.2", port: 8080, token: "t", secure: false };
const RUNS = [
  { id: "a", bot: "Farm", instance: "emu-1", state: "running", startedMillis: 0 },
  { id: "b", bot: "Farm", instance: "emu-2", state: "running", startedMillis: 0 },
  { id: "c", bot: "Login", instance: "", state: "running", startedMillis: 0 },
];
const BOTS = [{ id: "/farm", name: "Farm" }, { id: "/x/login", name: "Login" }, { id: "/y/login", name: "Login" }];

let root: Root;
let page: HTMLElement;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("WebSocket", FakeSocket);
  FakeSocket.instances = [];
  localStorage.clear();
  page = document.body.appendChild(document.createElement("div"));
  root = createRoot(page);
});

afterEach(() => {
  act(() => root.unmount());
  page.remove();
  vi.unstubAllGlobals();
});

const button = (words: string) => [...page.querySelectorAll("button")]
  .find((one) => (one.getAttribute("aria-label") ?? one.textContent)!.includes(words))!;
const press = (words: string) => act(() => button(words).click());
const tab = (words: string) => act(() => [...page.querySelectorAll<HTMLButtonElement>(".tabs button")]
  .find((one) => one.textContent!.includes(words))!.click());
const socket = () => FakeSocket.instances[FakeSocket.instances.length - 1];
const sent = () => socket().sent.map((text) => JSON.parse(text));
/** The last thing sent to the PC, of the commands `cmd` when named. */
const last = (cmd?: string) => sent().filter((one) => !cmd || one.cmd === cmd).pop();
const tell = (message: object) => act(() => socket().deliver(JSON.stringify(message)));
const pilotShown = () => !page.querySelector<HTMLElement>(".pilot")!.hidden;

/** The app on a connected PC that shows its run "a". */
function connected() {
  upsertConnection(DESK);
  act(() => root.render(createElement(App)));
  act(() => socket().open());
  tell({ type: "bots", bots: BOTS });
  tell({ type: "runs", selected: "a", runs: RUNS });
  tell({ type: "state", run: "running" });
}

test("with no PC it opens on the PCs, and the Pilot leads back there", () => {
  act(() => root.render(createElement(App)));
  expect(pilotShown()).toBe(false);
  tab("Pilot");
  expect(page.querySelector(".pilot")!.textContent).toContain("Open a PC");
  act(() => page.querySelector<HTMLButtonElement>(".pilot button")!.click());
  expect(pilotShown()).toBe(false);
});

test("another tab keeps the connection and stops the picture until the Pilot is back", () => {
  connected();
  expect(pilotShown()).toBe(true);
  expect(sent().filter(({ cmd }) => cmd === "watch")).toEqual([]);

  tab("My PCs");
  expect(pilotShown()).toBe(false);
  expect(sent().filter(({ cmd }) => cmd === "watch")).toEqual([{ cmd: "watch", on: false }]);
  tab("Pilot");
  expect(last("watch")).toEqual({ cmd: "watch", on: true });
  expect(FakeSocket.instances).toHaveLength(1);
});

test("Touch does not stay armed behind another tab", () => {
  connected();
  press("Touch");
  expect(last()).toEqual({ cmd: "interact", on: true, run: "a" });
  tab("My PCs");
  expect(last("interact")).toEqual({ cmd: "interact", on: false });
});

test("the PC already open is shown again on the same connection", () => {
  connected();
  tab("My PCs");
  act(() => page.querySelector<HTMLButtonElement>(".recent-connect")!.click());
  expect(pilotShown()).toBe(true);
  expect(FakeSocket.instances).toHaveLength(1);
});

test("a chip per run picks it, and tells the runs of one bot apart", () => {
  connected();
  expect([...page.querySelectorAll(".chip")].map((chip) => chip.textContent))
    .toEqual(["Farm · emu-1", "Farm · emu-2", "Login"]);
  press("Farm · emu-2");
  expect(last()).toEqual({ cmd: "select", run: "b" });
});

test("a run that waits marks its chip, and the Pilot's tab from elsewhere", () => {
  connected();
  tell({ type: "status", runId: "c", cards: [{ plugin: "p", headline: "Tap 45", waits: true }], ask: null });
  expect(button("Login, waits for you").className).toContain("waits");
  expect(page.querySelector(".tab-badge")).toBeNull();
  tab("My PCs");
  expect(page.querySelector(".tab-badge")).not.toBeNull();
});

test("the shown run's parameters open from the live screen, and not when two bots share its name", () => {
  connected();
  press("Parameters");
  expect(last()).toEqual({ cmd: "params", bot: "/farm" });
  expect(page.querySelector(".overview h1")!.textContent).toBe("Farm");

  tell({ type: "runs", selected: "c", runs: RUNS });
  expect(button("Parameters")).toBeUndefined();
});

test("Back goes from a bot's page to the list, then to the live screen", () => {
  connected();
  press("Parameters");
  const back = () => act(() => { window.dispatchEvent(new PopStateEvent("popstate")); vi.advanceTimersByTime(1); });
  vi.useFakeTimers();
  try {
    tab("My PCs");
    tab("Pilot");
    act(() => { vi.advanceTimersByTime(1); });
    back();
    expect(page.querySelector(".overview")!.textContent).toContain("Bots on this PC");
    back();
    expect(page.querySelector(".overview")).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

test("a value being typed outlives a look at another tab", () => {
  connected();
  press("Parameters");
  tell({ type: "params", bot: "/farm", params: [{ key: "k", group: "G", name: "tries", description: "",
    kind: "whole", choices: [], value: "3", java: "3", changed: false }] });
  const field = page.querySelector<HTMLInputElement>(".overview input")!;
  act(() => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, "42");
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  tab("My PCs");
  tab("Pilot");
  expect(page.querySelector<HTMLInputElement>(".overview input")!.value).toBe("42");
});

test("+ lists the PC's bots", () => {
  connected();
  press("Start a bot");
  expect(page.querySelector(".overview")!.textContent).toContain("Bots on this PC");
});

test("the full screen hides the tabs until it is left", () => {
  connected();
  press("Full screen");
  expect(page.querySelector(".app")!.classList.contains("full")).toBe(true);
  press("Leave full screen");
  expect(page.querySelector(".app")!.classList.contains("full")).toBe(false);
});
