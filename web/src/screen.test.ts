import { act, createElement, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { Overview } from "./Overview";
import { RunControls } from "./RunControls";
import { StatusLine } from "./StatusLine";
import { LINGER_MS, useTurn, type Turn } from "./useTurn";
import { RETRY_MS, YourTurn } from "./YourTurn";
import type { ControlCmd, RunEntry, RunState, RunStatusInfo, StatusCard } from "./types";

/** The parts of the stream screen: what each shows for a state, and what a touch on it sends. */

const run = (id: string, bot: string, instance: string, state: RunState = "running"): RunEntry =>
  ({ id, bot, instance, state, startedMillis: 0 });

const RUNS = [run("a", "Farm", "emu-1"), run("b", "Farm", "emu-2"), run("c", "Login", "Pixel 5", "stopped")];

let host: HTMLDivElement;
let unmount: () => void = () => {};

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
});
afterEach(() => unmount());

function render(element: ReactElement) {
  host = document.createElement("div");
  document.body.appendChild(host);
  const root = createRoot(host);
  act(() => root.render(element));
  unmount = () => {
    unmount = () => {};
    act(() => root.unmount());
    host.remove();
  };
}

const find = <T extends Element>(selector: string) => host.querySelector<T>(selector)!;
const click = (selector: string) => act(() => find<HTMLElement>(selector).click());

describe("the three buttons", () => {
  function controls(runState: RunState, shownRun: string | null = "a") {
    const sent: ControlCmd[] = [];
    render(createElement(RunControls, {
      connected: true, runState, shownRun, send: (cmd) => sent.push(cmd), touch: false, onTouch: () => {},
      onParams: null, onFull: () => {},
    }));
    return sent;
  }

  test("a stopped run offers Start, which names no run, and nothing to pause", () => {
    const sent = controls("stopped");
    expect(find(".run-toggle").textContent).toContain("Start");
    expect(find<HTMLButtonElement>(".pause-toggle").disabled).toBe(true);
    click(".run-toggle");
    expect(sent).toEqual([{ cmd: "start" }]);
  });

  test("a running run is stopped or paused by name", () => {
    const sent = controls("running");
    click(".run-toggle");
    click(".pause-toggle");
    expect(sent).toEqual([{ cmd: "stop", run: "a" }, { cmd: "pause", run: "a" }]);
  });

  test("a paused run offers Resume, and a host without a list is named no run", () => {
    const sent = controls("paused", null);
    expect(find(".pause-toggle").textContent).toContain("Resume");
    click(".pause-toggle");
    expect(sent).toEqual([{ cmd: "resume" }]);
  });
});

describe("the status line", () => {
  function line(runs: RunEntry[], shownRun: string | null, menuOpen = false) {
    const picked: string[] = [];
    render(createElement(StatusLine, {
      status: "connected", runState: "paused", reason: "The game window is closed.", runs, shownRun,
      pcName: "Desk", onPcs: () => picked.push("pcs"), onPick: (id) => picked.push(id), onOverview: () => {}, menu: [{ label: "Fit", run: () => {} }], menuOpen,
      onMenu: () => {},
    }));
    return picked;
  }

  const drag = (selector: string, dx: number, dy: number) => act(() => {
    const target = find(selector);
    target.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, clientX: 200, clientY: 10 }));
    target.dispatchEvent(new MouseEvent("pointerup", { bubbles: true, clientX: 200 + dx, clientY: 10 + dy }));
  });

  test("shows the state, why, the run's name and how many runs there are", () => {
    line(RUNS, "a");
    expect(find(".word").textContent).toBe("Paused");
    expect(find(".why").textContent).toBe("The game window is closed.");
    expect(find(".name b").textContent).toBe("Farm · emu-1");
    expect(find(".pill").textContent).toBe("▦ 3 runs");
  });

  test("with one run has no pill", () => {
    line([RUNS[0]], "a");
    expect(host.querySelector(".pill")).toBeNull();
  });

  test("offers the one listed run while none is shown, and names none", () => {
    line([RUNS[0]], null);
    expect(find(".name b").textContent).toBe("BotMaker");
    expect(find(".pill").textContent).toBe("▦ 1 run");
  });

  test("takes no swipe from the open menu or from what closes it", () => {
    const picked = line(RUNS, "a", true);
    drag(".menu-away", -80, 0);
    drag(".menu", -80, 0);
    expect(picked).toEqual([]);
  });

  test("moves along the bot's runs on a sideways swipe only", () => {
    const picked = line(RUNS, "a");
    drag(".name", -80, 5);
    drag(".name", -10, 0);
    drag(".name", -80, 60);
    drag(".name", 80, 0);
    expect(picked).toEqual(["b"]);
  });

  test("does not take a drag that began on a button for a swipe", () => {
    const picked = line(RUNS, "a");
    drag(".pill", -80, 0);
    expect(picked).toEqual([]);
  });
});

