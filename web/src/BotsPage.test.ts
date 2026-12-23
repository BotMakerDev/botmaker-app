import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { BotsPage } from "./BotsPage";
import { NO_SETUP, nameInWords, type BotSetup } from "./botSetup";
import type { BotParam } from "./types";

const FARMER = { id: "/farmer", name: "Farmer" };

function param(name: string, kind: string, value: string | null, more: Partial<BotParam> = {}): BotParam {
  return {
    key: `me:farmer#${name}`, group: "Farming", name, description: "", kind, choices: [], value,
    java: value ?? "", changed: false, ...more,
  };
}

let root: Root;
let page: HTMLElement;
const onShow = vi.fn();
const onSet = vi.fn();
const onEdit = vi.fn();
const onStart = vi.fn();
const onClose = vi.fn();

function show(setup: Partial<BotSetup>, running: string[] = []) {
  act(() => root.render(createElement(BotsPage, {
    setup: { ...NO_SETUP, bots: [FARMER], ...setup }, running, onShow, onSet, onEdit, onStart, onClose,
  })));
}

const button = (words: string) =>
  [...page.querySelectorAll("button")].find((one) => (one.getAttribute("aria-label") ?? one.textContent)!.includes(words))!;

function type(field: HTMLInputElement | HTMLSelectElement, value: string) {
  const own = field instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
  act(() => {
    Object.getOwnPropertyDescriptor(own, "value")!.set!.call(field, value);
    field.dispatchEvent(new Event(field instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }));
  });
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.clearAllMocks();
  page = document.body.appendChild(document.createElement("div"));
  root = createRoot(page);
});

afterEach(() => {
  act(() => root.unmount());
  page.remove();
  vi.unstubAllGlobals();
});

test("the list opens a bot by the host's id", () => {
  show({});
  act(() => button("Farmer").click());
  expect(onShow).toHaveBeenCalledExactlyOnceWith("/farmer");
});

test("a number is saved only when it is one, as it was typed", () => {
  show({ bot: "/farmer", params: [param("rounds", "whole", "3")] });
  const field = page.querySelector("input")!;
  expect(field.value).toBe("3");
  expect(button("Save")).toBeUndefined();

  type(field, "many");
  expect(button("Save").disabled).toBe(true);
  type(field, "12");
  act(() => button("Save").click());
  expect(onSet).toHaveBeenCalledExactlyOnceWith("me:farmer#rounds", "12");
});

test("a refusal keeps what was typed, a taken value is the new start", () => {
  const rounds = param("rounds", "whole", "3");
  show({ bot: "/farmer", params: [rounds] });
  type(page.querySelector("input")!, "9999999999");
  show({ bot: "/farmer", params: [rounds], refused: "“9999999999” is not a value of rounds." });
  expect(page.querySelector("input")!.value).toBe("9999999999");
  expect(page.querySelector("[role=alert]")!.textContent).toContain("is not a value of rounds");

  show({ bot: "/farmer", params: [{ ...rounds, value: "7", changed: true }] });
  expect(page.querySelector("input")!.value).toBe("7");
  act(() => button("Back to the author").click());
  expect(onSet).toHaveBeenCalledExactlyOnceWith("me:farmer#rounds");
});

test("a yes or no, a choice and an emptied text are sent as they are picked", () => {
  show({
    bot: "/farmer",
    params: [
      param("sell", "yes-no", "false"),
      param("pace", "choice", "SLOW", { choices: ["FAST", "SLOW"] }),
      param("name", "text", "north"),
    ],
  });
  act(() => button("Sell: No").click());
  expect(onSet).not.toHaveBeenCalled();
  act(() => button("Sell: Yes").click());
  type(page.querySelector("select")!, "FAST");
  type(page.querySelector("input")!, "");
  act(() => button("Save").click());
  expect(onSet.mock.calls).toEqual([
    ["me:farmer#sell", "true"], ["me:farmer#pace", "FAST"], ["me:farmer#name", ""],
  ]);
});

test("a secret, a type only the PC edits and an unknown kind are only read", () => {
  show({
    bot: "/farmer",
    params: [
      param("key", "secret", null),
      param("places", "pc-only", null, { java: "List.of(\"north\")", words: "north" }),
      param("later", "colour", null, { java: "Color.RED" }),
    ],
  });
  expect(page.querySelectorAll("input, select, textarea")).toHaveLength(0);
  expect(button("Set")).toBeUndefined();
  expect(page.textContent).toContain("A secret is set on the PC");
  expect(page.textContent).toContain("north");
  expect(page.textContent).toContain("Set it on the PC, in Studio.");
});

test("a type with an editor of its own says its value in words, and Set opens it", () => {
  const ways = param("twoStepWays", "picker", null, { java: "List.of(TwoStepWay.TAP_YES)", words: "Tap yes" });
  show({ bot: "/farmer", params: [ways, param("place", "picker", null, { java: "Place.of(\"emu\")" })] });
  expect([...page.querySelectorAll(".param b")].map((name) => name.textContent)).toEqual(["Two step ways", "Place"]);
  expect([...page.querySelectorAll(".param-value")].map((value) => value.textContent))
    .toEqual(["Tap yes", "As its author set it"]);
  act(() => button("Set Two step ways").click());
  expect(onEdit).toHaveBeenCalledExactlyOnceWith(ways);
  show({ bot: "/farmer", params: [ways], asking: true });
  expect(button("Set Two step ways").disabled).toBe(true);
});

test("no value is shown as the bot's Java, by an older PC either", () => {
  const java = "Duration.ofMinutes(5)";
  show({
    bot: "/farmer",
    params: ["text", "whole", "yes-no", "choice", "picker", "pc-only", "colour"].map((kind, i) =>
      param(`p${i}`, kind, null, { java, changed: i % 2 === 0 })),
  });
  expect(page.textContent).not.toContain("Duration");
  expect(page.textContent).toContain("Now: Set by you");
  expect(page.textContent).toContain("Now: As its author set it");
});

test("a name is read as words", () => {
  expect(["twoStepWays", "TWO_STEP_WAYS", "gameURL", "URLOfGame", "account2", "élanVital", "x"].map(nameInWords))
    .toEqual(["Two step ways", "Two step ways", "Game URL", "URL of game", "Account2", "Élan vital", "X"]);
});

test("a bot that runs says when a change counts", () => {
  show({ bot: "/farmer", params: [] }, ["Miner"]);
  expect(page.textContent).not.toContain("next run");
  show({ bot: "/farmer", params: [] }, ["Miner", "Farmer"]);
  expect(page.textContent).toContain("A change here applies to its next run");
});

test("nothing is pressed twice while the PC answers", () => {
  const params = [param("sell", "yes-no", "false")];
  show({ bot: "/farmer", params, asking: true });
  expect(button("Start Farmer").disabled).toBe(true);
  expect(button("Sell: Yes").disabled).toBe(true);
  show({ bot: "/farmer", params, starting: "/farmer" });
  expect(button("Starting…").disabled).toBe(true);
  show({ bot: "/farmer", params });
  act(() => button("Start Farmer").click());
  expect(onStart).toHaveBeenCalledOnce();
});
