import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { PickerPage } from "./PickerPage";
import type { Picker, PickerFacts, PickerField } from "./picker";

/** A parameter's own editor on the phone: the picture, the finger on it, the text box and what it says of the PC. */

const SIZE = { width: 360, height: 600, scale: 2, dark: false };
const NAME: PickerField = { id: 4, x: 20, y: 100, width: 200, height: 30, text: "Farm", lines: false };
const NOTES: PickerField = { id: 5, x: 20, y: 500, width: 200, height: 60, text: "one\ntwo", lines: true };

let root: Root;
let page: HTMLElement;
/** The size of the page's part for the picture, and where the picture itself is shown. */
let stage: { width: number; height: number };
let shown: { left: number; top: number; width: number; height: number };

const finger = vi.fn();
const typed = vi.fn();
const back = vi.fn();
const onOpen = vi.fn();
const onLeave = vi.fn();
const pictureRef = { current: { width: 720, height: 1200 } as ImageBitmap | null };

const facts = (more: Partial<PickerFacts> = {}): PickerFacts => (
  { picture: 1, width: 360, height: 600, title: "", hidden: false, fields: [NAME, NOTES], ...more });
const picker = (more: Partial<Picker> = {}): Picker => (
  { bot: "/farm", param: "ROUTE", page: SIZE, phase: "open", why: null, note: null, facts: facts(), ...more });

function show(of: Picker | null, offline: string | null = null) {
  act(() => root.render(createElement(PickerPage, {
    bot: "Farm", name: "Two step ways", description: "What it tries first.", picker: of,
    picking: { pictureRef, finger, type: typed, back }, offline, visible: true, onOpen, onLeave,
  })));
}

const canvas = () => page.querySelector("canvas")!;
const text = () => page.querySelector<HTMLInputElement | HTMLTextAreaElement>(".picker-type input, .picker-type textarea");
const button = (words: string) => [...page.querySelectorAll("button")]
  .find((one) => (one.getAttribute("aria-label") ?? one.textContent)!.includes(words))!;

