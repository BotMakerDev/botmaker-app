import type { Endpoint } from "./types";

const STORAGE_KEY = "botpilot.connections";
const OVERLAYS_KEY = "botpilot.overlays";
const LEGACY_KEY = "botpilot.endpoint"; // pre-history single-endpoint store, migrated on first load
const MAX_CONNECTIONS = 8;

/** A remembered endpoint plus display metadata, so the user can reconnect without rescanning. */
export interface SavedConnection {
  endpoint: Endpoint;
  label: string;
  lastConnected: number;
}

/**
 * The endpoint to connect to on load, or {@code null} to show the connect screen.
 *
 * When the app is served by Studio (http/https origin) with a {@code ?token=} query param, connect to that
 * same origin automatically. Otherwise (e.g. the Capacitor APK loading from https://localhost) fall back to
 * the most-recent saved connection from a previous manual connect.
 */
export function initialEndpoint(): Endpoint | null {
  const loc = window.location;
  const servedByStudio = loc.protocol === "http:" || loc.protocol === "https:";
  // Served by the relay at /p/<pcId>: the secrets are in the fragment only, never in the query. Parse them,
  // then take them out of the address bar (and the history entry) whether or not they were usable.
  if (servedByStudio && isRelayPath(loc.pathname)) {
    const fresh = loc.hash ? relayEndpoint(new URL(loc.href)) : null;
    if (loc.hash) window.history.replaceState(window.history.state, "", loc.pathname + loc.search);
    if (fresh && validEndpoint(fresh)) return fresh;
    // No usable fragment (a reload): only the saved connection to the PC this page names. The newest one may be
    // another PC, and opening it from here would show the wrong machine.
    const pcId = /^\/p\/([^/]*)\/?$/.exec(loc.pathname)?.[1];
    // A malformed path names no PC: an undefined pcId would match every saved direct connection.
    if (!pcId || !PC_ID.test(pcId)) return null;
    return loadConnections().find((c) => c.endpoint.relay?.pcId === pcId)?.endpoint ?? null;
  }
  const token = new URLSearchParams(loc.search).get("token");
  if (servedByStudio && token) {
    return {
      host: loc.hostname,
      port: Number(loc.port) || (loc.protocol === "https:" ? 443 : 80),
      token,
      secure: loc.protocol === "https:",
    };
  }
  return loadConnections()[0]?.endpoint ?? null;
}

/** A human-friendly name for an endpoint: the DNS host for HTTPS/Funnel, else host:port for LAN/direct. */
export function connectionLabel(ep: Endpoint): string {
  if (ep.relay) return `${ep.host} (relay)`;
  return ep.secure ? ep.host : `${ep.host}:${ep.port}`;
}

/** Stable identity of an endpoint (host+port) — a re-pair with a fresh token updates the same entry. */
export function endpointKey(ep: Endpoint): string {
  const base = `${ep.secure ? "wss" : "ws"}://${ep.host}:${ep.port}`;
  // Every PC behind one relay shares its host and port; the pcId is what tells them apart.
  return ep.relay ? `${base}/p/${ep.relay.pcId}` : base;
}

export function wsUrl(ep: Endpoint): string {
  const proto = ep.secure ? "wss" : "ws";
  if (ep.relay) {
    // No token or key here: the token travels inside the first encrypted frame.
    const defaultPort = ep.secure ? 443 : 80;
    const authority = ep.port === defaultPort ? ep.host : `${ep.host}:${ep.port}`;
    return `${proto}://${authority}/relay/phone/${ep.relay.pcId}`;
  }
  return `${proto}://${ep.host}:${ep.port}/ws?token=${encodeURIComponent(ep.token)}`;
}

/** Whether a socket can be opened to this address at all: a bare host name or IP, and a real port. */
export function validEndpoint(ep: Endpoint): boolean {
  if (ep.relay) {
    if (typeof ep.relay.pcId !== "string" || !PC_ID.test(ep.relay.pcId)) return false;
    if (typeof ep.relay.key !== "string" || !RELAY_KEY.test(ep.relay.key)) return false;
    // Plain ws to a relay is for dev hosts on this machine or the LAN; a public host needs TLS.
    if (!ep.secure && !isLocalHost(ep.host)) return false;
  }
  if (!/^([^\s/\\?#@:[\]%]+|\[[0-9a-fA-F:.]+\])$/.test(ep.host)) return false;
  if (!Number.isInteger(ep.port) || ep.port < 1 || ep.port > 65535) return false;
  try {
    new URL(wsUrl(ep));
    return true;
  } catch {
    return false;
  }
}

/** All saved connections, most-recently-connected first. Migrates the legacy single-endpoint key once. */
export function loadConnections(): SavedConnection[] {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    // An address saved before it was checked would be reconnected to on every launch.
    if (raw) return (JSON.parse(raw) as SavedConnection[]).filter((c) => validEndpoint(c.endpoint));
  } catch {
    /* fall through to migration / empty */
  }
  // One-time migration from the old single-endpoint store.
  try {
    const legacy = localStorage.getItem(LEGACY_KEY);
    if (legacy) {
      const ep = JSON.parse(legacy) as Endpoint;
      const migrated: SavedConnection[] = [
        { endpoint: ep, label: connectionLabel(ep), lastConnected: Date.now() },
      ];
      localStorage.setItem(STORAGE_KEY, JSON.stringify(migrated));
      localStorage.removeItem(LEGACY_KEY);
      return migrated;
    }
  } catch {
    /* ignore */
  }
  return [];
}

function persist(list: SavedConnection[]): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(list.slice(0, MAX_CONNECTIONS)));
  } catch {
    /* ignore */
  }
}

