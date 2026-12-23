import { createElement } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { FakeSocket } from "./testSocket";
import { usePilot } from "./usePilot";
import type { Endpoint, TelemetryEvent, TraceLine } from "./types";

/**
 * The pilot half of the wire contract. `types.ts` is the only place either side of this protocol names
 * its fields, and the Studio end reaches the socket as concatenated strings — so what follows is not a
 * test of this repo's code so much as a test that the other repo still speaks the same language.
 *
 * Both halves read the *same* corpus: `wire-golden.json` here, `pilot/wire-golden.json` in
 * `botmaker-studio`, byte-identical. Neither test can see the other's repo, so both assert its SHA-256 —
 * change the wire on one side and the other side goes red until it is changed too.
 *
 * Every message goes through the real `usePilot`, not a hand-written parser, so what is asserted is what
 * a user's phone would actually have done with the bytes Studio sent.
 */

/** Read from disk rather than imported, so the digest below is over the bytes the Studio side hashes. */
const GOLDEN_PATH = join(process.cwd(), "src", "wire-golden.json");

/** Update together with `GOLDEN_SHA256` in the Studio repo's `TelemetryWireContractTest`. */
const GOLDEN_SHA256 = "c5865c02ce5e1c5cb18ec5bbd90b3b26cc6921aab9b4816033d388b13e5dcbac";

const CORPUS = JSON.parse(readFileSync(GOLDEN_PATH, "utf8")) as Record<string, Record<string, unknown>>;

const ENDPOINT: Endpoint = { host: "10.0.0.2", port: 8080, token: "t", secure: false };

/** The case names, minus the corpus' own `_comment`. */
const CASES = Object.keys(CORPUS).filter((k) => !k.startsWith("_"));

/** Every case this file decoded, so a case added to the corpus and never wired up fails the suite. */
const covered = new Set<string>();

/**
 * What `types.ts` declares for a `TelemetryEvent`, restated as data. This is the mirror the contract is
 * about: TypeScript erases at runtime, so nothing else in this repo would notice a field arriving that no
 * interface names, or an interface naming a field that stopped arriving.
 */
const DECLARED_KEYS = [
  "ts", "kind", "target", "found", "confidence", "region", "rect", "x", "y", "button",
  "x1", "y1", "x2", "y2", "duration",
];

/** …and which of them each kind is expected to carry, exactly. */
const KEYS_BY_KIND: Record<TelemetryEvent["kind"], string[]> = {
  Match: ["ts", "target", "kind", "found", "confidence", "region", "rect"],
  Click: ["ts", "target", "kind", "x", "y", "button"],
  Region: ["ts", "target", "kind", "rect"],
  Swipe: ["ts", "target", "kind", "x1", "y1", "x2", "y2", "duration"],
};

const TARGET_KEYS = ["title", "x", "y", "w", "h"];
const RECT_KEYS = ["x", "y", "w", "h"];

type Api = ReturnType<typeof usePilot>;

interface Harness {
  api: () => Api;
  socket: () => FakeSocket;
  unmount: () => void;
}

function harness(): Harness {
  let latest: Api | null = null;
  function Probe() {
    latest = usePilot(ENDPOINT);
    return null;
  }
  let root: Root;
  act(() => {
    root = createRoot(document.createElement("div"));
    root.render(createElement(Probe));
  });
  return {
    api: () => latest!,
    socket: () => FakeSocket.instances[FakeSocket.instances.length - 1],
    unmount: () => act(() => root.unmount()),
  };
}

interface Decoded {
  runState: Api["runState"];
  backgroundInput: boolean;
  overlays: TelemetryEvent[];
  trace: TraceLine[];
  inputKinds: string[];
  notice: string | null;
  reason: string | null;
  runs: Api["runs"];
  shownRun: string | null;
  thumbs: Record<string, string>;
  statuses: Api["statuses"];
}

/**
 * Sends a corpus case down the socket exactly as Javalin would — one JSON text frame — and snapshots what
 * the client is holding. Snapshotted before unmount, because teardown empties the overlay ref (B13's
 * neighbourhood, and `usePilot.test.ts` is where that is pinned).
 */
