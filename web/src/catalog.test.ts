import { describe, expect, test } from "vitest";
import { readBots, searchBots } from "./catalog";

const COMMIT = "27314135fcd902a31be3975045beff31806e60db";
const SHA = "d".repeat(64);
const release = (tag: string, more = {}) => ({ tag, commit: COMMIT, bmkSha256: SHA, ...more });
const row = (repo: string, more = {}) => ({ repo, rank: "admin", releases: [release("v1.0.0")], ...more });
const catalog = (bots: unknown[], more = {}) => ({ schemaVersion: 6, plugins: [], bots, ...more });

describe("the catalog's bots", () => {
  test("a bot is read with its newest release, the most downloaded first", () => {
    const bots = readBots(catalog([
      row("Someone/Quiet"),
      row("Someone/Farm", { downloads: 54, description: "Farms ore.", releases: [release("v0.1.3"), release("v0.1.2")] }),
    ]));
    expect(bots.map((b) => b.name)).toEqual(["Farm", "Quiet"]);
    expect(bots[0]).toEqual({
      repo: "Someone/Farm", name: "Farm", owner: "Someone", description: "Farms ore.", rankLabel: "Official",
      tag: "v0.1.3", downloads: 54, icon: `https://raw.githubusercontent.com/Someone/Farm/${COMMIT}/icon.png`,
      sendable: true,
    });
    expect(bots[1]).not.toHaveProperty("downloads");
  });

  test("a wrong row is left out and the others still show", () => {
    const bots = readBots(catalog([
      null, row("no-owner"), row("Someone/.."), row("Someone/Farm", { rank: "toString" }),
      row("Someone/Empty", { releases: [] }), row("Someone/Good"),
    ]));
    expect(bots.map((b) => b.name)).toEqual(["Good"]);
  });

  test("a yanked release and one an advisory names are not offered, under a former name too", () => {
    const bots = readBots(catalog([
      row("Someone/Farm", {
        formerly: ["Old/Farm"], releases: [release("v3", { yanked: "broken" }), release("v2"), release("v1")],
      }),
      row("Someone/Gone"),
    ], {
      advisories: [
        { repo: "old/farm", releases: ["v2"] },
        { repo: "Someone/Farm", releases: ["v1"], withdrawn: "2026-12-01T00:00:00Z" },
        { repo: "Someone/Gone", releases: ["v1.0.0"] },
      ],
    }));
    expect(bots.map((b) => [b.name, b.tag])).toEqual([["Farm", "v1"]]);
  });

  test("a bot whose releases carry no .bmk is shown and cannot be sent", () => {
    expect(readBots(catalog([row("Someone/Farm", { releases: [{ tag: "v1", commit: COMMIT }] })]))[0].sendable).toBe(false);
  });

  test("what is no catalog is an error, never an empty gallery", () => {
    for (const json of [null, [], {}, { schemaVersion: 7, bots: [] }, { schemaVersion: 6 }]) {
      expect(() => readBots(json)).toThrow();
    }
  });

  test("a search looks in the name, the owner and the description, in any case", () => {
    const bots = readBots(catalog([row("Someone/Farm", { description: "Digs ORE." }), row("Other/Login")]));
    expect(searchBots(bots, " ore ").map((b) => b.name)).toEqual(["Farm"]);
    expect(searchBots(bots, "OTHER").map((b) => b.name)).toEqual(["Login"]);
    expect(searchBots(bots, "")).toHaveLength(2);
  });
});
