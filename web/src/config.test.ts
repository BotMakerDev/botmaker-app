import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  connectionLabel,
  initialEndpoint,
  loadConnections,
  parseUrl,
  removeConnection,
  touchConnection,
  upsertConnection,
  validEndpoint,
  wsUrl,
  endpointKey,
  pastedLink,
} from "./config";
import type { Endpoint } from "./types";

/**
 * `config.ts` is the only module that writes to a real user's device and reads it back on the next
 * launch, so every behaviour here is one someone has already stored: a saved list, a legacy key from an
 * older build, a token that has been re-issued. The migration in particular can only ever be tested
 * before it is needed — once it has run on a device it never runs again.
 */

const STORAGE_KEY = "botpilot.connections";
const LEGACY_KEY = "botpilot.endpoint";

function ep(host: string, port: number, token = "t", secure = false): Endpoint {
  return { host, port, token, secure };
}

beforeEach(() => {
  localStorage.clear();
  history.replaceState({}, "", "/");
});

describe("validEndpoint", () => {
  test("names, addresses and bracketed IPv6 pass; a scheme, a space or a bad port do not", () => {
    for (const host of ["192.168.1.9", "pc.example.ts.net", "[fe80::1]"]) {
      expect(validEndpoint(ep(host, 8080)), host).toBe(true);
    }
    for (const host of ["", "http://192.168.1.9", "my pc", "a/b", "[nope"]) {
      expect(validEndpoint(ep(host, 8080)), host).toBe(false);
    }
    for (const port of [0, 1.5, 70000, NaN]) expect(validEndpoint(ep("pc", port))).toBe(false);
  });

  test("an unusable address saved by an earlier build is not offered again", () => {
    localStorage.setItem(STORAGE_KEY, JSON.stringify([
      { endpoint: ep("my pc", 8080), label: "bad", lastConnected: 2 },
      { endpoint: ep("192.168.1.9", 8080), label: "good", lastConnected: 1 },
    ]));
    expect(loadConnections().map((c) => c.label)).toEqual(["good"]);
  });
});

describe("parseUrl", () => {
  test("a pairing URL becomes the endpoint it names", () => {
    expect(parseUrl("http://100.64.0.1:12345/?token=abc")).toEqual({
      host: "100.64.0.1",
      port: 12345,
      token: "abc",
      secure: false,
    });
  });

  test("a URL with no token parses, with an empty token", () => {
    // Not rejected: the connect screen wants to show the host it understood, and the server is what
    // refuses an empty token.
    expect(parseUrl("http://192.168.1.9:8080/")).toEqual({
      host: "192.168.1.9",
      port: 8080,
      token: "",
      secure: false,
    });
  });

  test("https with no explicit port is 443, http is 80", () => {
    expect(parseUrl("https://pilot.example.ts.net/?token=x")).toEqual({
      host: "pilot.example.ts.net",
      port: 443,
      token: "x",
      secure: true,
    });
    expect(parseUrl("http://pilot.example.com/?token=x")?.port).toBe(80);
  });

  test("surrounding whitespace is tolerated, because this is pasted by hand", () => {
    expect(parseUrl("  http://10.0.0.2:9000/?token=k  ")?.host).toBe("10.0.0.2");
  });

  test("anything that is not a URL is null rather than a throw", () => {
    expect(parseUrl("not a url")).toBeNull();
    expect(parseUrl("")).toBeNull();
    expect(parseUrl("100.64.0.1:12345")).toBeNull();
  });
});

describe("connectionLabel", () => {
  test("a secure endpoint is labelled by host alone, a LAN one by host:port", () => {
    expect(connectionLabel(ep("pilot.example.ts.net", 443, "t", true))).toBe("pilot.example.ts.net");
    expect(connectionLabel(ep("192.168.1.9", 8080))).toBe("192.168.1.9:8080");
  });
});