describe("the overview", () => {
  function overview(thumbs: Record<string, string>, statuses: Record<string, RunStatusInfo> = {}) {
    const sent: ControlCmd[] = [];
    const picked: string[] = [];
    render(createElement(Overview, {
      runs: RUNS, shownRun: "a", thumbs, statuses, frameRef: { current: null }, send: (cmd) => sent.push(cmd),
      onPick: (id) => picked.push(id), onClose: () => {},
    }));
    return { sent, picked };
  }

  test("asks for thumbnails only while it is open", () => {
    const { sent } = overview({});
    expect(sent).toEqual([{ cmd: "overview", on: true }]);
    unmount();
    expect(sent).toEqual([{ cmd: "overview", on: true }, { cmd: "overview", on: false }]);
  });

  test("groups the runs by bot and draws no picture for a stopped one", () => {
    overview({ b: "data:image/jpeg;base64,Qg==", c: "data:image/jpeg;base64,Qw==" });
    expect([...host.querySelectorAll("h2")].map((h) => h.textContent))
      .toEqual(["Farm 2 running", "Login 1 stopped"]);
    expect(host.querySelectorAll(".tile img")).toHaveLength(1);
    expect(find(".tile.selected .label").textContent).toBe("emu-1");
  });

  test("a tile picks its run", () => {
    const { picked } = overview({});
    click(".tile:not(.selected)");
    expect(picked).toEqual(["b"]);
  });

  test("a run that waits on you comes first in its bot, amber, with its card's headline", () => {
    const card = { plugin: "sdk", headline: "Tap 64 on your phone", done: 0, total: 0, facts: [], picture: null, waits: true };
    overview({}, { b: { cards: [card], ask: null } });
    const farm = [...host.querySelectorAll("section")][0];
    expect([...farm.querySelectorAll(".tile .label")].map((l) => l.textContent)).toEqual(["emu-2", "emu-1"]);
    expect(find(".tile.waits .wait-headline").textContent).toBe("⏳ Tap 64 on your phone");
  });
});

const waits = (headline: string, caption: string | null = null): StatusCard => ({
  plugin: "sdk", headline, done: 0, total: 0, facts: [], waits: true,
  picture: caption === null ? null : { data: "Qg==", mime: "image/png", caption },
});

describe("your turn", () => {
  const ask = (kind: string, choices: string[] = []) => ({ id: 7, kind, prompt: "Which number?", choices });
  function page(info: RunStatusInfo, props: { touch?: boolean; takesKeys?: boolean; picture?: boolean } = {}) {
    const answered: string[] = [];
    const sent: ControlCmd[] = [];
    render(createElement(YourTurn, {
      info, bot: "Login", touch: true, backgroundInput: true, takesKeys: true, picture: true, ...props,
      onAnswer: (id, value) => answered.push(`${id}=${value}`), send: (cmd) => sent.push(cmd), onClose: () => {},
    }));
    return { answered, sent };
  }
  const card = (info: RunStatusInfo) => page(info).answered;

  function type(value: string) {
    const input = find<HTMLInputElement>("#turn-text");
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
  }

  test("a wait's text is typed whole on the bot's screen, and the field empties", () => {
    const { sent } = page({ cards: [waits("Type the code, then press Next.")], ask: null });
    expect(find("h1").textContent).toBe("Type the code, then press Next.");
    type("482913");
    click(".answer button.main");
    expect(sent).toEqual([{ cmd: "input", kind: "text", text: "482913" }]);
    expect(find<HTMLInputElement>("#turn-text").value).toBe("");
  });

  test("nothing is typed before touches reach the bot, and what was typed stays", () => {
    const { sent } = page({ cards: [waits("Type the code.")], ask: null }, { touch: false });
    type("482913");
    click(".answer button.main");
    expect(sent).toEqual([]);
    expect(find<HTMLInputElement>("#turn-text").value).toBe("482913");
  });

  test("a host that takes no keys is offered no field", () => {
    page({ cards: [waits("Tap 45 on your phone.")], ask: null }, { takesKeys: false });
    expect(host.querySelector(".answer")).toBeNull();
  });

  test("a picture is shown for its caption, and one of the screen only when the screen is not", () => {
    page({ cards: [waits("Tap the number.", "45")], ask: null });
    expect(find<HTMLImageElement>(".turn-picture").alt).toBe("45");
    unmount();
    page({ cards: [waits("Type the code.", "")], ask: null });
    expect(host.querySelector(".turn-picture")).toBeNull();
    unmount();
    page({ cards: [waits("Type the code.", "")], ask: null }, { picture: false });
    expect(host.querySelector(".turn-picture")).not.toBeNull();
  });

  test("a question is the title, unless the wait says more", () => {
    page({ cards: [], ask: ask("text") });
    expect(find("h1").textContent).toBe("Which number?");
    expect(host.querySelector(".ask-prompt")).toBeNull();
    unmount();
    page({ cards: [waits("Look at your phone.")], ask: ask("text") });
    expect(find("h1").textContent).toBe("Look at your phone.");
    expect(find(".ask-prompt").textContent).toBe("Which number?");
  });

  test("a choice is answered once, whichever button is pressed after", () => {
    const answered = card({ cards: [], ask: ask("choice", ["12", "64"]) });
    const buttons = [...host.querySelectorAll<HTMLButtonElement>(".answer button")];
    act(() => buttons[1].click());
    act(() => buttons[0].click());
    expect(answered).toEqual(["7=64"]);
    expect(buttons.every((b) => b.disabled)).toBe(true);
  });

  test("an ask still open after its answer was refused may be answered again", () => {
    vi.useFakeTimers();
    try {
      const answered = card({ cards: [], ask: ask("yes-no") });
      act(() => find<HTMLButtonElement>(".answer button").click());
      act(() => vi.advanceTimersByTime(RETRY_MS));
      act(() => find<HTMLButtonElement>(".answer button").click());
      expect(answered).toEqual(["7=true", "7=true"]);
    } finally {
      vi.useRealTimers();
    }
  });

  test("a whole number is sent only when it is one", () => {
    const answered = card({ cards: [], ask: ask("whole") });
    expect(find<HTMLButtonElement>(".answer button").disabled).toBe(true);
    expect(answered).toEqual([]);
  });
});

