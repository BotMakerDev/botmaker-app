/*
 * The bots of the BotMaker catalog (botmaker-catalog's generated catalog.json), read by the website's rules
 * (botmakerdev.github.io/src/lib/catalog-read.mjs): a row that is wrong is left out and the others still show, while a
 * catalog that cannot be read is an error, never an empty gallery. Nothing here is trusted with more than a name: the
 * PC a bot is sent to checks it against the signed catalog, and Studio asks before it fetches anything.
 */

export const CATALOG_URL = "https://raw.githubusercontent.com/BotMakerDev/botmaker-catalog/main/catalog.json";

/** The schemas this app reads (botmaker-cli `Catalog.SCHEMA_VERSION`): 6 only added fields to 5. */
const SCHEMAS: unknown[] = [5, 6];

/** Each rank, as the website names it. */
const RANK_LABELS = new Map([["admin", "Official"], ["trusted", "Trusted"], ["community", "Community"]]);

export interface Bot {
  /** `owner/name`, its identity in the catalog and what the relay is sent. */
  repo: string;
  name: string;
  owner: string;
  description: string;
  rankLabel: string;
  /** The newest release offered. */
  tag: string;
  /** Absent when none was counted, which is not zero. */
  downloads?: number;
  /** Its icon.png's address, where the repository may have none. */
  icon?: string;
  /** Whether a release carries the file Studio opens; a bot without one cannot be sent. */
  sendable: boolean;
}

type Json = Record<string, unknown>;

// The characters GitHub allows, since a repository lands in links; a name of dots only would walk one up a level.
const REPO = /^[A-Za-z0-9-]+\/(?!\.+$)[A-Za-z0-9._-]+$/;
const COMMIT = /^[0-9a-f]{7,40}$/;
const SHA256 = /^[0-9a-f]{64}$/;

const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);
const text = (v: unknown): string => (typeof v === "string" ? v : "");
const list = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

/** Every `owner/name@tag` an advisory not withdrawn names, the repository in lower case. */
function advisedReleases(advisories: unknown): Set<string> {
  const standing = list(advisories).filter(isObject).filter((a) => a.withdrawn == null);
  return new Set(standing.flatMap((a) => list(a.releases).map((tag) => `${text(a.repo).toLowerCase()}@${text(tag)}`)));
}

/** The row's bot, or nothing for a row that is wrong or offers no release. */
function bot(row: unknown, advised: Set<string>): Bot[] {
  if (!isObject(row)) return [];
  const repo = text(row.repo);
  const rankLabel = RANK_LABELS.get(text(row.rank));
  if (!REPO.test(repo) || !rankLabel) return [];
  const names = [repo, ...list(row.formerly).map(text)].map((name) => name.toLowerCase());
  // Newest first, as the catalog lists them.
  const releases = list(row.releases).filter(isObject).filter((r) => text(r.tag) && text(r.commit) && r.yanked == null
    && !names.some((name) => advised.has(`${name}@${text(r.tag)}`)));
  if (releases.length === 0) return [];
  const [owner, name] = repo.split("/");
  const commit = text(releases[0].commit);
  return [{
    repo, name, owner, rankLabel,
    description: text(row.description),
    tag: text(releases[0].tag),
    ...(typeof row.downloads === "number" && row.downloads >= 0 ? { downloads: row.downloads } : {}),
    ...(COMMIT.test(commit) ? { icon: `https://raw.githubusercontent.com/${repo}/${commit}/icon.png` } : {}),
    sendable: releases.some((r) => SHA256.test(text(r.bmkSha256))),
  }];
}

/** The bots of a parsed catalog.json, the most downloaded first; throws when it is not a catalog this app reads. */
export function readBots(json: unknown): Bot[] {
  if (!isObject(json) || !SCHEMAS.includes(json.schemaVersion) || !Array.isArray(json.bots)) {
    throw new Error("not a catalog this app reads");
  }
  const advised = advisedReleases(json.advisories);
  return json.bots.flatMap((row) => bot(row, advised)).sort((a, b) => (b.downloads ?? 0) - (a.downloads ?? 0));
}

export async function loadBots(): Promise<Bot[]> {
  const response = await fetch(CATALOG_URL, { cache: "no-store" });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return readBots(await response.json());
}

/** The bots whose repository or description holds the query, in any case. */
export function searchBots(bots: Bot[], query: string): Bot[] {
  const wanted = query.trim().toLowerCase();
  return bots.filter((b) => [b.repo, b.description].some((said) => said.toLowerCase().includes(wanted)));
}