function deliver(caseName: string): Decoded {
  const message = CORPUS[caseName];
  expect(message, `no such case in wire-golden.json: ${caseName}`).toBeDefined();
  const h = harness();
  act(() => {
    h.socket().open();
    h.socket().deliver(JSON.stringify(message));
  });
  const api = h.api();
  const decoded: Decoded = {
    runState: api.runState,
    backgroundInput: api.backgroundInput,
    overlays: [...api.overlaysRef.current],
    trace: [...api.trace],
    inputKinds: [...api.inputKinds],
    notice: api.notice,
    reason: api.reason,
    runs: [...api.runs],
    shownRun: api.shownRun,
    thumbs: { ...api.thumbs },
    statuses: { ...api.statuses },
  };
  h.unmount();
  covered.add(caseName);
  return decoded;
}

/** The decoded event of a telemetry case, as it sat in the overlay ref. */
function overlay(caseName: string): TelemetryEvent {
  const { overlays } = deliver(caseName);
  expect(overlays, `${caseName} was dropped by the client instead of decoded`).toHaveLength(1);
  return overlays[0];
}

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  FakeSocket.instances = [];
  vi.stubGlobal("WebSocket", FakeSocket);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("the corpus", () => {
  test("is the one the Studio repo has", () => {
    const digest = createHash("sha256").update(readFileSync(GOLDEN_PATH)).digest("hex");
    expect(
      digest,
      "wire-golden.json changed. botmaker-studio has a byte-identical copy and asserts the same digest — "
        + "update both files and both constants, or the wire has silently forked.",
    ).toBe(GOLDEN_SHA256);
  });

  test("names no field that types.ts does not", () => {
    for (const name of CASES.filter((c) => c.startsWith("telemetry."))) {
      const event = CORPUS[name].event as Record<string, unknown>;
      for (const key of Object.keys(event)) {
        expect(DECLARED_KEYS, `${name} carries "${key}", which no interface in types.ts names`)
          .toContain(key);
      }
    }
  });

  test("carries every field the interfaces declare, per kind, and no more", () => {
    for (const name of CASES.filter((c) => c.startsWith("telemetry."))) {
      const event = CORPUS[name].event as Record<string, unknown>;
      const kind = event.kind as TelemetryEvent["kind"];
      expect(Object.keys(event).sort(), name).toEqual([...KEYS_BY_KIND[kind]].sort());
    }
  });

  test("shapes targets and rects the way types.ts shapes them", () => {
    for (const name of CASES.filter((c) => c.startsWith("telemetry."))) {
      const event = CORPUS[name].event as Record<string, unknown>;
      const target = event.target;
      if (target) expect(Object.keys(target).sort(), `${name} target`).toEqual([...TARGET_KEYS].sort());
      for (const key of ["region", "rect"] as const) {
        const r = event[key];
        if (r) expect(Object.keys(r).sort(), `${name} ${key}`).toEqual([...RECT_KEYS].sort());
      }
    }
  });

});