describe("when the page of your turn is open", () => {
  let turn: Turn;
  let root: ReturnType<typeof createRoot>;
  function Probe({ run, info }: { run: string; info: RunStatusInfo | undefined }) {
    turn = useTurn(run, info);
    return null;
  }
  const tells = (run: string, info: RunStatusInfo | undefined) =>
    act(() => root.render(createElement(Probe, { run, info })));
  const waiting = (headline: string): RunStatusInfo => ({ cards: [waits(headline)], ask: null });
  const working = (): RunStatusInfo => ({ cards: [{ ...waits("Signing in"), waits: false }], ask: null });

  beforeEach(() => {
    vi.useFakeTimers();
    root = createRoot(document.createElement("div"));
    unmount = () => {
      unmount = () => {};
      act(() => root.unmount());
      vi.useRealTimers();
    };
  });

  test("it opens for a wait, stays through a blank frame and closes once the run goes on", () => {
    tells("a", working());
    expect(turn.open).toBe(false);
    tells("a", waiting("Type the code."));
    expect(turn.open).toBe(true);
    tells("a", working());
    act(() => vi.advanceTimersByTime(LINGER_MS / 2));
    expect(turn.info?.cards[0].headline).toBe("Type the code.");
    tells("a", working());
    act(() => vi.advanceTimersByTime(LINGER_MS / 2));
    expect(turn.open).toBe(false);
    expect(turn.info).toBeNull();
  });

  test("once left it stays closed for that wait, opens again on asking, and for another wait", () => {
    tells("a", waiting("Type the code."));
    act(() => turn.leave());
    tells("a", waiting("Type the code."));
    expect(turn.open).toBe(false);
    expect(turn.info).not.toBeNull();
    act(() => turn.reopen());
    expect(turn.open).toBe(true);
    act(() => turn.leave());
    tells("a", waiting("Tap 45."));
    expect(turn.open).toBe(true);
  });

  test("a number sent again under the same words opens it again, one not read does not", () => {
    const tap = (caption: string): RunStatusInfo => ({ cards: [waits("Tap the number.", caption)], ask: null });
    tells("a", tap("45"));
    act(() => turn.leave());
    tells("a", tap(""));
    expect(turn.open).toBe(false);
    tells("a", tap("12"));
    expect(turn.open).toBe(true);
  });

  test("an answered question closes its page at once", () => {
    tells("a", { cards: [], ask: { id: 7, kind: "text", prompt: "Which number?", choices: [] } });
    expect(turn.open).toBe(true);
    tells("a", undefined);
    expect(turn.open).toBe(false);
  });

  test("another run on screen takes the last one's page away at once", () => {
    tells("a", waiting("Type the code."));
    tells("b", working());
    expect(turn.open).toBe(false);
  });
});
