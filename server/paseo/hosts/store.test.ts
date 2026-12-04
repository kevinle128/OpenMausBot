import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readHosts } from "./store.ts";

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "omb-paseo-store-")); });
afterEach(() => { rmSync(dir, { recursive: true, force: true }); });

describe("readHosts", () => {
  it("skips corrupt JSON, non-array payloads, invalid records and duplicate ids", () => {
    const file = join(dir, "paseo-hosts.json");
    const skipped: string[] = [];

    writeFileSync(file, "{not json");
    expect(readHosts(file, (reason) => skipped.push(reason))).toEqual([]);
    expect(skipped.at(-1)).toContain("not readable");

    writeFileSync(file, JSON.stringify({ not: "an array" }));
    expect(readHosts(file, (reason) => skipped.push(reason))).toEqual([]);
    expect(skipped.at(-1)).toContain("not a list");

    writeFileSync(file, JSON.stringify([
      { id: "h1", label: "First", connection: "127.0.0.1:6767", enabled: true, serverId: null },
      { id: "h1", label: "Duplicate", connection: "127.0.0.1:6768", enabled: true, serverId: null },
      { id: "", label: "Bad", connection: "bad" },
      { id: "h2", label: "Second", connection: "127.0.0.1:6769", enabled: false, serverId: "srv-2" },
    ]));
    const records = readHosts(file, (reason) => skipped.push(reason));
    expect(records.map((r) => ({ id: r.id, label: r.label }))).toEqual([
      { id: "h1", label: "First" },
      { id: "h2", label: "Second" },
    ]);
    expect(skipped.some((line) => line.includes("duplicate id"))).toBe(true);
    expect(skipped.some((line) => line.includes("invalid"))).toBe(true);
  });
});
