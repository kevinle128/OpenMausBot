import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readHostPassword, writeHostPassword } from "./secrets.ts";

let dir: string;
let path: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "omb-paseo-secrets-")); path = join(dir, "secrets.json"); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("host password store", () => {
  it("treats a missing file as empty", () => {
    expect(readHostPassword(path, "h1", "a:1")).toBeUndefined();
    writeHostPassword(path, "h1", "a:1", "pw");
    expect(readHostPassword(path, "h1", "a:1")).toBe("pw");
  });

  it.each(["{not json", "[]", "null", '"text"'])("throws on %s and leaves the file as it was", content => {
    writeFileSync(path, content);
    expect(() => readHostPassword(path, "h1", "a:1")).toThrow();
    expect(() => writeHostPassword(path, "h1", "a:1", "pw")).toThrow();
    expect(() => writeHostPassword(path, "h1", "a:1", "")).toThrow();
    expect(readFileSync(path, "utf8")).toBe(content);
  });

  it("throws on a read error that is not a missing file", () => {
    writeFileSync(join(dir, "file"), "x");
    expect(() => readHostPassword(join(dir, "file", "secrets.json"), "h1", "a:1")).toThrow();
  });

  it("does not echo the file content in the error", () => {
    writeFileSync(path, '{"h1": "s3cret", ');
    let message = "";
    try { readHostPassword(path, "h1", "a:1"); } catch (error) { message = (error as Error).message; }
    expect(message).not.toBe("");
    expect(message).not.toContain("s3cret");
  });

  it("gives a password only to the connection it was saved for", () => {
    writeHostPassword(path, "h1", "a:1", "pw");
    expect(readHostPassword(path, "h1", "a:1")).toBe("pw");
    expect(readHostPassword(path, "h1", "b:1")).toBeUndefined();
  });

  it("takes a plain string from an earlier version as saved for the current connection, and keeps it when another host is written", () => {
    writeFileSync(path, JSON.stringify({ old: "legacy" }));
    expect(readHostPassword(path, "old", "any:1")).toBe("legacy");
    writeHostPassword(path, "h1", "a:1", "pw");
    expect(readHostPassword(path, "old", "any:1")).toBe("legacy");
  });

  it.each(["__proto__", "constructor", "toString"])("keeps the password of the host id %s across a write and a reload", id => {
    writeHostPassword(path, id, "a:1", "pw");
    writeHostPassword(path, "h2", "b:1", "other");
    expect(readHostPassword(path, id, "a:1")).toBe("pw");
    expect(readHostPassword(path, "h2", "b:1")).toBe("other");
    writeHostPassword(path, "h2", "b:1", "");
    expect(readHostPassword(path, id, "a:1")).toBe("pw");
    expect(readHostPassword(path, "nope", "a:1")).toBeUndefined();
  });
});
