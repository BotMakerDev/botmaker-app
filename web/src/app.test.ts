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
  vi.restoreAllMocks();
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

/**
 * The Farm's page with a parameter of its own editor, and that editor asked for, on a phone of this size.
 *
 * @param first done on the live screen before
 */
function editing(first = () => {}) {
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(() => 360);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(() => 600);
  connected();
  first();
  press("Parameters");
  tell({ type: "params", bot: "/farm", params: [{ key: "k", group: "G", name: "twoStepWays", description: "First to last.",
    kind: "picker", choices: [], value: null, words: "Tap yes", java: "List.of(TAP_YES)", changed: true }] });
  press("Set Two step ways");
}
const state = (state: string, why: string | null = null) => tell({ type: "picker", bot: "/farm", param: "k", state, why });
const shown = () => page.querySelector("[role=dialog]")?.getAttribute("aria-label");

test("Set opens the parameter's editor, and leaving it asks what the parameter is now", () => {
  editing();
  expect(last()).toMatchObject({ cmd: "open-picker", bot: "/farm", param: "k", width: 360, height: 600 });
  expect(shown()).toBe("Two step ways");
  expect(page.querySelector(".picker")!.textContent).toContain("First to last.");
  state("opening");
  state("open");
  press("‹ Farm");   // no picture came yet: there is no window to close first
  expect(shown()).toBe("Farm");
  expect(sent().slice(-3)).toEqual([{ cmd: "close-picker" }, { cmd: "bots" }, { cmd: "params", bot: "/farm" }]);

  // What was changed last is kept only now.
  tell({ type: "params", bot: "/farm", params: [] });
  state("saved");
  state("ended");
  expect(last()).toEqual({ cmd: "params", bot: "/farm" });
  expect(sent().filter(({ cmd }) => cmd === "params")).toHaveLength(3);

  press("Close");
  expect(last()).toEqual({ cmd: "close-picker", done: true });
  expect(shown()).toBeUndefined();
});

test("a lost line keeps the editor open, which goes on with the next one", () => {
  vi.useFakeTimers();
  try {
    editing();
    state("opening");
    state("open");
    act(() => socket().close(1006));
    expect(shown()).toBe("Two step ways");
    expect(page.querySelector(".picker")!.textContent).toContain("Not connected. Trying again…");
    act(() => { vi.advanceTimersByTime(60_000); });
    act(() => socket().open());
    expect(last("open-picker")).toMatchObject({ bot: "/farm", param: "k" });
    expect(page.querySelector(".picker")!.textContent).not.toContain("Not connected");
    tell({ type: "bots", bots: BOTS });
    state("open");
    press("‹ Farm");
    expect(shown()).toBe("Farm");
    expect(last()).toEqual({ cmd: "params", bot: "/farm" });
  } finally {
    vi.useRealTimers();
  }
});

test("an editor left without a line leads to the live screen, and is not opened again", () => {
  vi.useFakeTimers();
  try {
    editing();
    act(() => socket().close(1006));
    press("‹ Farm");
    expect(shown()).toBeUndefined();
    act(() => { vi.advanceTimersByTime(60_000); });
    act(() => socket().open());
    expect(last("open-picker")).toBeUndefined();
  } finally {
    vi.useRealTimers();
  }
});

test("a row that ends as the next one opens asks nothing", () => {
  editing();
  state("open");
  press("‹ Farm");
  tell({ type: "params", bot: "/farm", params: [{ key: "k", group: "G", name: "twoStepWays", description: "",
    kind: "picker", choices: [], value: null, words: "Tap yes", java: "List.of(TAP_YES)", changed: true }] });
  press("Set Two step ways");
  const asked = sent().filter(({ cmd }) => cmd === "params").length;
  state("ended");
  expect(sent().filter(({ cmd }) => cmd === "params")).toHaveLength(asked);
  expect(shown()).toBe("Two step ways");
});

test("the phone's Back leaves the editor, then the bot's page, one at a time", () => {
  vi.useFakeTimers();
  try {
    editing();
    state("opening");
    const back = () => {
      let closed: boolean | undefined;
      act(() => { closed = window.botmakerBack?.(); });
      act(() => { vi.advanceTimersByTime(1); });
      return closed;
    };
    expect(back()).toBe(true);
    expect(shown()).toBe("Farm");
    expect(sent().filter(({ cmd }) => cmd === "close-picker")).toEqual([{ cmd: "close-picker" }]);
    tell({ type: "params", bot: "/farm", params: [] });
    expect(back()).toBe(true);
    expect(shown()).toBe("Bots");
    expect(back()).toBe(true);
    expect(shown()).toBeUndefined();
    expect(back()).toBe(false);
  } finally {
    vi.useRealTimers();
  }
});

test("the phone's Back reaches the editor and not what is open under it, after another tab too", () => {
  editing(() => {
    press("Menu");
    press("Log");
  });
  tab("My PCs");
  tab("Pilot");
  act(() => { window.botmakerBack?.(); });
  expect(page.querySelector(".picker")).toBeNull();
  expect(page.querySelector(".log-drawer")).not.toBeNull();
});

test("another PC does not get the editor of the last one", () => {
  const laptop = { host: "10.0.0.3", port: 8080, token: "u", secure: false };
  upsertConnection(laptop);
  editing();
  state("open");
  tab("My PCs");
  act(() => [...page.querySelectorAll<HTMLButtonElement>(".recent-connect")]
    .find((one) => one.textContent!.includes(laptop.host))!.click());
  act(() => socket().open());
  expect(FakeSocket.instances).toHaveLength(2);
  expect(shown()).toBeUndefined();
  expect(last("open-picker")).toBeUndefined();
});

test("why the last change was not kept is told on the bot's page", () => {
  editing();
  state("open");
  press("‹ Farm");
  state("refused", "It was changed on the computer meanwhile.");
  expect(page.querySelector(".notice")!.textContent).toBe("It was changed on the computer meanwhile.");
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