describe("what the client makes of a telemetry message", () => {
  test("a successful match keeps its search region, its found rect and the confidence", () => {
    const e = overlay("telemetry.match.found");
    expect(e.kind).toBe("Match");
    expect(e.found).toBe(true);
    expect(e.confidence).toBeCloseTo(0.9123, 4);
    // The renderer draws region and rect through the same transform; both are absolute screen px.
    expect(e.region).toEqual({ x: 110, y: 60, w: 200, h: 100 });
    expect(e.rect).toEqual({ x: 150, y: 80, w: 32, h: 24 });
    expect(e.target).toEqual({ title: "Nested Game", x: 100, y: 50, w: 640, h: 480 });
  });

  test("a failed match arrives with nulls the renderer skips, not with a rect at the origin", () => {
    const e = overlay("telemetry.match.miss");
    expect(e.found).toBe(false);
    expect(e.region).toBeNull();
    expect(e.rect).toBeNull();
  });

  test("a click carries the coordinates the renderer rings", () => {
    const e = overlay("telemetry.click");
    expect(e.kind).toBe("Click");
    expect([e.x, e.y]).toEqual([300, 220]);
    expect(e.button).toBe(3);
  });

  test("a swipe arrives as one event with both ends, which is what the arrow needs", () => {
    const e = overlay("telemetry.swipe");
    expect(e.kind).toBe("Swipe");
    // Absolute screen px, like every other coordinate on this wire — the renderer maps all four through
    // the same letterbox transform, so a downscaled stream still draws the arrow across the right pixels.
    expect([e.x1, e.y1, e.x2, e.y2]).toEqual([200, 400, 200, 120]);
    // Not the fade time: the fade is the client's own TTL. This is how long the gesture itself took, which
    // is the only thing distinguishing a flick from a slow drag once both ends are known.
    expect(e.duration).toBe(450);
  });

  test("a region highlight carries a rect and no found flag, so it draws yellow", () => {
    const e = overlay("telemetry.region");
    expect(e.kind).toBe("Region");
    expect(e.rect).toEqual({ x: 0, y: 0, w: 640, h: 480 });
    expect(e.found).toBeUndefined();
  });

  test("a window title with quotes, a backslash and a non-ASCII character survives the round trip", () => {
    const e = overlay("telemetry.target.title.quoted");
    expect(e.target?.title).toBe("He said \"hi\" — C:\\Games\\x");
    // A monitor to the left of the primary one gives negative absolute coordinates; they must stay signed.
    expect(e.target?.x).toBe(-1920);
    expect(e.rect).toEqual({ x: -1920, y: 0, w: 100, h: 100 });
  });

  test("a null target is decoded, not dropped", () => {
    const e = overlay("telemetry.target.null");
    expect(e.target).toBeNull();
    expect([e.x, e.y]).toEqual([10, 20]);
  });

  test("the client stamps its own expiry, which is not on the wire", () => {
    const before = Date.now();
    const e = overlay("telemetry.click");
    expect(CORPUS["telemetry.click"].event).not.toHaveProperty("_exp");
    expect(e._exp).toBeGreaterThanOrEqual(before + 1200);
  });
});

describe("what the client makes of a trace message", () => {
  test("a trace line is held for the log drawer with every field types.ts names", () => {
    const { trace, overlays } = deliver("trace.debug");
    expect(trace).toEqual([CORPUS["trace.debug"].line]);
    expect(Object.keys(trace[0]).sort()).toEqual(["count", "level", "source", "text", "ts"]);
    // A log line is read, not drawn: it must not become a fading overlay on the stage.
    expect(overlays).toHaveLength(0);
  });

  test("a line of a level Studio did not know is kept, not dropped", () => {
    const { trace } = deliver("trace.unknown");
    expect(trace).toHaveLength(1);
    expect(trace[0].level).toBe("");
  });
});

describe("what the client makes of a state message", () => {
  test("a running bot with background input needs no cursor warning", () => {
    const api = deliver("state.running.background");
    expect(api.runState).toBe("running");
    expect(api.backgroundInput).toBe(true);
  });

  test("paused, on a host that will move the real cursor", () => {
    const api = deliver("state.paused.foreground");
    expect(api.runState).toBe("paused");
    // This false is the whole reason the field exists: it is what raises the "moves the computer's real
    // cursor" warning before a user's pointer visibly gets hijacked.
    expect(api.backgroundInput).toBe(false);
  });

  test("stopped", () => {
    const api = deliver("state.stopped.background");
    expect(api.runState).toBe("stopped");
  });

  test("a reason rides along with the state and does not disturb it", () => {
    // Studio sends this when the stream has had nothing to show for a couple of seconds, so a blank canvas
    // says why.
    const api = deliver("state.stopped.reason");
    expect(api.runState).toBe("stopped");
    expect(api.reason).toBe(CORPUS["state.stopped.reason"].reason);
  });

  test("a state names its run without disturbing what it says", () => {
    const api = deliver("state.running.run");
    expect(api.runState).toBe("running");
    expect(api.reason).toBeNull();
  });

  test("a run with no view yet is running, with the reason nothing shows", () => {
    const api = deliver("state.noview.run");
    expect(api.runState).toBe("running");
    expect(api.backgroundInput).toBe(false);
    expect(api.reason).toBe("no view of this run yet");
  });

  test("the list of runs is held with the one this phone is shown", () => {
    const api = deliver("runs.list");
    expect(api.runs.map((r) => r.id)).toEqual((CORPUS["runs.list"].runs as { id: string }[]).map((r) => r.id));
    expect(api.shownRun).toBe("20261127-101500-a1b2");
  });

  test("no runs means nothing is shown by id, as with a host that never sends the list", () => {
    const api = deliver("runs.none");
    expect(api.runs).toEqual([]);
    expect(api.shownRun).toBeNull();
  });

  test("a thumbnail is held as a picture of its run", () => {
    const api = deliver("thumb");
    expect(api.thumbs).toEqual({ "20261127-101500-a1b2": "data:image/jpeg;base64,/9j/4AAQ" });
    expect(api.notice).toBeNull();
    expect(api.overlays).toHaveLength(0);
  });

  test("a heartbeat changes nothing a person sees", () => {
    const api = deliver("ping");
    expect(api.notice).toBeNull();
    expect(api.overlays).toHaveLength(0);
  });
});

