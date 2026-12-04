import { EventEmitter } from "node:events";
import { beforeEach, describe, expect, it, vi } from "vitest";

const calls: string[] = [];

vi.mock("./gatekeeper.ts", () => ({
  startPaseoGatekeeper: (deps: { host: { id: string } }) => {
    calls.push(`gatekeeper start ${deps.host.id}`);
    return (closeCardsAs?: string) => calls.push(`gatekeeper stop ${deps.host.id}${closeCardsAs ? ` (${closeCardsAs})` : ""}`);
  },
}));
vi.mock("./dispatcher-wake.ts", () => ({
  startDispatcherWake: () => {
    calls.push("wake start");
    return () => calls.push("wake stop");
  },
}));
const { startPaseoBridge } = await import("./bridge.ts");

const wiring = { store: {}, approvals: {}, decider: {}, notify: () => {}, screenLocked: async () => false, dispatcher: { store: {}, wake: () => {} } } as never;

/** The hosts service as the bridge sees it: a list, one connection each, and the add and remove events. */
function fakeHosts(initial: Array<{ id: string; enabled: boolean; status?: string }>) {
  const events = new EventEmitter();
  const records = [...initial];
  const connections = new Map(initial.map((host) => [host.id, new EventEmitter()]));
  return {
    list: () => records.map((host) => ({ ...host, label: `Host ${host.id}` })) as never,
    connection: (id: string) => (connections.get(id) as never) ?? null,
    on: events.on.bind(events) as never,
    off: events.off.bind(events) as never,
    /** The service tells listeners a host stopped without changing its record, as it does for a duplicate daemon. */
    emitRemoved: (id: string) => events.emit("hostRemoved", id),
    setStatus(id: string, status: string) {
      records.find((host) => host.id === id)!.status = status;
    },
    add(host: { id: string; enabled: boolean; status?: string }) {
      records.push(host);
      connections.set(host.id, new EventEmitter());
      events.emit("hostAdded", host.id);
    },
    remove(id: string) {
      records.splice(records.findIndex((host) => host.id === id), 1);
      events.emit("hostRemoved", id);
    },
    disable(id: string) {
      records.find((host) => host.id === id)!.enabled = false;
      events.emit("hostRemoved", id);
    },
    listeners: () => events.listenerCount("hostAdded") + events.listenerCount("hostRemoved"),
  };
}

describe("startPaseoBridge", () => {
  beforeEach(() => {
    calls.length = 0;
  });

  it("starts no gatekeeper without an enabled host but still starts the Dispatcher wake, which follows a host added later", async () => {
    const bridge = startPaseoBridge(fakeHosts([{ id: "h1", enabled: false }]), wiring);
    expect(bridge.connection).toBeNull();
    expect(calls).toEqual(["wake start"]);
    await bridge.stop();
    expect(calls).toEqual(["wake start", "wake stop"]);
  });

  it("starts one gatekeeper for each enabled host and one Dispatcher wake for all of them, and stops every listener only once", async () => {
    const hosts = fakeHosts([{ id: "h1", enabled: true }, { id: "h2", enabled: false }, { id: "h3", enabled: true }]);
    const bridge = startPaseoBridge(hosts, wiring);
    expect(bridge.connection).toBe(hosts.connection("h1"));
    expect(calls).toEqual(["gatekeeper start h1", "gatekeeper start h3", "wake start"]);
    calls.length = 0;
    await bridge.stop();
    expect(calls).toEqual(["wake stop", "gatekeeper stop h1", "gatekeeper stop h3"]);
    expect(hosts.listeners()).toBe(0);
    calls.length = 0;
    await bridge.stop();
    expect(calls).toEqual([]);
  });

  it("starts a gatekeeper for a host added later, and closes the cards of a host that is removed or disabled", async () => {
    const hosts = fakeHosts([{ id: "h1", enabled: true }]);
    const bridge = startPaseoBridge(hosts, wiring);
    calls.length = 0;
    hosts.add({ id: "h2", enabled: true });
    hosts.add({ id: "h3", enabled: true });
    expect(calls).toEqual(["gatekeeper start h2", "gatekeeper start h3"]);
    calls.length = 0;
    hosts.remove("h2");
    hosts.disable("h3");
    expect(calls).toEqual(["gatekeeper stop h2 (host removed)", "gatekeeper stop h3 (host removed)"]);
    await bridge.stop();
    expect(calls).toContain("gatekeeper stop h1");
  });

  it("attaches a host that was in error at start once its connection connects, and lets go of it on remove and stop", async () => {
    const hosts = fakeHosts([{ id: "h1", enabled: true, status: "error" }, { id: "h2", enabled: true, status: "error" }]);
    const first = hosts.connection("h1") as unknown as EventEmitter;
    const second = hosts.connection("h2") as unknown as EventEmitter;
    const baseline = [first.listenerCount("connected"), second.listenerCount("connected")];
    const bridge = startPaseoBridge(hosts, wiring);
    expect(calls).toEqual(["wake start"]);
    expect(first.listenerCount("connected")).toBe(baseline[0]! + 1);
    hosts.setStatus("h1", "connected");
    first.emit("connected");
    expect(calls).toEqual(["wake start", "gatekeeper start h1"]);
    hosts.remove("h2");
    expect(second.listenerCount("connected")).toBe(baseline[1]);
    await bridge.stop();
    expect(first.listenerCount("connected")).toBe(baseline[0]);
  });

  it("does not attach or listen again when the host is removed while its connected callback is still pending", async () => {
    const hosts = fakeHosts([{ id: "h1", enabled: true, status: "error" }]);
    const connection = hosts.connection("h1") as unknown as EventEmitter;
    const baseline = connection.listenerCount("connected");
    // Registered first, as the hosts service's own listener is: it ends the host before the bridge's callback runs.
    connection.on("connected", () => hosts.emitRemoved("h1"));
    const bridge = startPaseoBridge(hosts, wiring);
    expect(connection.listenerCount("connected")).toBe(baseline + 2);
    connection.emit("connected");
    expect(calls).toEqual(["wake start"]);
    expect(connection.listenerCount("connected")).toBe(baseline + 1);
    await bridge.stop();
  });

  it("starts only the gatekeepers when no Dispatcher wiring is given", async () => {
    const bridge = startPaseoBridge(fakeHosts([{ id: "h1", enabled: true }]), { ...(wiring as object), dispatcher: undefined } as never);
    expect(calls).toEqual(["gatekeeper start h1"]);
    await bridge.stop();
  });

  it("returns null from secrets.attach when two hosts list the same agent id", async () => {
    const hosts = fakeHosts([{ id: "h1", enabled: true }, { id: "h2", enabled: true }]);
    let find!: (agentId: string) => unknown;
    const bridge = startPaseoBridge(hosts, {
      ...(wiring as object),
      dispatcher: undefined,
      secrets: { attach: (hooks: { find: (agentId: string) => unknown }) => { find = hooks.find; return () => {}; } },
    } as never);
    (hosts.connection("h1") as unknown as EventEmitter).emit("agentUpdate", { id: "dup-agent", title: "A", cwd: "/a", status: "running", provider: "codex", model: null, pendingPermissions: [] });
    expect(find("dup-agent")).toMatchObject({ hostId: "h1", hostLabel: "Host h1" });
    (hosts.connection("h2") as unknown as EventEmitter).emit("agentUpdate", { id: "dup-agent", title: "B", cwd: "/b", status: "running", provider: "codex", model: null, pendingPermissions: [] });
    expect(find("dup-agent")).toBeNull();
    await bridge.stop();
  });
});