describe("upsertConnection", () => {
  test("a re-pair with a fresh token updates the existing entry rather than adding one", () => {
    upsertConnection(ep("192.168.1.9", 8080, "old"));
    const list = upsertConnection(ep("192.168.1.9", 8080, "new"));
    expect(list).toHaveLength(1);
    expect(list[0].endpoint.token).toBe("new");
    expect(loadConnections()[0].endpoint.token).toBe("new");
  });

  test("the newest connection is first", () => {
    upsertConnection(ep("a", 1));
    upsertConnection(ep("b", 2));
    expect(loadConnections().map((c) => c.endpoint.host)).toEqual(["b", "a"]);
  });

  test("an explicit label wins over the derived one", () => {
    expect(upsertConnection(ep("192.168.1.9", 8080), "Desk PC")[0].label).toBe("Desk PC");
    expect(upsertConnection(ep("10.0.0.4", 8080))[0].label).toBe("10.0.0.4:8080");
  });

  test("the same host and port over ws and wss are two entries, not one", () => {
    // The doc comment says the identity is host+port; the key it actually builds includes the scheme.
    // Pinning the real behaviour: re-pairing the same machine through a Funnel hostname keeps the LAN
    // entry alongside it, which is what a user wants — but it is not what the comment says.
    upsertConnection(ep("host.example", 443, "t", false));
    const list = upsertConnection(ep("host.example", 443, "t", true));
    expect(list).toHaveLength(2);
  });

  test("only eight connections are kept on the device", () => {
    for (let i = 0; i < 10; i++) upsertConnection(ep(`h${i}`, 1000 + i));
    const stored = JSON.parse(localStorage.getItem(STORAGE_KEY)!);
    expect(stored).toHaveLength(8);
    expect(stored[0].endpoint.host).toBe("h9");
    expect(loadConnections().map((c) => c.endpoint.host)).not.toContain("h0");
  });

  test("the returned list is the pre-truncation one, so a caller that renders it shows nine", () => {
    for (let i = 0; i < 8; i++) upsertConnection(ep(`h${i}`, 1000 + i));
    // Characterisation, not endorsement: `persist` slices to eight, `upsertConnection` returns the list
    // it was handed. The stored and returned lists disagree for exactly one render.
    expect(upsertConnection(ep("h8", 1008))).toHaveLength(9);
    expect(loadConnections()).toHaveLength(8);
  });
});

describe("touchConnection", () => {
  // The ordering is by wall-clock stamp, so the test has to advance the clock the way a user does.
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(1_700_000_000_000);
  });
  afterEach(() => vi.useRealTimers());

  test("connecting to an older entry moves it back to the front", () => {
    upsertConnection(ep("a", 1));
    vi.advanceTimersByTime(1000);
    upsertConnection(ep("b", 2));
    expect(loadConnections()[0].endpoint.host).toBe("b");
    vi.advanceTimersByTime(1000);
    touchConnection(ep("a", 1));
    expect(loadConnections()[0].endpoint.host).toBe("a");
  });

  test("two entries stamped in the same millisecond keep the order they were in", () => {
    // Characterisation: the reorder is a sort on `lastConnected`, so a touch that lands in the same
    // millisecond as the entry ahead of it is a no-op. Harmless in the field — a person cannot connect
    // twice inside a millisecond — but it is why this file runs on a fake clock.
    upsertConnection(ep("a", 1));
    upsertConnection(ep("b", 2));
    touchConnection(ep("a", 1));
    expect(loadConnections()[0].endpoint.host).toBe("b");
  });

  test("touching an endpoint that was never saved saves it", () => {
    touchConnection(ep("fresh", 7));
    expect(loadConnections().map((c) => c.endpoint.host)).toEqual(["fresh"]);
  });

  test("touching keeps the stored token, since the entry is the one that was paired", () => {
    upsertConnection(ep("a", 1, "paired"));
    touchConnection(ep("a", 1, "ignored"));
    expect(loadConnections()[0].endpoint.token).toBe("paired");
  });
});

