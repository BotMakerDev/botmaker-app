import { createElement } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { FakeSocket } from "./testSocket";
import { RelaySocket } from "./relaySocket";
import { PING_TIMEOUT_MS, usePilot } from "./usePilot";
import type { Endpoint, TelemetryEvent } from "./types";

// The one thing replaced here: the native push registration, whose own tests are in push.test.ts.
const { registerPush } = vi.hoisted(() => ({ registerPush: vi.fn(async (_socket: unknown) => undefined) }));
vi.mock("./push", () => ({ registerPush }));

/**
 * The socket the whole app hangs off: the 16-byte frame header, the bitmap lifecycle, and what happens
 * to a decode that is still in flight when the connection goes away. The last of those is B13, and it is
 * the reason this file exists before the fix rather than after it.
 *
 * Neither `WebSocket` nor `createImageBitmap` exists in jsdom, so both are stood up as real objects with a
 * controllable clock — a socket whose events the test raises by hand (`./testSocket`, shared with
 * `wire.test.ts`), and a decoder whose promises the test resolves in whatever order it wants. Nothing
 * about the hook is mocked.
 */

const ENDPOINT: Endpoint = { host: "192.168.1.9", port: 8080, token: "a b+c", secure: false };

/** A bitmap that records its own disposal, which is the whole subject of half these tests. */
class FakeBitmap {
  closed = false;
  constructor(readonly id: number) {}
  close() {
    this.closed = true;
  }
}

/** A `createImageBitmap` whose decodes are resolved by the test, one by one and in any order. */
class FakeDecoder {
  pending: { blob: Blob; resolve: (b: FakeBitmap) => void; reject: (e: unknown) => void }[] = [];
  private next = 1;

  install() {
    vi.stubGlobal("createImageBitmap", (blob: Blob) =>
      new Promise<FakeBitmap>((resolve, reject) => this.pending.push({ blob, resolve, reject })),
    );
  }

  /** Completes the i-th outstanding decode and returns the bitmap it produced. */
  finish(i = 0): FakeBitmap {
    const bitmap = new FakeBitmap(this.next++);
    this.pending[i].resolve(bitmap);
    return bitmap;
  }

  fail(i = 0) {
    this.pending[i].reject(new Error("corrupt jpeg"));
  }
}

/** A binary frame message: four big-endian int32s then the JPEG bytes. */
function frame(sx: number, sy: number, sw: number, sh: number, jpeg: number[] = [1, 2, 3]): ArrayBuffer {
  const buf = new ArrayBuffer(16 + jpeg.length);
  const dv = new DataView(buf);
  dv.setInt32(0, sx);
  dv.setInt32(4, sy);
  dv.setInt32(8, sw);
  dv.setInt32(12, sh);
  new Uint8Array(buf).set(jpeg, 16);
  return buf;
}

type Api = ReturnType<typeof usePilot>;

interface Harness {
  api: () => Api;
  socket: () => FakeSocket;
  unmount: () => void;
}