/** Adds or refreshes a connection (dedup by host+port), moving it to the front. Returns the new list. */
export function upsertConnection(ep: Endpoint, label?: string): SavedConnection[] {
  const key = endpointKey(ep);
  const rest = loadConnections().filter((c) => endpointKey(c.endpoint) !== key);
  const list: SavedConnection[] = [
    { endpoint: ep, label: label ?? connectionLabel(ep), lastConnected: Date.now() },
    ...rest,
  ];
  persist(list);
  return list;
}

/** Bumps the lastConnected time of an existing entry (called once a socket actually opens). */
export function touchConnection(ep: Endpoint): void {
  const key = endpointKey(ep);
  const list = loadConnections();
  const found = list.find((c) => endpointKey(c.endpoint) === key);
  if (found) {
    found.lastConnected = Date.now();
    list.sort((a, b) => b.lastConnected - a.lastConnected);
    persist(list);
  } else {
    upsertConnection(ep);
  }
}

/** Removes a saved connection by its host+port identity. Returns the new list. */
export function removeConnection(ep: Endpoint): SavedConnection[] {
  const key = endpointKey(ep);
  const list = loadConnections().filter((c) => endpointKey(c.endpoint) !== key);
  persist(list);
  return list;
}

/**
 * Whether to draw the telemetry overlay layer. Defaults to **on**: the overlays are the only thing on the
 * stream that says what the bot is looking at, so a user who has never heard of the setting should see them.
 * Only an explicit "off" turns it off — a storage read that fails, or a value from some future version, is
 * not a reason to hide them.
 */
export function loadOverlaysEnabled(): boolean {
  try {
    return localStorage.getItem(OVERLAYS_KEY) !== "off";
  } catch {
    return true;
  }
}

export function saveOverlaysEnabled(on: boolean): void {
  try {
    localStorage.setItem(OVERLAYS_KEY, on ? "on" : "off");
  } catch {
    /* ignore */
  }
}

/** A PC's id on the relay: 128 random bits in base32 lowercase, no padding. */
const PC_ID = /^[a-z2-7]{26}$/;
/** The relay key: 32 random bytes in base64url, no padding. */
const RELAY_KEY = /^[A-Za-z0-9_-]{43}$/;

/** localhost, loopback and private (RFC 1918) IPv4 literals, and ::1: the only hosts a relay may be reached on without TLS. */
function isLocalHost(host: string): boolean {
  if (host === "localhost" || host === "[::1]") return true;
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  if (m.slice(1).some((o) => Number(o) > 255)) return false;
  return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

/**
 * What a pasted link should do. A relay link connects at once, like a scanned QR: it is never copied into the
 * manual form, whose submit builds a direct {@code /ws?token=} URL and would send the token to the relay.
 */
export type PastedLink =
  | { kind: "connect"; ep: Endpoint }
  | { kind: "fill"; ep: Endpoint }
  | { kind: "invalid" };

export function pastedLink(text: string): PastedLink | null {
  const ep = parseUrl(text);
  if (!ep) return null;
  if (ep.relay) return validEndpoint(ep) ? { kind: "connect", ep } : { kind: "invalid" };
  return { kind: "fill", ep };
}

/** A relay pairing link lives under /p/; anything there is read as one, and is invalid if it is malformed. */
function isRelayPath(pathname: string): boolean {
  return pathname.startsWith("/p/");
}

/**
 * The endpoint of a relay link {@code <base>/p/<pcId>#t=<token>&k=<key>}, or {@code null} if the pcId, the token
 * or the key is missing or malformed. Only the fragment is read for secrets; a query is ignored.
 */
function relayEndpoint(u: URL): Endpoint | null {
  const m = /^\/p\/([^/]*)\/?$/.exec(u.pathname);
  if (!m || !PC_ID.test(m[1])) return null;
  // A literal + is part of the value (URLSearchParams would read it as a space).
  const frag = new URLSearchParams(u.hash.replace(/^#/, "").replace(/\+/g, "%2B"));
  const token = frag.get("t");
  const key = frag.get("k");
  if (!token || !key || !RELAY_KEY.test(key)) return null;
  const secure = u.protocol === "https:";
  return {
    host: u.hostname,
    port: Number(u.port) || (secure ? 443 : 80),
    token,
    secure,
    relay: { pcId: m[1], key },
  };
}

/** Parses a pasted/scanned URL like {@code http://100.64.0.1:12345/?token=abc} into an Endpoint, if valid. */
export function parseUrl(input: string): Endpoint | null {
  try {
    const u = new URL(input.trim());
    if (isRelayPath(u.pathname)) return relayEndpoint(u);
    const token = u.searchParams.get("token") ?? "";
    return {
      host: u.hostname,
      port: Number(u.port) || (u.protocol === "https:" ? 443 : 80),
      token,
      secure: u.protocol === "https:",
    };
  } catch {
    return null;
  }
}