describe("removeConnection", () => {
  test("forgetting one entry leaves the others", () => {
    upsertConnection(ep("a", 1));
    upsertConnection(ep("b", 2));
    expect(removeConnection(ep("a", 1)).map((c) => c.endpoint.host)).toEqual(["b"]);
    expect(loadConnections()).toHaveLength(1);
  });

  test("forgetting something that was never saved is harmless", () => {
    upsertConnection(ep("a", 1));
    expect(removeConnection(ep("z", 9))).toHaveLength(1);
  });
});

describe("loadConnections", () => {
  test("the legacy single-endpoint key is migrated once and then removed", () => {
    localStorage.setItem(LEGACY_KEY, JSON.stringify(ep("192.168.1.9", 8080, "legacy")));
    const migrated = loadConnections();
    expect(migrated).toHaveLength(1);
    expect(migrated[0].endpoint.token).toBe("legacy");
    expect(migrated[0].label).toBe("192.168.1.9:8080");
    expect(localStorage.getItem(LEGACY_KEY)).toBeNull();
    expect(JSON.parse(localStorage.getItem(STORAGE_KEY)!)).toHaveLength(1);
    // Second call reads the migrated store, not the legacy key that is now gone.
    expect(loadConnections()).toHaveLength(1);
  });

  test("a saved list wins over a legacy key that was never cleaned up", () => {
    upsertConnection(ep("current", 1));
    localStorage.setItem(LEGACY_KEY, JSON.stringify(ep("stale", 2)));
    expect(loadConnections().map((c) => c.endpoint.host)).toEqual(["current"]);
  });

  test("a corrupt store is an empty list, not a crash on launch", () => {
    localStorage.setItem(STORAGE_KEY, "{not json");
    expect(loadConnections()).toEqual([]);
  });

  test("a corrupt store falls through to the legacy migration", () => {
    localStorage.setItem(STORAGE_KEY, "{not json");
    localStorage.setItem(LEGACY_KEY, JSON.stringify(ep("rescued", 3)));
    expect(loadConnections().map((c) => c.endpoint.host)).toEqual(["rescued"]);
  });

  test("nothing stored is an empty list", () => {
    expect(loadConnections()).toEqual([]);
  });
});

describe("initialEndpoint", () => {
  test("served by Studio with a token, it connects to the origin that served it", () => {
    history.replaceState({}, "", "/?token=abc123");
    const found = initialEndpoint();
    expect(found).not.toBeNull();
    expect(found!.token).toBe("abc123");
    expect(found!.host).toBe(location.hostname);
    expect(found!.secure).toBe(location.protocol === "https:");
  });

  test("no token means the most recent saved connection", () => {
    upsertConnection(ep("a", 1));
    upsertConnection(ep("b", 2));
    expect(initialEndpoint()?.host).toBe("b");
  });

  test("no token and nothing saved means the connect screen", () => {
    expect(initialEndpoint()).toBeNull();
  });

  test("a token in the URL wins over a saved connection", () => {
    upsertConnection(ep("saved", 1));
    history.replaceState({}, "", "/?token=fromurl");
    expect(initialEndpoint()?.token).toBe("fromurl");
  });
});