function harness(endpoint: Endpoint | null = ENDPOINT): Harness {
  let latest: Api | null = null;
  function Probe() {
    latest = usePilot(endpoint);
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

/** Lets queued promise callbacks (the decode `.then`) run. */
async function settle() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

const decoder = new FakeDecoder();

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  FakeSocket.instances = [];
  registerPush.mockClear();
  decoder.pending = [];
  vi.stubGlobal("WebSocket", FakeSocket);
  decoder.install();
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("connecting", () => {
  test("the URL carries the token, url-encoded, on the scheme the endpoint asked for", () => {
    const h = harness();
    expect(h.socket().url).toBe("ws://192.168.1.9:8080/ws?token=a%20b%2Bc");
    h.unmount();
  });

  test("a secure endpoint connects over wss", () => {
    const h = harness({ ...ENDPOINT, secure: true, port: 443 });
    expect(h.socket().url).toBe("wss://192.168.1.9:443/ws?token=a%20b%2Bc");
    h.unmount();
  });

  test("no endpoint opens no socket", () => {
    const h = harness(null);
    expect(FakeSocket.instances).toHaveLength(0);
    expect(h.api().status).toBe("closed");
    h.unmount();
  });

  test("the socket is put in arraybuffer mode before anything can arrive on it", () => {
    const h = harness();
    expect(h.socket().binaryType).toBe("arraybuffer");
    h.unmount();
  });

  test("status follows the socket: connecting, connected, then reconnecting when it drops", () => {
    vi.useFakeTimers();
    const h = harness();
    expect(h.api().status).toBe("connecting");
    act(() => h.socket().open());
    expect(h.api().status).toBe("connected");
    act(() => h.socket().close());
    expect(h.api().status).toBe("reconnecting");
    h.unmount();
  });

  test("a dropped socket is retried with a doubling backoff", () => {
    vi.useFakeTimers();
    const h = harness();
    act(() => h.socket().open());
    act(() => h.socket().close());
    expect(FakeSocket.instances).toHaveLength(1);
    act(() => vi.advanceTimersByTime(500));
    expect(FakeSocket.instances).toHaveLength(2);
    act(() => h.socket().close());
    act(() => vi.advanceTimersByTime(500));
    expect(FakeSocket.instances).toHaveLength(2); // 500 is no longer enough
    act(() => vi.advanceTimersByTime(500));
    expect(FakeSocket.instances).toHaveLength(3);
    h.unmount();
  });

  test("a reconnect that succeeds resets the backoff", () => {
    vi.useFakeTimers();
    const h = harness();
    act(() => h.socket().open());
    act(() => h.socket().close());
    act(() => vi.advanceTimersByTime(500));
    act(() => h.socket().open());
    act(() => h.socket().close());
    act(() => vi.advanceTimersByTime(500));
    expect(FakeSocket.instances).toHaveLength(3);
    h.unmount();
  });

  test("closing the screen ourselves is not a reconnect", () => {
    vi.useFakeTimers();
    const h = harness();
    act(() => h.socket().open());
    h.unmount();
    act(() => vi.advanceTimersByTime(10_000));
    expect(FakeSocket.instances).toHaveLength(1);
  });
});

describe("back after a break", () => {
  const RUNS = [
    { id: "a", bot: "A", place: "", state: "running" },
    { id: "b", bot: "B", place: "", state: "running" },
  ];
  const tell = (h: Harness, message: object) => act(() => h.socket().deliver(JSON.stringify(message)));
  const list = (h: Harness, selected: string) => tell(h, { type: "runs", selected, runs: RUNS });
  const status = (h: Harness, runId: string) =>
    tell(h, { type: "status", runId, cards: [], ask: { id: 7, kind: "text", prompt: "Which?", choices: [] } });
  const breakOff = (h: Harness) => {
    act(() => h.socket().close());
    act(() => vi.advanceTimersByTime(500));
    act(() => h.socket().open());
  };

  test("the run the user had picked is asked for again, and the host's own choice is not shown", () => {
    vi.useFakeTimers();
    const h = harness();
    act(() => h.socket().open());
    list(h, "a");
    act(() => h.api().pick("b"));
    list(h, "b");
    tell(h, { type: "state", run: "running" });
    expect(h.api().ready).toBe(true);

    breakOff(h);
    expect(h.api().ready).toBe(false);
    list(h, "a");
    tell(h, { type: "state", run: "running" });
    expect(h.socket().sent).toContain(JSON.stringify({ cmd: "select", run: "b" }));
    expect(h.api().shownRun).toBe("b");
    expect(h.api().ready).toBe(false);
    list(h, "b");
    tell(h, { type: "state", run: "running" });
    expect(h.api().ready).toBe(true);
    h.unmount();
  });

  test("a status the host no longer tells is dropped at its first heartbeat, and one it tells is kept", () => {
    vi.useFakeTimers();
    const h = harness();
    act(() => h.socket().open());
    status(h, "a");
    status(h, "b");
    tell(h, { type: "ping" });
    expect(Object.keys(h.api().statuses)).toEqual(["a", "b"]);

    breakOff(h);
    status(h, "b");
    expect(Object.keys(h.api().statuses).sort()).toEqual(["a", "b"]);
    tell(h, { type: "ping" });
    expect(Object.keys(h.api().statuses)).toEqual(["b"]);
    h.unmount();
  });
});

describe("sending", () => {
  test("commands go out as JSON once the socket is open", () => {
    const h = harness();
    act(() => h.socket().open());
    act(() => h.api().send({ cmd: "start" }));
    // The hello is always first: it is what tells Studio which frame format to send, so it has to land
    // before any frame does. jsdom has no VideoDecoder, hence the empty accept — that is the JPEG client.
    expect(h.socket().sent).toEqual(['{"cmd":"hello","accept":[]}', '{"cmd":"start"}']);
    h.unmount();
  });

  test("a command sent before the socket opens is dropped, not queued", () => {
    const h = harness();
    act(() => h.api().send({ cmd: "start" }));
    expect(h.socket().sent).toEqual([]);
    h.unmount();
  });
});

describe("text messages", () => {
  test("a state message drives the run state and the background-input flag", () => {
    const h = harness();
    act(() => h.socket().open());
    act(() => h.socket().deliver(JSON.stringify({ type: "state", run: "running", backgroundInput: false })));
    expect(h.api().runState).toBe("running");
    expect(h.api().backgroundInput).toBe(false);
    h.unmount();
  });

  test("a state message that omits a field leaves that field alone", () => {
    const h = harness();
    act(() => h.socket().open());
    act(() => h.socket().deliver(JSON.stringify({ type: "state", run: "paused", backgroundInput: false })));
    act(() => h.socket().deliver(JSON.stringify({ type: "state" })));
    expect(h.api().runState).toBe("paused");
    expect(h.api().backgroundInput).toBe(false);
    h.unmount();
  });

  test("a telemetry event is stamped with an expiry and appended", () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_700_000_000_000);
    const h = harness();
    act(() => h.socket().open());
    const event: TelemetryEvent = { ts: 1, kind: "Click", target: null, x: 5, y: 6 };
    act(() => h.socket().deliver(JSON.stringify({ type: "telemetry", event })));
    const [got] = h.api().overlaysRef.current;
    expect(got).toMatchObject({ kind: "Click", x: 5, y: 6 });
    expect(got._exp).toBe(1_700_000_000_000 + 1200);
    h.unmount();
  });

  test("overlays are capped at forty, keeping the newest", () => {
    const h = harness();
    act(() => h.socket().open());
    act(() => {
      for (let i = 0; i < 45; i++) {
        const event: TelemetryEvent = { ts: i, kind: "Match", target: null };
        h.socket().deliver(JSON.stringify({ type: "telemetry", event }));
      }
    });
    const overlays = h.api().overlaysRef.current;
    expect(overlays).toHaveLength(40);
    expect(overlays[0].ts).toBe(5);
    expect(overlays[39].ts).toBe(44);
    h.unmount();
  });

  test("malformed or unknown text is ignored rather than throwing on the socket callback", () => {
    const h = harness();
    act(() => h.socket().open());
    act(() => h.socket().deliver("{not json"));
    act(() => h.socket().deliver(JSON.stringify({ type: "something-new" })));
    act(() => h.socket().deliver(JSON.stringify({ type: "telemetry" })));
    expect(h.api().overlaysRef.current).toEqual([]);
    expect(h.api().runState).toBe("stopped");
    h.unmount();
  });
});

