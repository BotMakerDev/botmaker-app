import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { expect, test, vi } from "vitest";

type Decoded = (result: { getText: () => string } | null) => void;
const camera = vi.hoisted(() => ({ starts: 0, stops: 0, decoded: null as unknown }));
vi.mock("@zxing/browser", () => ({
  BrowserQRCodeReader: class {
    async decodeFromConstraints(_constraints: unknown, _video: unknown, decoded: unknown) {
      camera.starts++;
      camera.decoded = decoded;
      return { stop: () => camera.stops++ };
    }
  },
}));

import { QrScanner } from "./QrScanner";

test("a page that renders again keeps the camera, and the code goes to its latest handler", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue();
  const root = createRoot(document.createElement("div"));
  const first = vi.fn();
  const second = vi.fn();
  await act(async () => root.render(createElement(QrScanner, { onResult: first, onCancel: () => {} })));
  await act(async () => root.render(createElement(QrScanner, { onResult: second, onCancel: () => {} })));
  expect([camera.starts, camera.stops]).toEqual([1, 0]);

  (camera.decoded as Decoded)({ getText: () => "link" });
  expect(first).not.toHaveBeenCalled();
  expect(second).toHaveBeenCalledExactlyOnceWith("link");

  await act(async () => root.unmount());
  expect(camera.stops).toBe(1);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
