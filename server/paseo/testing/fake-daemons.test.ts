import { describe, expect, it } from "vitest";
import { FakeDaemons } from "./fake-daemons.ts";

describe("FakeDaemons", () => {
  it("gives every daemon its own serverId", () => {
    const daemons = new FakeDaemons();
    expect(daemons.add("a:1", "srv-a").serverId).toBe("srv-a");
    expect(daemons.add("b:1", "srv-b").serverId).toBe("srv-b");
  });

  it("shows a request on one daemon only to that daemon", async () => {
    const daemons = new FakeDaemons();
    const a = daemons.add("a:1", "srv-a");
    const b = daemons.add("b:1", "srv-b");
    const seenA: unknown[] = [];
    const seenB: unknown[] = [];
    daemons.createClient("a:1").observeAgents().subscribe({ snapshot: () => {}, update: message => seenA.push(message) });
    daemons.createClient("b:1").observeAgents().subscribe({ snapshot: () => {}, update: message => seenB.push(message) });

    await daemons.createClient("b:1").sendAgentMessage("agent-1", "hello");
    b.update({ id: "agent-1" });

    expect(b.sent.map(message => message.text)).toEqual(["hello"]);
    expect(a.sent).toEqual([]);
    expect(seenB).toHaveLength(1);
    expect(seenA).toEqual([]);
  });

  it("returns a distinct client for every attempt and records which ones were closed", async () => {
    const daemons = new FakeDaemons();
    const a = daemons.add("a:1", "srv-a");
    const first = daemons.createClient("a:1", "pw");
    const second = daemons.createClient("a:1");
    expect(first).not.toBe(second);
    expect(first.password).toBe("pw");
    expect(second.password).toBeUndefined();
    await first.close();
    expect(a.open).toEqual([second]);
    expect(daemons.open).toEqual([second]);
  });

  it("refuses an unknown connection and a repeated one", () => {
    const daemons = new FakeDaemons();
    daemons.add("a:1", "srv-a");
    expect(() => daemons.createClient("c:1")).toThrow();
    expect(() => daemons.add("a:1", "srv-other")).toThrow();
  });
});