describe("binary frames", () => {
  test("the header is four big-endian int32s and the rest is the JPEG", async () => {
    const h = harness();
    act(() => h.socket().open());
    act(() => h.socket().deliver(frame(1920, -1080, 800, 600, [0xff, 0xd8, 0xff])));
    expect(decoder.pending).toHaveLength(1);
    expect(decoder.pending[0].blob.type).toBe("image/jpeg");
    expect(decoder.pending[0].blob.size).toBe(3); // the 16 header bytes are not in the payload
    decoder.finish();
    await settle();
    expect(h.api().frameRef.current).toMatchObject({ sx: 1920, sy: -1080, sw: 800, sh: 600 });
    h.unmount();
  });

  test("the previous bitmap is closed when the next frame replaces it", async () => {
    const h = harness();
    act(() => h.socket().open());
    act(() => h.socket().deliver(frame(0, 0, 10, 10)));
    const first = decoder.finish();
    await settle();
    act(() => h.socket().deliver(frame(0, 0, 10, 10)));
    const second = decoder.finish(1);
    await settle();
    // At 12 FPS a leaked bitmap per frame is tens of megabytes a minute on a phone.
    expect(first.closed).toBe(true);
    expect(second.closed).toBe(false);
    expect(h.api().frameRef.current!.bitmap).toBe(second as unknown as ImageBitmap);
    h.unmount();
  });

  test("a corrupt frame is dropped and the last good one stays on screen", async () => {
    const h = harness();
    act(() => h.socket().open());
    act(() => h.socket().deliver(frame(0, 0, 10, 10)));
    const good = decoder.finish();
    await settle();
    act(() => h.socket().deliver(frame(0, 0, 20, 20)));
    decoder.fail(1);
    await settle();
    expect(h.api().frameRef.current!.bitmap).toBe(good as unknown as ImageBitmap);
    expect(good.closed).toBe(false);
    h.unmount();
  });

  test("leaving the screen closes the bitmap that is on it and forgets the overlays", async () => {
    const h = harness();
    act(() => h.socket().open());
    act(() => h.socket().deliver(frame(0, 0, 10, 10)));
    const bitmap = decoder.finish();
    const event: TelemetryEvent = { ts: 1, kind: "Match", target: null };
    act(() => h.socket().deliver(JSON.stringify({ type: "telemetry", event })));
    await settle();
    const { frameRef, overlaysRef } = h.api();
    h.unmount();
    expect(bitmap.closed).toBe(true);
    expect(frameRef.current).toBeNull();
    expect(overlaysRef.current).toEqual([]);
  });

  test(
    "a decode that resolves after teardown is closed, not published",
    async () => {
      const h = harness();
      act(() => h.socket().open());
      act(() => h.socket().deliver(frame(0, 0, 10, 10)));
      const { frameRef } = h.api();
      h.unmount(); // the user backed out while the decode was still running
      const late = decoder.finish();
      await settle();
      expect(frameRef.current).toBeNull();
      expect(late.closed).toBe(true);
    },
  );

  test(
    "a frame whose decode finishes late does not overwrite a newer one",
    async () => {
      const h = harness();
      act(() => h.socket().open());
      act(() => h.socket().deliver(frame(0, 0, 10, 10)));
      act(() => h.socket().deliver(frame(0, 0, 20, 20)));
      const second = decoder.finish(1); // the newer frame decodes first
      const first = decoder.finish(0);
      await settle();
      expect(h.api().frameRef.current!.bitmap).toBe(second as unknown as ImageBitmap);
      expect(first.closed).toBe(true);
      h.unmount();
    },
  );
});