function touch(kind: "down" | "move" | "up" | "cancel", x: number, y: number, pointerId = 1) {
  act(() => {
    const event = new MouseEvent(`pointer${kind}`, { bubbles: true, clientX: x, clientY: y });
    canvas().dispatchEvent(Object.assign(event, { pointerId }));
  });
}
function tap(x: number, y: number) {
  touch("down", x, y);
  touch("up", x, y);
}
function write(value: string) {
  const field = text()!;
  const own = field instanceof HTMLTextAreaElement ? HTMLTextAreaElement : HTMLInputElement;
  act(() => {
    Object.getOwnPropertyDescriptor(own.prototype, "value")!.set!.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
function resize(width: number, height: number) {
  stage = { width, height };
  act(() => { window.dispatchEvent(new Event("resize")); });
}
function systemBack() {
  act(() => { vi.advanceTimersByTime(1); });   // what is open is on the history by then
  act(() => { window.dispatchEvent(new PopStateEvent("popstate")); vi.advanceTimersByTime(1); });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("devicePixelRatio", 2);
  vi.clearAllMocks();
  stage = { width: 360, height: 600 };
  shown = { left: 0, top: 0, width: 360, height: 600 };
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(() => stage.width);
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(() => stage.height);
  vi.spyOn(HTMLCanvasElement.prototype, "offsetWidth", "get").mockImplementation(() => 360);
  vi.spyOn(HTMLCanvasElement.prototype, "offsetHeight", "get").mockImplementation(() => 600);
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(() => null);
  vi.spyOn(HTMLCanvasElement.prototype, "getBoundingClientRect").mockImplementation(() => shown as DOMRect);
  page = document.body.appendChild(document.createElement("div"));
  root = createRoot(page);
});

afterEach(async () => {
  act(() => root.unmount());
  await vi.advanceTimersByTimeAsync(20);   // takes its entry off the history, which hears of it later
  page.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

test("it opens at the size it has on this phone", () => {
  show(null);
  expect(onOpen).toHaveBeenCalledExactlyOnceWith(SIZE);
  expect(page.textContent).toContain("Opening on your PC");
  expect(page.querySelector("canvas")).toBeNull();
});

test("a sharp and tall phone asks for no larger a picture than the PC draws", () => {
  vi.stubGlobal("devicePixelRatio", 4);
  stage = { width: 800, height: 2000 };
  show(null);
  expect(onOpen).toHaveBeenCalledExactlyOnceWith({ width: 800, height: 2000, scale: 2, dark: false });
});

test("a tap is a down and an up where the finger is on the picture, shrunk or zoomed", () => {
  show(picker());
  tap(300, 300);
  shown = { left: 90, top: 50, width: 180, height: 300 };
  tap(180, 200);
  shown = { left: -360, top: -600, width: 720, height: 1200 };
  tap(0, 0);
  expect(finger.mock.calls).toEqual([
    ["down", 300, 300], ["up", 300, 300],
    ["down", 180, 300], ["up", 180, 300],
    ["down", 180, 300], ["up", 180, 300],
  ]);
  expect(text()).toBeNull();
});

test("a thumb that rolls is still a tap, and a drag follows the finger without flooding the line", () => {
  show(picker());
  touch("down", 300, 300);
  touch("move", 303, 301);
  touch("up", 303, 301);
  expect(finger.mock.calls).toEqual([["down", 300, 300], ["up", 300, 300]]);

  finger.mockClear();
  touch("down", 300, 300);
  for (let y = 290; y >= 200; y -= 10) touch("move", 300, y);
  expect(finger.mock.calls).toEqual([["down", 300, 300], ["move", 300, 290]]);
  act(() => { vi.advanceTimersByTime(100); });
  expect(finger).toHaveBeenLastCalledWith("move", 300, 200);
  touch("move", 300, 190);
  touch("up", 300, 180);
  expect(finger).toHaveBeenLastCalledWith("up", 300, 180);
  const calls = finger.mock.calls.length;
  act(() => { vi.advanceTimersByTime(100); });
  expect(finger).toHaveBeenCalledTimes(calls);
});

test("a second finger takes the first one's touch back and zooms", () => {
  show(picker());
  touch("down", 100, 300, 1);
  touch("down", 200, 300, 2);
  expect(finger.mock.calls).toEqual([["down", 100, 300], ["cancel", 100, 300]]);
  touch("move", 300, 300, 2);
  expect(canvas().style.transform).toContain("scale(2)");
  touch("up", 300, 300, 2);
  touch("move", 120, 320, 1);
  touch("up", 120, 320, 1);
  expect(finger).toHaveBeenCalledTimes(2);
  expect(text()).toBeNull();
  tap(300, 300);
  expect(finger).toHaveBeenCalledTimes(4);
});

test("a finger left on a picture that goes is called back, and the next one is the first again", () => {
  show(picker());
  touch("down", 100, 300, 1);
  show(picker({ facts: facts({ picture: 2, hidden: true, fields: [] }) }));
  expect(finger.mock.calls).toEqual([["down", 100, 300], ["cancel", 100, 300]]);
  show(picker({ facts: facts({ picture: 3 }) }));
  tap(300, 300);
  expect(finger.mock.calls.slice(2)).toEqual([["down", 300, 300], ["up", 300, 300]]);
});

test("a finger the phone takes away is called back", () => {
  show(picker());
  touch("down", 100, 110);
  touch("cancel", 100, 110);
  expect(finger.mock.calls).toEqual([["down", 100, 110], ["cancel", 100, 110]]);
  expect(text()).toBeNull();
});

test("a tap in a field opens the text box with its text, and Done sends the whole of it once", () => {
  show(picker());
  tap(100, 110);
  expect(finger).toHaveBeenCalledTimes(2);
  expect(text()!.value).toBe("Farm");
  write("Farm of the north");
  expect(typed).not.toHaveBeenCalled();
  act(() => button("Done").click());
  expect(typed).toHaveBeenCalledExactlyOnceWith(4, "Farm of the north");
  expect(text()).toBeNull();
});

test("the mouse press a browser makes of a tap does not take the keyboard from the text box", () => {
  show(picker());
  tap(100, 110);
  expect(document.activeElement).toBe(text());
  const press = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
  act(() => { canvas().dispatchEvent(press); });
  expect(press.defaultPrevented).toBe(true);
});

test("a text left as it was is not sent, and a field of several lines keeps them", () => {
  show(picker());
  tap(100, 530);
  expect(text()).toBeInstanceOf(HTMLTextAreaElement);
  expect(text()!.value).toBe("one\ntwo");
  act(() => button("Done").click());
  expect(typed).not.toHaveBeenCalled();
  expect(text()).toBeNull();
});

test("a tap on the picture while typing is Done, and touches nothing there", () => {
  show(picker());
  tap(100, 110);
  write("North");
  finger.mockClear();
  tap(300, 300);
  expect(typed).toHaveBeenCalledExactlyOnceWith(4, "North");
  expect(finger).not.toHaveBeenCalled();
  expect(text()).toBeNull();
});

test("the keyboard coming up asks for no other picture", () => {
  show(null);
  show(picker());
  tap(100, 530);
  resize(360, 200);
  expect(onOpen).toHaveBeenCalledOnce();
  expect(text()).not.toBeNull();
});

test("turning the phone asks for the new size and keeps the text being typed, for the same field drawn anew", () => {
  show(null);
  show(picker());
  tap(100, 110);
  write("North");
  resize(640, 320);
  expect(onOpen).toHaveBeenCalledTimes(2);
  expect(onOpen.mock.calls[1][0]).toMatchObject({ width: 640 });

  show(picker({ phase: "opening", facts: null }));
  expect(text()!.value).toBe("North");
  expect(button("Done").disabled).toBe(true);
  show(picker({ facts: facts({ fields: [{ ...NAME, id: 11 }, { ...NOTES, id: 12 }] }) }));
  act(() => button("Done").click());
  expect(typed).toHaveBeenCalledExactlyOnceWith(11, "North");
});

test("a field the PC kept over a turn is known by its number, wherever it is and whatever it says", () => {
  show(picker());
  tap(100, 110);
  write("North");
  show(picker({ phase: "opening", facts: null }));
  show(picker({ facts: facts({ fields: [{ ...NOTES, id: 12 }, { ...NAME, text: "Barn" }] }) }));
  expect(page.textContent).not.toContain("not on the page any more");
  act(() => button("Done").click());
  expect(typed).toHaveBeenCalledExactlyOnceWith(4, "North");
});

test("a text whose field did not come back is kept, and sent nowhere", () => {
  show(picker());
  tap(100, 110);
  write("North");
  show(picker({ phase: "opening", facts: null }));
  show(picker({ facts: facts({ fields: [{ ...NAME, id: 11, text: "Other" }] }) }));
  expect(text()!.value).toBe("North");
  expect(button("Done").disabled).toBe(true);
  expect(page.textContent).toContain("not on the page any more");
});

test("a field that only scrolled away still takes its text", () => {
  show(picker());
  tap(100, 110);
  write("North");
  show(picker({ facts: facts({ picture: 2, fields: [NOTES] }) }));
  act(() => button("Done").click());
  expect(typed).toHaveBeenCalledExactlyOnceWith(4, "North");
});

test("Back closes the text box, then a window of the editor, then the page", () => {
  show(picker({ facts: facts({ title: "Choose a game" }) }));
  expect(page.querySelector("h1")!.textContent).toBe("Choose a game");
  tap(100, 110);
  write("North");
  systemBack();
  expect(text()).toBeNull();
  expect(typed).not.toHaveBeenCalled();
  expect(back).not.toHaveBeenCalled();

  act(() => button("‹ Farm").click());
  expect(back).toHaveBeenCalledOnce();
  expect(onLeave).not.toHaveBeenCalled();

  show(picker({ facts: facts({ picture: 2 }) }));
  act(() => button("‹ Farm").click());
  expect(onLeave).toHaveBeenCalledOnce();
});

test("the phone's Back asks the PC, which knows of a list hanging open, and leaves once it closed the row", () => {
  show(picker());
  systemBack();
  expect(back).toHaveBeenCalledOnce();
  expect(onLeave).not.toHaveBeenCalled();
  show(picker({ phase: "ended" }));
  expect(onLeave).toHaveBeenCalledOnce();
});

test("Back leaves a PC that does not answer it", () => {
  show(picker({ facts: facts({ title: "Choose a game" }) }));
  act(() => button("‹ Farm").click());
  act(() => { vi.advanceTimersByTime(2000); });
  act(() => button("‹ Farm").click());
  expect(back).toHaveBeenCalledOnce();
  expect(onLeave).toHaveBeenCalledOnce();
});

test("a lost line greys the picture, drops touches and leaves at the first Back", () => {
  show(picker({ phase: "opening" }), "Not connected. Trying again…");
  expect(page.textContent).toContain("Not connected. Trying again…");
  expect(page.querySelector(".picker-stage")!.className).toContain("stale");
  tap(100, 110);
  expect(finger).not.toHaveBeenCalled();
  expect(text()).toBeNull();
  systemBack();
  expect(back).not.toHaveBeenCalled();
  expect(onLeave).toHaveBeenCalledOnce();
});

test("a text typed as the line drops waits for it", () => {
  show(picker());
  tap(100, 110);
  write("North");
  const last = picker().facts;
  show(picker({ phase: "opening", facts: last }), "Not connected. Trying again…");
  expect(button("Done").disabled).toBe(true);
  tap(300, 300);
  expect(text()!.value).toBe("North");
  // Open again, its new picture still on the way: the old one's numbers are of a program that may be gone.
  show(picker({ facts: last }));
  expect(button("Done").disabled).toBe(true);
  show(picker({ facts: facts({ fields: [{ ...NAME, id: 1 }, NOTES] }) }));
  act(() => button("Done").click());
  expect(typed).toHaveBeenCalledExactlyOnceWith(1, "North");
});

test("what was kept, and what was not and why, is said", () => {
  show(picker({ note: { kind: "saved", why: null } }));
  expect(page.querySelector(".picker-tag")!.textContent).toBe("✓ Saved");
  show(picker({ note: { kind: "refused", why: "A game is needed." } }));
  expect(page.querySelector(".picker-tag")!.textContent).toBe("Not saved");
  expect(page.querySelector("[role=alert]")!.textContent).toContain("A game is needed.");
  tap(300, 300);
  expect(page.querySelector("[role=alert]")!.textContent).toContain("A game is needed.");
});

test("a line of the PC is there until the next touch", () => {
  const said = picker({ note: { kind: "said", why: "“abc” was not accepted here." } });
  show(said);
  expect(page.textContent).toContain("“abc” was not accepted here.");
  tap(300, 300);
  expect(page.textContent).not.toContain("was not accepted here");
  show(picker({ note: { kind: "said", why: "“abc” was not accepted here." } }));
  expect(page.textContent).toContain("“abc” was not accepted here.");
});

test("a password's window has no picture, only the way back from it", () => {
  show(picker({ facts: facts({ hidden: true, fields: [] }) }));
  expect(page.querySelector("canvas")).toBeNull();
  expect(page.textContent).toContain("This part is set on the PC.");
  act(() => button("Go back").click());
  expect(back).toHaveBeenCalledOnce();
});

test("one that stopped says why and opens again", () => {
  show(null);
  show(picker({ phase: "ended", why: "It took too much memory." }));
  expect(page.textContent).toContain("It took too much memory.");
  expect(onLeave).not.toHaveBeenCalled();
  tap(300, 300);
  expect(finger).not.toHaveBeenCalled();
  onOpen.mockClear();
  act(() => button("Open again").click());
  expect(onOpen).toHaveBeenCalledExactlyOnceWith(SIZE);
});
