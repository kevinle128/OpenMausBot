import { describe, expect, it } from "vitest";
import { parsePaseoHostRecord } from "./record.ts";

const record = (over: Record<string, unknown> = {}) => ({ id: "h1", label: "Laptop", connection: "127.0.0.1:6767", enabled: true, serverId: null, ...over });

describe("parsePaseoHostRecord", () => {
  it("accepts an ssh connection with a daemon port", () => {
    expect(parsePaseoHostRecord(record({ connection: "ssh://dale@laptop?daemonPort=6767" })).connection).toBe("ssh://dale@laptop?daemonPort=6767");
  });

  it("refuses a password in an ssh URL", () => {
    expect(() => parsePaseoHostRecord(record({ connection: "ssh://dale:pw@laptop" }))).toThrow();
    expect(() => parsePaseoHostRecord(record({ connection: "ssh://dale@laptop?daemonPort=6767&password=pw" }))).toThrow();
  });

  it.each([
    "unix:///tmp/paseo.sock", "unix:/tmp/paseo.sock", "/tmp/paseo.sock", "relay://relay.example/abc", "paseo://relay.example/abc",
    "ws://laptop:6767/ws", "wss://laptop.example/ws", "ws://laptop:6767/ws?password=pw", "tcp://laptop:6767", "tcp://:pw@laptop:6767",
    "http://laptop:6767", "laptop:6767/path", "laptop:6767?x=1", "user@laptop:6767", " laptop:6767",
    "ssh://laptop?daemonPort=6767", "ssh://dale@laptop", "ssh://dale@laptop?daemonPort=0", "ssh://dale@laptop?daemonPort=70000",
    "ssh://dale@laptop?daemonPort=6767&extra=1", "ssh://dale@laptop?daemonPort=6767&daemonPort=1", "ssh://dale@laptop/path?daemonPort=6767",
    "ssh://dale@laptop?daemonPort=6767#frag", "ssh://dale@laptop:99999?daemonPort=6767",
  ])("refuses the connection %j", connection => {
    expect(() => parsePaseoHostRecord(record({ connection }))).toThrow();
  });

  it("refuses a password field on the record", () => {
    expect(() => parsePaseoHostRecord(record({ password: "pw" }))).toThrow();
  });

  it.each(["laptop:6767", "[::1]:6767", "10.0.0.5:6767", "laptop.example:65535", "ssh://dale@laptop:2222?daemonPort=6767"])("accepts %s", connection => {
    expect(parsePaseoHostRecord(record({ connection })).connection).toBe(connection);
  });

  it.each(["laptop:99999", "laptop:0", "laptop", "", "ssh://"])("refuses %j", connection => {
    expect(() => parsePaseoHostRecord(record({ connection }))).toThrow();
  });

  it("refuses an empty label or a label longer than 256", () => {
    expect(() => parsePaseoHostRecord(record({ label: "" }))).toThrow();
    expect(() => parsePaseoHostRecord(record({ label: "x".repeat(257) }))).toThrow();
    expect(parsePaseoHostRecord(record({ label: "x".repeat(256) })).label).toHaveLength(256);
  });

  it("refuses an empty id", () => {
    expect(() => parsePaseoHostRecord(record({ id: "" }))).toThrow();
  });

  it("keeps a learned serverId", () => {
    expect(parsePaseoHostRecord(record({ serverId: "srv-1" })).serverId).toBe("srv-1");
  });
});