describe("when the link goes", () => {
  function visibility(state: "visible" | "hidden") {
    Object.defineProperty(document, "visibilityState", { configurable: true, value: state });
    act(() => void document.dispatchEvent(new Event("visibilitychange")));
  }
  afterEach(() => {
    Object.defineProperty(document, "visibilityState", { configurable: true, value: "visible" });
  });

  test("a refused token is not retried", () => {
    vi.useFakeTimers();
    const h = harness();
    act(() => h.socket().open());
    act(() => h.socket().close(1008));
    act(() => vi.advanceTimersByTime(60_000));
    expect(h.api().status).toBe("rejected");
    expect(FakeSocket.instances).toHaveLength(1);
    h.unmount();
  });

  test("an address no socket accepts is reported rather than thrown", () => {
    vi.stubGlobal("WebSocket", class {
      constructor() {
        throw new SyntaxError("invalid URL");
      }
    });
    const h = harness();
    expect(h.api().status).toBe("invalid");
    h.unmount();
  });

  test("a host that sent a heartbeat and then nothing is reconnected to", () => {
    vi.useFakeTimers();
    const h = harness();
    act(() => h.socket().open());
    act(() => h.socket().deliver(JSON.stringify({ type: "ping" })));
    act(() => vi.advanceTimersByTime(PING_TIMEOUT_MS + 2000));
    expect(FakeSocket.instances.length).toBeGreaterThan(1);
    expect(FakeSocket.instances[0].readyState).toBe(FakeSocket.CLOSED);
    h.unmount();
  });

  test("a host that never sends heartbeats may be as quiet as it likes", () => {
    vi.useFakeTimers();
    const h = harness();
    act(() => h.socket().open());
    act(() => vi.advanceTimersByTime(10 * PING_TIMEOUT_MS));
    expect(FakeSocket.instances).toHaveLength(1);
    h.unmount();
  });

  test("a hidden app lets the socket go and takes a new one when it is back", () => {
    vi.useFakeTimers();
    const h = harness();
    act(() => h.socket().open());
    visibility("hidden");
    expect(h.socket().readyState).toBe(FakeSocket.CLOSED);
    act(() => vi.advanceTimersByTime(60_000));
    expect(FakeSocket.instances).toHaveLength(1);
    visibility("visible");
    expect(FakeSocket.instances).toHaveLength(2);
    h.unmount();
  });

  test("a network that comes back gets a socket of its own", () => {
    const h = harness();
    act(() => h.socket().open());
    act(() => void window.dispatchEvent(new Event("online")));
    expect(FakeSocket.instances).toHaveLength(2);
    expect(FakeSocket.instances[0].readyState).toBe(FakeSocket.CLOSED);
    h.unmount();
  });

  test("a reason takes the picture off, and a frame still decoding does not bring it back", async () => {
    const h = harness();
    act(() => h.socket().open());
    act(() => h.socket().deliver(frame(0, 0, 10, 10)));
    const shown = decoder.finish();
    await settle();
    act(() => h.socket().deliver(frame(0, 0, 10, 10)));
    act(() => h.socket().deliver(JSON.stringify({ type: "state", reason: "The game window is closed." })));
    const late = decoder.finish(1);
    await settle();
    expect(h.api().reason).toBe("The game window is closed.");
    expect(h.api().frameRef.current).toBeNull();
    expect(shown.closed).toBe(true);
    expect(late.closed).toBe(true);
    act(() => h.socket().deliver(JSON.stringify({ type: "state", run: "stopped" })));
    expect(h.api().reason).toBeNull();
    h.unmount();
  });
});