describe("what the client makes of a status message", () => {
  test("a run's cards and its question are held by its run id", () => {
    const api = deliver("status.waiting");
    const info = api.statuses["20261127-101500-a1b2"];
    expect(info.cards).toEqual(CORPUS["status.waiting"].cards);
    expect(info.cards[0]).toMatchObject({ headline: "Tap 64 on your phone", done: 2, total: 5, waits: true });
    expect(info.cards[0].picture).toEqual({ data: "iVBORw==", mime: "image/png", caption: "the number" });
    expect(info.ask).toEqual({ id: 7, kind: "choice", prompt: "Which number did you tap?", choices: ["12", "64", "87"] });
    expect(api.notice).toBeNull();
  });

  test("no cards and no question holds nothing for that run", () => {
    const api = deliver("status.cleared");
    expect(api.statuses).toEqual({});
  });
});

describe("what the client makes of the PC's bots", () => {
  const FARMER = "/home/me/BotMakerProjects/Farmer";
  const ROUNDS = "com.me:farmer#ROUNDS";

  /** A client on the Farmer's page, and what it sends and holds from there. */
  function onFarmer() {
    const h = harness();
    const tell = (name: string) => {
      covered.add(name);
      act(() => h.socket().deliver(JSON.stringify(CORPUS[name])));
    };
    act(() => h.socket().open());
    tell("bots");
    h.socket().sent.length = 0;
    act(() => h.api().showBot(FARMER));
    return { h, tell, sent: () => h.socket().sent.splice(0).map((text) => JSON.parse(text) as unknown) };
  }

  test("a bot's page asks for its parameters, and a refusal keeps them", () => {
    const { h, tell, sent } = onFarmer();
    expect(h.api().setup.bots?.map((bot) => bot.name)).toEqual(["Farmer", "Fisher"]);
    expect(h.api().setup).toMatchObject({ params: null, asking: true });
    expect(sent()).toEqual([{ cmd: "params", bot: FARMER }]);

    tell("params");
    expect(h.api().setup).toMatchObject({ params: CORPUS["params"].params, asking: false, refused: null });

    act(() => h.api().setParam(FARMER, ROUNDS, "many"));
    act(() => h.api().setParam(FARMER, ROUNDS));
    expect(sent()).toEqual([
      { cmd: "set", bot: FARMER, param: ROUNDS, value: "many" }, { cmd: "set", bot: FARMER, param: ROUNDS },
    ]);
    tell("params.refused");
    expect(h.api().setup).toMatchObject({
      params: CORPUS["params"].params, asking: false, refused: CORPUS["params.refused"].refused,
    });
    h.unmount();
  });

  test("an answer for a bot no longer shown changes nothing", () => {
    const { h, tell } = onFarmer();
    act(() => h.api().showBot("/home/me/BotMakerProjects/Fisher"));
    tell("params");
    expect(h.api().setup).toMatchObject({ params: null, asking: true });
    h.unmount();
  });

  test("a start is waited for, then names its run or says why there is none", () => {
    const { h, tell, sent } = onFarmer();
    sent();
    act(() => h.api().startBot(FARMER));
    expect(sent()).toEqual([{ cmd: "start-bot", bot: FARMER }]);
    expect(h.api().setup.starting).toBe(FARMER);
    tell("started.refused");
    expect(h.api().setup).toMatchObject({ starting: null, refused: CORPUS["started.refused"].refused });
    expect(h.api().startedRun).toBeNull();

    act(() => h.api().startBot(FARMER));
    tell("started");
    expect(h.api().setup).toMatchObject({ starting: null, refused: null });
    expect(h.api().startedRun).toBe(CORPUS["started"].runId);
    h.unmount();
  });

  test("a parameter open in its own editor follows what the PC says of it", () => {
    const ROUTE = "com.me:farmer#ROUTE";
    const { h, tell, sent } = onFarmer();
    tell("params");
    expect(h.api().setup.params?.find((param) => param.key === ROUTE)?.kind).toBe("picker");
    sent();
    act(() => h.api().openPicker(FARMER, ROUTE, { width: 360, height: 640, scale: 2.6, dark: true }));
    expect(sent()).toMatchObject([{ cmd: "open-picker", bot: FARMER, param: ROUTE }]);
    tell("picker.opening");
    expect(h.api().picker?.phase).toBe("opening");
    tell("picker.open");
    expect(h.api().picker?.phase).toBe("open");
    tell("picker.saved");
    expect(h.api().picker?.note).toEqual({ kind: "saved", why: null });
    tell("picker.refused");
    expect(h.api().picker?.note).toEqual({ kind: "refused", why: CORPUS["picker.refused"].why });
    tell("picker.said");
    expect(h.api().picker?.note).toEqual({ kind: "said", why: CORPUS["picker.said"].why });
    tell("picker.ended");
    expect(h.api().picker).toMatchObject({ phase: "ended", why: CORPUS["picker.ended"].why });
    act(() => h.api().showBot(null));
    expect(h.api().picker).toBeNull();
    h.unmount();
  });

  test("a lost connection waits for no answer", () => {
    const { h } = onFarmer();
    act(() => h.socket().close(1006, ""));
    expect(h.api().setup).toMatchObject({ bots: null, bot: null, asking: false });
    h.unmount();
  });
});

