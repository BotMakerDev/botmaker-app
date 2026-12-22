import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { BotsPage } from "./BotsPage";
import { NO_SETUP, type BotSetup } from "./botSetup";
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
const onStart = vi.fn();
const onClose = vi.fn();

function show(setup: Partial<BotSetup>, running: string[] = []) {
  act(() => root.render(createElement(BotsPage, {
    setup: { ...NO_SETUP, bots: [FARMER], ...setup }, running, onShow, onSet, onStart, onClose,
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
  act(() => button("sell: No").click());
  expect(onSet).not.toHaveBeenCalled();
  act(() => button("sell: Yes").click());
  type(page.querySelector("select")!, "FAST");
  type(page.querySelector("input")!, "");
  act(() => button("Save").click());
  expect(onSet.mock.calls).toEqual([
    ["me:farmer#sell", "true"], ["me:farmer#pace", "FAST"], ["me:farmer#name", ""],
  ]);
});

test("a secret, a type with an editor of its own and an unknown kind are only read", () => {
  show({
    bot: "/farmer",
    params: [
      param("key", "secret", null),
      param("places", "pc-only", null, { java: "List.of(\"north\")" }),
      param("later", "colour", null, { java: "Color.RED" }),
    ],
  });
  expect(page.querySelectorAll("input, select, textarea")).toHaveLength(0);
  expect(page.textContent).toContain("A secret is set on the PC");
  expect(page.textContent).toContain("List.of(\"north\")");
  expect(page.textContent).toContain("Color.RED");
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
  expect(button("sell: Yes").disabled).toBe(true);
  show({ bot: "/farmer", params, starting: "/farmer" });
  expect(button("Starting…").disabled).toBe(true);
  show({ bot: "/farmer", params });
  act(() => button("Start Farmer").click());
  expect(onStart).toHaveBeenCalledOnce();
});