/**
 * The H.264 path. WebCodecs does not exist in jsdom either, so `VideoDecoder` and `EncodedVideoChunk` are
 * stood up the same way the JPEG decoder is: real objects the test drives, nothing mocked. What is worth
 * pinning here is not that decoding works — the browser's decoder does that — but the negotiation and the
 * three ways it hands back to JPEG, because each of those failing silently is a phone showing a frozen
 * canvas with nothing to say why.
 */
describe("the H.264 stream", () => {
  class FakeVideoFrame {
    closed = false;
    close() {
      this.closed = true;
    }
  }

  class FakeVideoDecoder {
    static instances: FakeVideoDecoder[] = [];
    /** Set to make `configure` throw — a runtime that has the API but cannot decode the profile. */
    static refuseConfigure = false;
    configured: { codec: string; optimizeForLatency?: boolean } | null = null;
    chunks: { type: string; data: Uint8Array }[] = [];
    closed = false;

    constructor(readonly init: { output: (f: FakeVideoFrame) => void; error: (e: unknown) => void }) {
      FakeVideoDecoder.instances.push(this);
    }
    configure(config: { codec: string; optimizeForLatency?: boolean }) {
      if (FakeVideoDecoder.refuseConfigure) throw new Error("unsupported codec");
      this.configured = config;
    }
    decode(chunk: { type: string; data: Uint8Array }) {
      this.chunks.push(chunk);
    }
    close() {
      this.closed = true;
    }
    /** Test-side driver: hand a decoded picture back the way a real decoder would. */
    emit(): FakeVideoFrame {
      const f = new FakeVideoFrame();
      this.init.output(f);
      return f;
    }
  }

  /** One tagged access unit, as `PilotServer.onVideoPacket` writes it. */
  function unit(key: boolean, bytes: number[] = [9, 9, 9]): ArrayBuffer {
    const buf = new ArrayBuffer(1 + bytes.length);
    const view = new Uint8Array(buf);
    view[0] = key ? 3 : 2;
    view.set(bytes, 1);
    return buf;
  }

  const START = JSON.stringify({ type: "video", codec: "avc1.42E01E", sx: 0, sy: 0, sw: 1920, sh: 1080 });

  beforeEach(() => {
    FakeVideoDecoder.instances = [];
    FakeVideoDecoder.refuseConfigure = false;
    vi.stubGlobal("VideoDecoder", FakeVideoDecoder);
    vi.stubGlobal("EncodedVideoChunk", class {
      type: string;
      timestamp: number;
      data: Uint8Array;
      constructor(init: { type: string; timestamp: number; data: Uint8Array }) {
        this.type = init.type;
        this.timestamp = init.timestamp;
        this.data = init.data;
      }
    });
  });

  /** Opens a socket that has announced a stream, and returns the decoder it built. */
  function streaming(): { h: Harness; dec: FakeVideoDecoder } {
    const h = harness();
    act(() => h.socket().open());
    act(() => h.socket().deliver(START));
    return { h, dec: FakeVideoDecoder.instances[0] };
  }

  test("a runtime with WebCodecs offers h264 in its hello, and one without offers nothing", () => {
    const h = harness();
    act(() => h.socket().open());
    expect(h.socket().sent[0]).toBe('{"cmd":"hello","accept":["h264"]}');
    h.unmount();

    vi.stubGlobal("VideoDecoder", undefined);
    const plain = harness();
    act(() => plain.socket().open());
    expect(plain.socket().sent[0]).toBe('{"cmd":"hello","accept":[]}');
    plain.unmount();
  });

  /** A parameter's own editor, opened, with a picture of it as `PhonePicker` frames one. */
  function picking(h: Harness): ArrayBuffer {
    const heard = (state: string) =>
      act(() => h.socket().deliver(JSON.stringify({ type: "picker", bot: "farmer", param: "ROUTE", state, why: null })));
    act(() => h.api().openPicker("farmer", "ROUTE", { width: 360, height: 640, scale: 2, dark: false }));
    heard("opening");
    heard("open");
    const facts = new TextEncoder().encode('{"picture":7,"width":360,"height":640,"title":"","hidden":false,"fields":[]}');
    const buf = new ArrayBuffer(5 + facts.length + 3);
    new DataView(buf).setUint8(0, 4);
    new DataView(buf).setInt32(1, facts.length);
    new Uint8Array(buf).set(facts, 5);
    return buf;
  }

  test("a parameter's picture is told from a run's, playing as video or as JPEG", async () => {
    const { h, dec } = streaming();
    act(() => h.socket().deliver(unit(true)));
    act(() => { dec.emit(); });
    const playing = h.api().frameRef.current;
    const picture = picking(h);
    act(() => h.socket().deliver(picture));
    const shown = decoder.finish(decoder.pending.length - 1);
    await settle();
    expect(dec.chunks).toHaveLength(1);
    expect(dec.closed).toBe(false);
    expect(h.api().frameRef.current).toBe(playing);
    expect(h.api().picking.pictureRef.current).toBe(shown);
    expect(h.socket().sent[h.socket().sent.length - 1]).toBe('{"cmd":"seen-picture","picture":7}');

    act(() => h.socket().deliver(JSON.stringify({ type: "video", codec: null })));
    act(() => h.socket().deliver(frame(0, 0, 10, 10)));
    const run = decoder.finish(decoder.pending.length - 1);
    await settle();
    act(() => h.socket().deliver(picture));
    decoder.finish(decoder.pending.length - 1);
    await settle();
    expect(h.api().frameRef.current!.bitmap).toBe(run as unknown as ImageBitmap);
    h.unmount();
  });

  test("a parameter open when the line dropped is asked for again, after the hello", () => {
    vi.useFakeTimers();
    try {
      const { h } = streaming();
      picking(h);
      const asked = h.socket().sent.find((text) => text.includes("open-picker"));
      const old = h.socket();
      act(() => old.close(1006, ""));
      expect(h.api().picker?.phase).toBe("opening");
      act(() => { vi.advanceTimersByTime(1000); });
      expect(h.socket()).not.toBe(old);
      act(() => h.socket().open());
      expect(h.socket().sent.slice(0, 2)).toEqual(['{"cmd":"hello","accept":["h264"]}', asked]);
      const last = h.socket();
      h.unmount();
      expect(last.sent[last.sent.length - 1]).toBe('{"cmd":"close-picker","done":true}');
    } finally {
      vi.useRealTimers();
    }
  });

  test("the video message configures the decoder and is the only place the surface rect comes from", () => {
    const { h, dec } = streaming();
    expect(dec.configured).toEqual({ codec: "avc1.42E01E", optimizeForLatency: true });

    // The rect is on the announcement, not on each picture — a decoded frame carries no header at all.
    act(() => h.socket().deliver(unit(true)));
    act(() => { dec.emit(); });
    const frameNow = h.api().frameRef.current!;
    expect([frameNow.sx, frameNow.sy, frameNow.sw, frameNow.sh]).toEqual([0, 0, 1920, 1080]);
    h.unmount();
  });

  test("the tag byte says key or delta, which the decoder cannot work out from the bytes", () => {
    const { h, dec } = streaming();
    act(() => h.socket().deliver(unit(true, [1, 2])));
    act(() => h.socket().deliver(unit(false, [3, 4])));

    expect(dec.chunks.map((c) => c.type)).toEqual(["key", "delta"]);
    // The tag is stripped: what reaches the decoder is the access unit and nothing else.
    expect([...dec.chunks[0].data]).toEqual([1, 2]);
    h.unmount();
  });

  test("each picture is released only once its replacement is drawn", () => {
    const { h, dec } = streaming();
    act(() => h.socket().deliver(unit(true)));
    let first!: FakeVideoFrame;
    act(() => { first = dec.emit(); });
    expect(first.closed).toBe(false);

    act(() => h.socket().deliver(unit(false)));
    act(() => { dec.emit(); });
    // A VideoFrame left unclosed stalls the decoder within a few frames; one closed early draws as a blank.
    expect(first.closed).toBe(true);
    h.unmount();
  });

  test("a null codec ends the stream and JPEG frames are read again", async () => {
    const { h, dec } = streaming();
    act(() => h.socket().deliver(JSON.stringify({ type: "video", codec: null })));
    expect(dec.closed).toBe(true);

    act(() => h.socket().deliver(frame(0, 0, 640, 480)));
    decoder.finish();
    await settle();
    expect(h.api().frameRef.current!.sw).toBe(640);
    h.unmount();
  });

  test("a decoder that cannot be configured tells the server to go back to JPEG", () => {
    FakeVideoDecoder.refuseConfigure = true;
    const h = harness();
    act(() => h.socket().open());
    act(() => h.socket().deliver(START));

    // Saying so is the whole recovery: without it the server keeps sending a format this phone cannot read
    // and the canvas simply stops, with nothing anywhere to explain it.
    expect(h.socket().sent).toContain('{"cmd":"hello","accept":[]}');
    h.unmount();
  });

  test("a decoder that errors mid-stream does the same", () => {
    const { h, dec } = streaming();
    act(() => dec.init.error(new Error("hardware decoder gone")));

    expect(dec.closed).toBe(true);
    expect(h.socket().sent).toContain('{"cmd":"hello","accept":[]}');
    h.unmount();
  });

  test("a closed socket takes the decoder with it", () => {
    const { h, dec } = streaming();
    act(() => h.socket().close());
    // A decoder outliving its socket decodes into a frame nothing draws, and holds a hardware context open.
    expect(dec.closed).toBe(true);
    h.unmount();
  });
});