describe("relay pairing links", () => {
  const PC_ID = "mfrggzdfmztwq2lknnwg23tpob"; // 26 chars of [a-z2-7]
  const KEY = "A".repeat(42) + "_"; // 43 chars of base64url, as 32 bytes encode
  const link = (id = PC_ID, frag = `t=tok&k=${KEY}`, base = "https://pilot.botmakerhub.com") =>
    `${base}/p/${id}#${frag}`;

  test("the fixtures have the shapes the PC builds", () => {
    expect(PC_ID).toMatch(/^[a-z2-7]{26}$/);
    expect(KEY).toHaveLength(43);
  });

  test("a relay link parses into host, 443, token, secure and the relay pcId and key", () => {
    expect(parseUrl(link())).toEqual({
      host: "pilot.botmakerhub.com",
      port: 443,
      token: "tok",
      secure: true,
      relay: { pcId: PC_ID, key: KEY },
    });
  });

  test("a dev override over http keeps its port, and defaults to 80", () => {
    const withPort = parseUrl(link(PC_ID, `t=tok&k=${KEY}`, "http://localhost:8099"));
    expect(withPort).toMatchObject({ host: "localhost", port: 8099, secure: false });
    expect(withPort?.relay?.pcId).toBe(PC_ID);
    expect(parseUrl(link(PC_ID, `t=tok&k=${KEY}`, "http://relay.test"))?.port).toBe(80);
  });

  test("the order of t and k in the fragment does not matter", () => {
    expect(parseUrl(link(PC_ID, `k=${KEY}&t=tok`))?.relay?.key).toBe(KEY);
  });

  test("a link with no token, no key, or an empty one is invalid, like any unparsable link", () => {
    expect(parseUrl(link(PC_ID, `k=${KEY}`))).toBeNull();
    expect(parseUrl(link(PC_ID, "t=tok"))).toBeNull();
    expect(parseUrl(link(PC_ID, `t=&k=${KEY}`))).toBeNull();
    expect(parseUrl(link(PC_ID, "t=tok&k="))).toBeNull();
    expect(parseUrl(`https://pilot.botmakerhub.com/p/${PC_ID}`)).toBeNull();
  });

  test("secrets in the query of a relay link are not accepted", () => {
    expect(parseUrl(`https://pilot.botmakerhub.com/p/${PC_ID}?token=tok&k=${KEY}`)).toBeNull();
  });

  test("a malformed pcId or key is invalid", () => {
    for (const id of ["abc", PC_ID.toUpperCase(), PC_ID.slice(1), PC_ID + "a", "1" + PC_ID.slice(1)]) {
      expect(parseUrl(link(id)), id).toBeNull();
    }
    expect(parseUrl(link(PC_ID, "t=tok&k=short"))).toBeNull();
    expect(parseUrl(link(PC_ID, `t=tok&k=${"A".repeat(43)}=`))).toBeNull();
  });

  test("old direct links parse exactly as before, with no relay field", () => {
    const direct = parseUrl("http://100.64.0.1:12345/?token=abc");
    expect(direct).toEqual({ host: "100.64.0.1", port: 12345, token: "abc", secure: false });
    expect(direct).not.toHaveProperty("relay");
  });

  test("wsUrl of a relay endpoint names the phone socket and carries no secret", () => {
    const url = wsUrl(parseUrl(link())!);
    expect(url).toBe(`wss://pilot.botmakerhub.com/relay/phone/${PC_ID}`);
    expect(url).not.toContain("token=");
    expect(url).not.toContain("tok");
    expect(url).not.toContain(KEY);
  });

  test("wsUrl uses ws:// when not secure, and keeps a non-default port", () => {
    expect(wsUrl(parseUrl(link(PC_ID, `t=tok&k=${KEY}`, "http://relay.test"))!)).toBe(
      `ws://relay.test/relay/phone/${PC_ID}`,
    );
    expect(wsUrl(parseUrl(link(PC_ID, `t=tok&k=${KEY}`, "http://localhost:8099"))!)).toBe(
      `ws://localhost:8099/relay/phone/${PC_ID}`,
    );
  });

  test("connectionLabel is the host and (relay)", () => {
    expect(connectionLabel(parseUrl(link())!)).toBe("pilot.botmakerhub.com (relay)");
  });

  test("validEndpoint accepts a parsed relay endpoint and rejects a bad pcId", () => {
    const e = parseUrl(link())!;
    expect(validEndpoint(e)).toBe(true);
    expect(validEndpoint({ ...e, relay: { pcId: "../x", key: KEY } })).toBe(false);
  });

  test("two PCs behind the same relay are two saved entries; a re-pair of one updates it", () => {
    const a = parseUrl(link())!;
    const b = parseUrl(link("a".repeat(26)))!;
    upsertConnection(a);
    expect(upsertConnection(b)).toHaveLength(2);
    expect(upsertConnection({ ...a, token: "fresh" })).toHaveLength(2);
  });

  test("a saved relay endpoint comes back with its relay key", () => {
    upsertConnection(parseUrl(link())!);
    expect(loadConnections()[0].endpoint.relay).toEqual({ pcId: PC_ID, key: KEY });
  });

  describe("initialEndpoint", () => {
    test("served at /p/<pcId> with the fragment, it connects through the relay and clears the fragment", () => {
      history.replaceState({}, "", `/p/${PC_ID}?x=1#t=tok&k=${KEY}`);
      const found = initialEndpoint();
      expect(found).toMatchObject({
        host: location.hostname,
        token: "tok",
        secure: location.protocol === "https:",
        relay: { pcId: PC_ID, key: KEY },
      });
      expect(location.hash).toBe("");
      expect(location.pathname).toBe(`/p/${PC_ID}`);
      expect(location.search).toBe("?x=1");
      expect(location.href).not.toContain("tok");
      expect(location.href).not.toContain(KEY);
    });

    test("a /p/ page without a usable fragment never falls back to ?token= or to an unrelated saved connection", () => {
      upsertConnection(ep("saved", 1));
      history.replaceState({}, "", `/p/${PC_ID}?token=nope`);
      expect(initialEndpoint()).toBeNull();
    });

    test("a /p/ page with a broken fragment gets it cleared anyway", () => {
      history.replaceState({}, "", `/p/${PC_ID}#t=tok`);
      expect(initialEndpoint()).toBeNull();
      expect(location.hash).toBe("");
    });
  });
});

