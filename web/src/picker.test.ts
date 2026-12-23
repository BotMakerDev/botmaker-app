import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { PickerSession, readPicture, type Picker, type PickerPage } from "./picker";
import type { PickerCmd } from "./types";

/** jsdom decodes no picture: each decode here ends when the test says so. */
class FakeBitmap {
  closed = false;
  close() {
    this.closed = true;
  }
}

const FARMER = "/home/me/BotMakerProjects/Farmer";
const FISHER = "/home/me/BotMakerProjects/Fisher";
const ROUTE = "com.me:farmer#ROUTE";
const PAGE: PickerPage = { width: 360, height: 640, scale: 2.6, dark: true };
const FIELD = { id: 2, x: 12, y: 80, width: 300, height: 32, text: "Fermé", lines: false };

function facts(picture: number, more: object = {}) {
  return { picture, width: 360, height: 640, title: "Route", hidden: false, fields: [FIELD], ...more };
}

/** A picture's message as the PC frames it: the tag, the facts' length, the facts, the JPEG. */
function message(said: object | string, jpeg: number[] = [1, 2, 3]): ArrayBuffer {
  const text = new TextEncoder().encode(typeof said === "string" ? said : JSON.stringify(said));
  const buf = new ArrayBuffer(5 + text.length + jpeg.length);
  new DataView(buf).setUint8(0, 4);
  new DataView(buf).setInt32(1, text.length);
  new Uint8Array(buf).set(text, 5);
  new Uint8Array(buf).set(jpeg, 5 + text.length);
  return buf;
}

let decodes: { resolve: (bitmap: FakeBitmap) => void; reject: (e: unknown) => void }[] = [];

beforeEach(() => {
  decodes = [];
  vi.stubGlobal("createImageBitmap", () =>
    new Promise<FakeBitmap>((resolve, reject) => decodes.push({ resolve, reject })));
});

afterEach(() => vi.unstubAllGlobals());

async function decoded(i = decodes.length - 1): Promise<FakeBitmap> {
  const bitmap = new FakeBitmap();
  decodes[i].resolve(bitmap);
  await Promise.resolve();
  return bitmap;
}

function session() {
  const sent: PickerCmd[] = [];
  const notices: string[] = [];
  let shown: Picker | null = null;
  const picking = new PickerSession((picker) => { shown = picker; }, (cmd) => sent.push(cmd), (text) => notices.push(text));
  return {
    picking, notices,
    shown: () => shown,
    sent: () => sent.splice(0),
    hears: (state: string, why: string | null = null, param = ROUTE) =>
      picking.heard({ bot: FARMER, param, state, why }),
  };
}

/** One with its first picture shown. */
async function opened() {
  const s = session();
  s.picking.open(FARMER, ROUTE, PAGE);
  s.hears("opening");
  s.hears("open");
  s.picking.picture(message(facts(1)));
  const first = await decoded();
  s.sent();
  return { ...s, first };
}

describe("a picture's message", () => {
  test("is its facts and its JPEG apart", () => {
    const read = readPicture(message(facts(17), [9, 8]))!;
    expect(read.facts).toEqual(facts(17));
    expect([...new Uint8Array(read.jpeg!)]).toEqual([9, 8]);
  });

  test("has no JPEG while a password field shows", () => {
    const read = readPicture(message(facts(3, { hidden: true, fields: undefined }), []))!;
    expect(read.jpeg).toBeNull();
    expect(read.facts.fields).toEqual([]);
  });

  test("that cannot be read is none", () => {
    const longer = message(facts(1));
    new DataView(longer).setInt32(1, 5000);
    const negative = message(facts(1));
    new DataView(negative).setInt32(1, -1);
    const h264 = message(facts(1));
    new DataView(h264).setUint8(0, 2);
    for (const buf of [new ArrayBuffer(3), longer, negative, h264, message("{"), message("null"), message("{}")]) {
      expect(readPicture(buf)).toBeNull();
    }
  });
});