describe("several runs", () => {
  const runs = (selected: string | null, ...ids: string[]) => JSON.stringify({
    type: "runs",
    selected,
    runs: ids.map((id) => ({ id, bot: "Farm", instance: "", state: "running", startedMillis: 0 })),
  });
  const line = JSON.stringify({ type: "trace", line: { ts: 0, level: "info", source: "Bot", text: "x", count: 1 } });
  const thumb = (runId: string) => JSON.stringify({ type: "thumb", runId, jpeg: "QQ==" });

  test("a picked run takes the other's log off the screen once the host shows it", () => {
    const h = harness();
    act(() => {
      h.socket().open();
      h.socket().deliver(runs("a", "a", "b"));
      h.socket().deliver(line);
      h.api().pick("b");
      h.socket().deliver(runs("a", "a", "b")); // the list, read again before the pick was heard
    });
    expect(h.socket().sent).toContain(JSON.stringify({ cmd: "select", run: "b" }));
    expect(h.api().trace).toHaveLength(1);

    act(() => h.socket().deliver(runs("b", "a", "b")));
    expect(h.api().shownRun).toBe("b");
    expect(h.api().trace).toHaveLength(0);
    h.unmount();
  });

  test("a change the host makes by itself keeps the log, as when the run shown ends", () => {
    const h = harness();
    act(() => {
      h.socket().open();
      h.socket().deliver(runs("a", "a"));
      h.socket().deliver(line);
      h.socket().deliver(runs(null));
    });
    expect(h.api().trace).toHaveLength(1);
    h.unmount();
  });

  test("a run the host shows in another's place starts with an empty log", () => {
    const h = harness();
    act(() => {
      h.socket().open();
      h.socket().deliver(runs("a", "a", "b"));
      h.socket().deliver(line);
      h.socket().deliver(runs("b", "b"));
    });
    expect(h.api().trace).toHaveLength(0);
    h.unmount();
  });

  test("a thumbnail goes with its run and with the connection", () => {
    const h = harness();
    act(() => {
      h.socket().open();
      h.socket().deliver(runs("a", "a", "b"));
      h.socket().deliver(thumb("a"));
      h.socket().deliver(thumb("b"));
      h.socket().deliver(runs("a", "a"));
    });
    expect(Object.keys(h.api().thumbs)).toEqual(["a"]);

    act(() => h.socket().close(1006));
    expect(h.api().thumbs).toEqual({});
    h.unmount();
  });
});