describe("relay links: fix round 1", () => {
  const PC_A = "mfrggzdfmztwq2lknnwg23tpob";
  const PC_B = "nbswy3dpeb3w64tmmqqhe2lknn";
  const KEY = "A".repeat(42) + "_";
  const link = (id: string, base = "https://pilot.botmakerhub.com") => `${base}/p/${id}#t=tok&k=${KEY}`;

  describe("pastedLink", () => {
    test("a relay link connects straight away and is never copied into the manual form", () => {
      const out = pastedLink(link(PC_A));
      expect(out?.kind).toBe("connect");
      expect(out && "ep" in out ? out.ep.relay : undefined).toEqual({ pcId: PC_A, key: KEY });
    });

    test("a relay link over plain http to a public host is not usable", () => {
      expect(pastedLink(link(PC_A, "http://pilot.botmakerhub.com"))).toEqual({ kind: "invalid" });
    });

    test("a direct link fills the form, as before", () => {
      const out = pastedLink("http://100.64.0.1:12345/?token=abc");
      expect(out).toEqual({
        kind: "fill",
        ep: { host: "100.64.0.1", port: 12345, token: "abc", secure: false },
      });
    });

    test("text that is not a link is nothing", () => {
      expect(pastedLink("hello")).toBeNull();
      expect(pastedLink(`https://pilot.botmakerhub.com/p/${PC_A}`)).toBeNull();
    });
  });

  test("no endpoint that carries relay ever gets a ?token= URL", () => {
    const e = { host: "pilot.botmakerhub.com", port: 443, token: "secret", secure: true, relay: { pcId: PC_A, key: KEY } };
    for (const variant of [e, { ...e, port: 8443 }, { ...e, secure: false, host: "localhost", port: 80 }]) {
      expect(wsUrl(variant)).not.toMatch(/token|secret|\?/);
    }
  });

  describe("initialEndpoint on a /p/ page with no fragment", () => {
    const saved = (id: string, host = "pilot.botmakerhub.com") => ({
      host, port: 443, token: "t-" + id, secure: true, relay: { pcId: id, key: KEY },
    });

    test("returns the saved connection of that pcId, not the newest one", () => {
      upsertConnection(saved(PC_A));
      upsertConnection(saved(PC_B)); // newest
      history.replaceState({}, "", `/p/${PC_A}`);
      expect(initialEndpoint()?.relay?.pcId).toBe(PC_A);
      history.replaceState({}, "", `/p/${PC_B}`);
      expect(initialEndpoint()?.relay?.pcId).toBe(PC_B);
    });

    test("no saved connection for that pcId means the connect screen, even if others are saved", () => {
      upsertConnection(saved(PC_B));
      upsertConnection(ep("lan", 1));
      history.replaceState({}, "", `/p/${PC_A}`);
      expect(initialEndpoint()).toBeNull();
    });

    test("a broken fragment is handled the same way", () => {
      upsertConnection(saved(PC_B));
      history.replaceState({}, "", `/p/${PC_A}#t=tok`);
      expect(initialEndpoint()).toBeNull();
    });

    test("a malformed /p/ path names no PC, so it never opens a saved direct connection", () => {
      upsertConnection(ep("lan", 1));
      upsertConnection(saved(PC_B));
      for (const path of ["/p/a/b", "/p/", "/p/NOT-A-PC-ID"]) {
        history.replaceState({}, "", path);
        expect(initialEndpoint(), path).toBeNull();
      }
    });
  });

  test("a relay link served over plain http from a public host is not trusted", () => {
    // jsdom serves from http://localhost, a dev host, so only the validity rule is shown here.
    const e = { host: "pilot.botmakerhub.com", port: 80, token: "t", secure: false, relay: { pcId: PC_A, key: KEY } };
    expect(validEndpoint(e)).toBe(false);
  });

  describe("endpointKey", () => {
    test("two PCs behind one relay have two keys; a direct endpoint keeps its old one", () => {
      const a = { host: "r", port: 443, token: "t", secure: true, relay: { pcId: PC_A, key: KEY } };
      const b = { ...a, relay: { pcId: PC_B, key: KEY } };
      expect(endpointKey(a)).not.toBe(endpointKey(b));
      expect(endpointKey(ep("192.168.1.9", 8080))).toBe("ws://192.168.1.9:8080");
    });
  });

  describe("validEndpoint for relay endpoints", () => {
    const base = { host: "pilot.botmakerhub.com", port: 443, token: "t", secure: true };
    test("a good key and pcId pass; a bad key or pcId does not", () => {
      expect(validEndpoint({ ...base, relay: { pcId: PC_A, key: KEY } })).toBe(true);
      expect(validEndpoint({ ...base, relay: { pcId: PC_A, key: "short" } })).toBe(false);
      expect(validEndpoint({ ...base, relay: { pcId: PC_A, key: KEY + "=" } })).toBe(false);
      expect(validEndpoint({ ...base, relay: { pcId: "../x", key: KEY } })).toBe(false);
    });

    test("without TLS only a local or private address is valid", () => {
      const plain = (host: string, port = 8099) => ({ ...base, host, port, secure: false, relay: { pcId: PC_A, key: KEY } });
      for (const h of ["localhost", "127.0.0.1", "10.0.0.5", "172.16.0.1", "172.31.255.1", "192.168.1.40", "[::1]"]) {
        expect(validEndpoint(plain(h)), h).toBe(true);
      }
      for (const h of ["pilot.botmakerhub.com", "8.8.8.8", "172.32.0.1", "192.169.1.1", "example.com"]) {
        expect(validEndpoint(plain(h)), h).toBe(false);
      }
    });

    test("a direct endpoint without TLS is as valid as before", () => {
      expect(validEndpoint(ep("pilot.example.com", 8080))).toBe(true);
    });
  });

  test("a + in a fragment value stays a +, not a space", () => {
    // The PC's token is base64url and cannot hold one; a stray + must still not become a different secret.
    const parsed = parseUrl(`https://pilot.botmakerhub.com/p/${PC_A}#t=a+b&k=${KEY}`);
    expect(parsed?.token).toBe("a+b");
  });
});