describe("what the client makes of the keyboard messages", () => {
  test("the host's input kinds decide whether there is a keyboard", () => {
    const api = deliver("input.kinds");
    expect(api.inputKinds).toContain("key");
    expect(api.inputKinds).toContain("text");
  });

  test("a notice is held to be shown", () => {
    const api = deliver("notice.not-focused");
    expect(api.notice).toBe(CORPUS["notice.not-focused"].text);
  });
});

/**
 * The video announcements. These are the only corpus messages that make the client *build* something, so
 * WebCodecs has to exist for them — jsdom has none, and a runtime without it is a JPEG client that would
 * never be sent these at all.
 */
describe("what the client makes of a video message", () => {
  class StubVideoDecoder {
    static last: StubVideoDecoder | null = null;
    configured: { codec: string } | null = null;
    closed = false;
    constructor(readonly init: { output: (f: unknown) => void; error: (e: unknown) => void }) {
      StubVideoDecoder.last = this;
    }
    configure(config: { codec: string }) {
      this.configured = config;
    }
    decode() {}
    close() {
      this.closed = true;
    }
  }

  beforeEach(() => {
    StubVideoDecoder.last = null;
    vi.stubGlobal("VideoDecoder", StubVideoDecoder);
  });

  test("a started stream configures a decoder for the codec Studio named", () => {
    deliver("video.started");
    expect(StubVideoDecoder.last?.configured?.codec).toBe(CORPUS["video.started"].codec);
  });

  test("the surface rect is on the announcement, because it is not on the frames", () => {
    // The JPEG path repeats sx/sy/sw/sh in a 16-byte header on every frame; the video path sends them once.
    // If this key set ever shrinks, the client has nothing left to map a tap through.
    expect(Object.keys(CORPUS["video.started"]).sort())
      .toEqual(["codec", "sh", "sw", "sx", "sy", "type"]);
  });

  test("a stream names its run and is configured all the same", () => {
    deliver("video.started.run");
    expect(StubVideoDecoder.last?.configured?.codec).toBe(CORPUS["video.started.run"].codec);
  });

  test("a stop message builds no decoder and is not mistaken for a codec", () => {
    deliver("video.stopped");
    // `deliver` mounts a fresh client per case, so this cannot say anything about tearing a *running*
    // stream down — `usePilot.test.ts` owns that. What it pins is the shape: the stop message is the same
    // `video` type with a null codec, and a client reading it as a codec name would configure a decoder.
    expect(CORPUS["video.stopped"].codec).toBeNull();
    expect(StubVideoDecoder.last).toBeNull();
  });
});

afterAll(() => {
  // A case that exists in the corpus but is never fed through the client would otherwise sit there
  // proving nothing — and the Studio side asserts the same completeness against the same file.
  expect([...covered].sort(), "corpus cases never decoded by the client").toEqual([...CASES].sort());
});