describe("the trace", () => {
  const line = (text: string) => JSON.stringify({
    type: "trace", line: { ts: 0, level: "info", source: "Bot", text, count: 1 },
  });
  const state = (run: string) => JSON.stringify({ type: "state", run, backgroundInput: true });

  test("a new run starts the drawer empty, and a resume keeps what it holds", () => {
    const h = harness();
    act(() => {
      h.socket().open();
      h.socket().deliver(state("running"));
      h.socket().deliver(line("first run"));
      h.socket().deliver(state("paused"));
      h.socket().deliver(state("running"));
    });
    expect(h.api().trace.map((l) => l.text)).toEqual(["first run"]);

    act(() => {
      h.socket().deliver(state("stopped"));
      h.socket().deliver(state("running"));
      h.socket().deliver(line("second run"));
    });
    expect(h.api().trace.map((l) => l.text)).toEqual(["second run"]);
    h.unmount();
  });

  test("a reconnect drops what it held, because Studio replays its backlog", () => {
    const h = harness();
    act(() => {
      h.socket().open();
      h.socket().deliver(line("before"));
    });
    expect(h.api().trace).toHaveLength(1);
    act(() => h.socket().open());
    expect(h.api().trace).toHaveLength(0);
    h.unmount();
  });
});

describe("through the relay", () => {
  const RELAY: Endpoint = {
    host: "pilot.botmakerhub.com", port: 443, token: "tok", secure: true,
    relay: { pcId: "mfrggzdfmztwq2lknnwg23tpob", key: "AAECAwQFBgcICQoLDA0ODxAREhMUFRYXGBkaGxwdHh8" },
  };

  test("a relay endpoint dials the relay's phone path, with no token in the URL", () => {
    const h = harness(RELAY);
    expect(h.socket().url).toBe("wss://pilot.botmakerhub.com/relay/phone/mfrggzdfmztwq2lknnwg23tpob");
    h.unmount();
  });

  test("an offline PC is said so, and retried", () => {
    vi.useFakeTimers();
    const h = harness(RELAY);
    act(() => {
      h.socket().open();
      h.socket().deliver('{"type":"offline","v":1}');
      h.socket().close(1000, "Offline");
    });
    expect(h.api().status).toBe("reconnecting");
    expect(h.api().closeNote).toBe("This PC is offline.");
    act(() => vi.advanceTimersByTime(1000));
    expect(FakeSocket.instances).toHaveLength(2);
    h.unmount();
  });

  test("a refused phone is told the pairing changed, and not retried", () => {
    vi.useFakeTimers();
    const h = harness(RELAY);
    act(() => {
      h.socket().open();
      h.socket().close(1008, "The PC refused");
    });
    expect(h.api().status).toBe("rejected");
    expect(h.api().closeNote).toBe("The pairing changed: scan the code again.");
    act(() => vi.advanceTimersByTime(60_000));
    expect(FakeSocket.instances).toHaveLength(1);
    h.unmount();
  });

  test("a direct socket's close reason is not shown", () => {
    const h = harness();
    act(() => {
      h.socket().open();
      h.socket().close(1000, "This PC is offline.");
    });
    expect(h.api().closeNote).toBeNull();
    h.unmount();
  });

  test("a relay socket is offered to the FCM registration; a direct one never is", () => {
    const direct = harness();
    expect(registerPush).not.toHaveBeenCalled();
    direct.unmount();
    const h = harness(RELAY);
    expect(registerPush).toHaveBeenCalledTimes(1);
    expect(registerPush.mock.calls[0][0]).toBeInstanceOf(RelaySocket);
    h.unmount();
  });
});