describe("a parameter open in its own editor", () => {
  test("is asked for with this phone's page and a name of its own", () => {
    const { picking, shown, sent } = session();
    picking.open(FARMER, ROUTE, PAGE);
    expect(shown()).toMatchObject({ bot: FARMER, param: ROUTE, phase: "opening", facts: null, note: null });
    const [cmd] = sent();
    expect(cmd).toMatchObject({ cmd: "open-picker", bot: FARMER, param: ROUTE, ...PAGE });
    expect((cmd as { phone: string }).phone).toMatch(/^[0-9a-f]{32}$/);
  });

  test("confirms a picture once it is shown, not when it comes", async () => {
    const { picking, shown, sent, hears } = session();
    picking.open(FARMER, ROUTE, PAGE);
    hears("open");
    sent();
    picking.picture(message(facts(17)));
    expect(sent()).toEqual([]);
    expect(shown()!.facts).toBeNull();
    const bitmap = await decoded();
    expect(picking.pictureRef.current).toBe(bitmap);
    expect(shown()!.facts).toEqual(facts(17));
    expect(sent()).toEqual([{ cmd: "seen-picture", picture: 17 }]);

    picking.picture(message(facts(18)));
    expect(bitmap.closed).toBe(false);
    await decoded();
    expect(bitmap.closed).toBe(true);
  });

  test("shows nothing of a hidden picture, and confirms it", async () => {
    const { picking, shown, sent, first } = await opened();
    picking.picture(message(facts(2, { hidden: true }), []));
    expect(first.closed).toBe(true);
    expect(picking.pictureRef.current).toBeNull();
    expect(shown()!.facts!.hidden).toBe(true);
    expect(sent()).toEqual([{ cmd: "seen-picture", picture: 2 }]);
  });

  test("confirms a picture that cannot be decoded, for the next one to come", async () => {
    const { picking, sent, first } = await opened();
    picking.picture(message(facts(2)));
    decodes[1].reject(new Error("corrupt jpeg"));
    await Promise.resolve();
    expect(picking.pictureRef.current).toBe(first);
    expect(sent()).toEqual([{ cmd: "seen-picture", picture: 2 }]);
  });

  test("takes fingers, text and back only while it is drawn", async () => {
    const { picking, sent, hears } = session();
    const all = () => {
      picking.finger("down", 10, 20);
      picking.type(2, "Farm");
      picking.back();
    };
    all();
    picking.open(FARMER, ROUTE, PAGE);
    sent();
    all();
    expect(sent()).toEqual([]);
    hears("open");
    all();
    expect(sent()).toEqual([
      { cmd: "finger", do: "down", x: 10, y: 20 }, { cmd: "typed", field: 2, text: "Farm" }, { cmd: "picker-back" },
    ]);
    hears("ended");
    all();
    expect(sent()).toEqual([]);
  });

  test("says what was kept, what was refused and what the editor said, and goes on", async () => {
    const { shown, hears } = await opened();
    hears("saved");
    expect(shown()).toMatchObject({ phase: "open", note: { kind: "saved", why: null } });
    hears("refused", "route was changed on the computer meanwhile.");
    expect(shown()!.note).toEqual({ kind: "refused", why: "route was changed on the computer meanwhile." });
    hears("said", "That opens on the computer only.");
    expect(shown()!.note).toEqual({ kind: "said", why: "That opens on the computer only." });
    const before = shown();
    hears("dancing");
    expect(shown()).toBe(before);
  });

  test("keeps its last picture and its reason once it ended", async () => {
    const { picking, shown, sent, hears, first } = await opened();
    picking.picture(message(facts(2)));
    hears("ended", "The computer's editor stopped.");
    const late = await decoded(1);
    expect(late.closed).toBe(true);
    expect(first.closed).toBe(false);
    expect(picking.pictureRef.current).toBe(first);
    expect(shown()).toMatchObject({ phase: "ended", why: "The computer's editor stopped.", facts: facts(1) });
    picking.lost();
    picking.connected();
    expect(shown()!.phase).toBe("ended");
    picking.close();
    expect(sent()).toEqual([]);
    expect(first.closed).toBe(true);
    expect(shown()).toBeNull();
  });

  test("is asked for again on the next socket, by the same phone, its last picture still there", async () => {
    const { picking, shown, sent, hears, first } = await opened();
    picking.picture(message(facts(2)));
    picking.lost();
    const late = await decoded(1);
    expect(late.closed).toBe(true);
    expect(sent()).toEqual([]);
    expect(shown()).toMatchObject({ phase: "opening", facts: facts(1) });
    picking.connected();
    const [again] = sent();
    expect(again).toMatchObject({ cmd: "open-picker", bot: FARMER, param: ROUTE, ...PAGE });
    hears("opening");
    hears("open");
    expect(picking.pictureRef.current).toBe(first);

    picking.open(FARMER, "com.me:farmer#PLACES", PAGE);
    expect((sent()[0] as { phone: string }).phone).toBe((again as { phone: string }).phone);
  });

  test("keeps the row's last picture while it is asked for at another size", async () => {
    const { picking, shown, sent, first } = await opened();
    picking.picture(message(facts(2)));
    picking.open(FARMER, ROUTE, { ...PAGE, width: 640, height: 360 });
    expect(shown()).toMatchObject({ phase: "opening", page: { width: 640 }, facts: facts(1) });
    expect(picking.pictureRef.current).toBe(first);
    expect(first.closed).toBe(false);
    expect(sent()).toMatchObject([{ cmd: "open-picker", width: 640 }]);
    expect((await decoded(1)).closed).toBe(true);   // of the old size
  });

  test("asks for nothing on a socket when none is open", () => {
    const { picking, sent } = session();
    picking.connected();
    picking.close();
    picking.leave(null);
    expect(sent()).toEqual([]);
  });

  test("shows no picture of the row before it", async () => {
    const { picking, shown, sent, hears, first } = await opened();
    picking.open(FARMER, "com.me:farmer#PLACES", PAGE);
    expect(first.closed).toBe(true);
    sent();
    picking.picture(message(facts(2)));
    expect(decodes).toHaveLength(1);
    hears("saved");
    expect(shown()!.note).toBeNull();
    expect(sent()).toEqual([]);
  });

  test("lives on when its first opening's end is heard after it was opened again", async () => {
    const { picking, shown, hears } = await opened();
    picking.close();
    picking.open(FARMER, ROUTE, PAGE);
    hears("ended");
    expect(shown()!.phase).toBe("opening");   // never ended for a moment, on which its page would leave
    hears("opening");
    hears("ended");
    expect(shown()!.phase).toBe("opening");
    hears("open");
    expect(shown()).toMatchObject({ phase: "open", why: null });
  });

  test("tells what was refused of a row closed since, and nothing else of it", async () => {
    const { picking, sent, notices, hears } = await opened();
    picking.close();
    expect(sent()).toEqual([{ cmd: "close-picker" }]);
    hears("saved");
    hears("ended");
    expect(notices).toEqual([]);
    hears("refused", "route was changed on the computer meanwhile.");
    expect(notices).toEqual(["route was changed on the computer meanwhile."]);
  });

  test("lets go of what draws with its bot's page, closed or not", async () => {
    const { picking, shown, sent, first } = await opened();
    picking.leave(FARMER);
    expect(sent()).toEqual([]);
    picking.leave(FISHER);
    expect(sent()).toEqual([{ cmd: "close-picker", done: true }]);
    expect(shown()).toBeNull();
    expect(first.closed).toBe(true);
    picking.leave(null);
    expect(sent()).toEqual([]);

    picking.open(FARMER, ROUTE, PAGE);
    picking.close();
    sent();
    picking.leave(null);
    expect(sent()).toEqual([{ cmd: "close-picker", done: true }]);
  });
});
