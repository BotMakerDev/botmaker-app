import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";

/**
 * I4 (spec § End-to-end encryption): the app's trust rests on running its own bundled code. The relay serves the same
 * web app at /p/<pcId> for browsers; if the APK ever loaded that page (a Capacitor server.url, an allowNavigation
 * to the relay, or the app navigating there), the relay could serve code that reads the key. These read the sources.
 */

const WEB = join(__dirname, "..");
const ROOT = join(WEB, "..");

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const path = join(dir, e.name);
    if (e.isDirectory()) return sources(path);
    return /\.(ts|tsx)$/.test(e.name) && !/\.test\.tsx?$/.test(e.name) ? [path] : [];
  });
}

describe("the app runs its bundled code, never the relay's page", () => {
  test("capacitor.config.ts sets no server.url and allows no navigation", () => {
    const config = readFileSync(join(ROOT, "capacitor.config.ts"), "utf8");
    expect(config).not.toMatch(/\burl\s*:/);
    expect(config).not.toMatch(/allowNavigation/);
    expect(config).toMatch(/webDir:\s*"web\/dist"/);
  });

  test("no app code navigates the page or opens another", () => {
    const hits = sources(join(WEB, "src")).flatMap((file) => {
      const text = readFileSync(file, "utf8");
      return /location\.(href\s*=|assign|replace)|window\.open\(|location\s*=/.test(text) ? [file] : [];
    });
    expect(hits).toEqual([]);
  });

  test("the privacy line says what the relay and Google learn, and the browser caveat stays separate", async () => {
    const { PRIVACY_RELAY, PRIVACY_BROWSER } = await import("./ConnectScreen");
    for (const said of ["IP addresses", "when", "how much data", "Google", "woken"]) {
      expect(PRIVACY_RELAY).toContain(said);
    }
    expect(PRIVACY_BROWSER).toContain("served by the relay");
    expect(PRIVACY_RELAY).not.toContain("browser");
  });

  test("forgetting a relay PC says what the phone keeps, and for how long", async () => {
    const { FORGET_KEEPS } = await import("./ConnectScreen");
    expect(FORGET_KEEPS).toBe(
      "Until the relay confirms, this phone keeps what it needs to stop notifications (at most 7 days).");
  });
});
