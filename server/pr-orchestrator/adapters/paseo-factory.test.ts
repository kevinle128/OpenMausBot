import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { PaseoHosts } from "../../paseo/hosts/service.ts";
import { FakeDaemons, type FakeDaemon, type FakeDaemonClient } from "../../paseo/testing/fake-daemons.ts";
import { agentSnapshot } from "../../paseo/testing/fake-paseo-client.ts";
import { PortUnavailableError, SpawnSkippedError, type AgentRuntimePort, type OwnerResolver } from "../ports.ts";
import type { Owner, PrRef } from "../types.ts";
import type { AdapterContext } from "./build.ts";
import { paseoRuntime } from "./paseo-factory.ts";

const settle = (ms = 40) => new Promise(resolve => setTimeout(resolve, ms));
const PR_URL = "https://github.com/acme/widgets/pull/42";
const PR: PrRef = { key: "github:acme/widgets#42" as never, provider: "github", repo: "acme/widgets", number: 42, url: PR_URL, headSha: null, branch: null, baseRef: null };
const CREATED = [{ type: "tool_call", name: "Bash", detail: { type: "shell", command: "gh pr create --fill", output: `${PR_URL}\n`, exitCode: 0 } }] as never;
const ownerOn = (hostId: string, agentId = "x"): Owner => ({ runtime: "paseo", hostId, agentId, workspaceId: null, projectId: null, harness: "claude", model: null, boundBy: "claim", boundAt: 0 });

let dir: string;
let daemons: FakeDaemons;
let hosts: PaseoHosts;
let a: FakeDaemon;
let b: FakeDaemon;
let logs: string[];
let built: { runtime: AgentRuntimePort; resolvers: OwnerResolver[]; stop(): void } | null;

const ctx = (): AdapterContext => ({
  log: line => logs.push(line), now: Date.now, secret: () => null, answer: () => {},
  config: () => ({ adapters: { runtime: { enabled: true, bindOwners: true }, forge: { gitlab: { baseUrl: "https://git.oceanlabs.dev" } } } }) as never,
});
const build = () => { built = paseoRuntime(hosts, ctx()); return built!; };
const clientOf = (daemon: FakeDaemon): FakeDaemonClient => daemon.open[0]!;
const addHost = async (connection: string) => { await hosts.add({ label: connection, connection }); await settle(); };

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "omb-pr-hosts-"));
  daemons = new FakeDaemons();
  a = daemons.add("a:6767", "srv-a");
  b = daemons.add("b:6767", "srv-b");
  logs = [];
  built = null;
  hosts = new PaseoHosts({ dataDir: dir, createClient: daemons.createClient, restartBackoffMs: { base: 1, max: 2 } });
  hosts.start();
});
afterEach(async () => {
  built?.stop();
  await hosts.stop();
  rmSync(dir, { recursive: true, force: true });
});

describe("Paseo runtime on every host", () => {
  it("sends to an owner on host B through B's daemon only", async () => {
    await addHost("a:6767"); await addHost("b:6767");
    const { runtime } = build();
    clientOf(a).snapshot([agentSnapshot("x")]);
    clientOf(b).snapshot([agentSnapshot("x2")]);
    await settle();
    await expect(runtime.send(ownerOn("srv-b", "x2"), "merged", { messageId: "m1" })).resolves.toBe("delivered");
    expect(b.sent.map(({ agentId, text }) => ({ agentId, text }))).toEqual([{ agentId: "x2", text: "merged" }]);
    expect(a.sent).toEqual([]);
  });

  it("waits while host B is offline and sends nothing to host A", async () => {
    await addHost("a:6767"); await addHost("b:6767");
    const { runtime } = build();
    clientOf(a).snapshot([agentSnapshot("x"), agentSnapshot("x2")]);
    clientOf(b).snapshot([agentSnapshot("x2")]);
    await settle();
    clientOf(b).lose();
    await expect(runtime.send(ownerOn("srv-b", "x2"), "merged", { messageId: "m1" })).rejects.toBeInstanceOf(PortUnavailableError);
    await expect(runtime.isAlive(ownerOn("srv-b", "x2"))).rejects.toBeInstanceOf(PortUnavailableError);
    expect(a.sent).toEqual([]);
    expect(b.sent).toEqual([]);
  });

  it("waits for a host that was removed and never falls back to another host", async () => {
    await addHost("a:6767"); await addHost("b:6767");
    const { runtime } = build();
    clientOf(a).snapshot([agentSnapshot("x2")]);
    await settle();
    const gone = hosts.list().find(host => host.serverId === "srv-b")!;
    await hosts.remove(gone.id);
    await expect(runtime.send(ownerOn("srv-b", "x2"), "merged", { messageId: "m1" })).rejects.toBeInstanceOf(PortUnavailableError);
    expect(a.sent).toEqual([]);
  });

  it("binds the root agent found on host B to B's daemon id", async () => {
    await addHost("a:6767"); await addHost("b:6767");
    const { resolvers } = build();
    clientOf(a).snapshot([agentSnapshot("other")]);
    clientOf(b).snapshot([agentSnapshot("parent"), agentSnapshot("child", { labels: { "paseo.parent-agent-id": "parent" } })]);
    clientOf(b).timelines.child = CREATED;
    await settle();
    await expect(resolvers[0]!.resolve(PR)).resolves.toMatchObject({ runtime: "paseo", hostId: "srv-b", agentId: "parent", boundBy: "backfill" });
  });

  it("leaves a binding with the old local host id alone: nothing is sent, and it is logged once", async () => {
    await addHost("a:6767"); await addHost("b:6767");
    const { runtime } = build();
    clientOf(a).snapshot([agentSnapshot("x")]);
    clientOf(b).snapshot([agentSnapshot("x")]);
    await settle();
    expect(await runtime.send(ownerOn("local", "x"), "merged", { messageId: "m1" })).toBe("gone");
    expect(await runtime.send(ownerOn("local", "x"), "merged", { messageId: "m2" })).toBe("gone");
    expect(await runtime.isAlive(ownerOn("local", "x"))).toBe(false);
    expect(a.sent).toEqual([]);
    expect(b.sent).toEqual([]);
    expect(logs.filter(line => line.includes("local"))).toHaveLength(1);
  });

  it("resolves the agents of a host that is added after the start", async () => {
    await addHost("a:6767");
    const { runtime, resolvers } = build();
    await expect(runtime.send(ownerOn("srv-b", "late"), "x", { messageId: "m1" })).rejects.toBeInstanceOf(PortUnavailableError);
    await addHost("b:6767");
    clientOf(b).snapshot([agentSnapshot("late")]);
    clientOf(b).timelines.late = CREATED;
    await settle();
    await expect(resolvers[0]!.resolve(PR)).resolves.toMatchObject({ hostId: "srv-b", agentId: "late" });
    await expect(runtime.send(ownerOn("srv-b", "late"), "x", { messageId: "m2" })).resolves.toBe("delivered");
    expect(a.sent).toEqual([]);
  });

  it("holds the resolution while one host is offline and the PR is not found on the others", async () => {
    await addHost("a:6767"); await addHost("b:6767");
    const { resolvers } = build();
    clientOf(a).snapshot([agentSnapshot("other")]);
    clientOf(b).snapshot([agentSnapshot("x")]);
    await settle();
    clientOf(b).lose();
    await expect(resolvers[0]!.resolve(PR)).rejects.toBeInstanceOf(PortUnavailableError);
  });

  it("starts a new agent on the first connected host and binds it to that daemon's id", async () => {
    await addHost("a:6767"); await addHost("b:6767");
    const { runtime } = build();
    clientOf(a).snapshot([]); clientOf(b).snapshot([]);
    await settle();
    const owner = await runtime.spawn({ requestId: "r1", cwd: "/work", workspaceId: null, harness: "claude", model: null, brief: "go", labels: {} });
    expect(owner.hostId).toBe("srv-a");
    expect(clientOf(a).created).toHaveLength(1);
    expect(clientOf(b).created).toEqual([]);
  });

  it("starts the replacement of an owner on B on B and binds it to B's daemon id", async () => {
    await addHost("a:6767"); await addHost("b:6767");
    const { runtime } = build();
    clientOf(a).snapshot([]); clientOf(b).snapshot([]);
    await settle();
    const owner = await runtime.spawn({ requestId: "r1", hostId: "srv-b", cwd: "/work", workspaceId: null, harness: "claude", model: null, brief: "go", labels: {} });
    expect(owner.hostId).toBe("srv-b");
    expect(clientOf(b).created).toHaveLength(1);
    expect(clientOf(a).created).toEqual([]);
  });

  it("waits while the host of the replaced owner is offline or removed and starts nothing on another host", async () => {
    await addHost("a:6767"); await addHost("b:6767");
    const { runtime } = build();
    clientOf(a).snapshot([]); clientOf(b).snapshot([]);
    await settle();
    const req = { requestId: "r1", hostId: "srv-b", cwd: "/work", workspaceId: null, harness: "claude", model: null, brief: "go", labels: {} };
    clientOf(b).lose();
    await expect(runtime.spawn(req)).rejects.toBeInstanceOf(PortUnavailableError);
    await hosts.remove(hosts.list().find(host => host.serverId === "srv-b")!.id);
    await expect(runtime.spawn(req)).rejects.toBeInstanceOf(PortUnavailableError);
    expect(clientOf(a).created).toEqual([]);
  });

  it("picks up a host that was in error at registration once it connects", async () => {
    a.requiredPassword = "pw";
    await hosts.add({ label: "A", connection: "a:6767", password: "pw" });
    await settle();
    await hosts.stop();
    a.requiredPassword = "changed";
    hosts = new PaseoHosts({ dataDir: dir, createClient: daemons.createClient, restartBackoffMs: { base: 1, max: 2 } });
    hosts.start();
    await settle();
    expect(hosts.list()[0]!.status).toBe("error");
    const { runtime } = build();
    await expect(runtime.send(ownerOn("srv-a", "x"), "merged", { messageId: "m0" })).rejects.toBeInstanceOf(PortUnavailableError);
    a.requiredPassword = "pw";
    await settle(100);
    expect(hosts.list()[0]!.status).toBe("connected");
    clientOf(a).snapshot([agentSnapshot("x")]);
    await settle();
    await expect(runtime.send(ownerOn("srv-a", "x"), "merged", { messageId: "m1" })).resolves.toBe("delivered");
    expect(a.sent.map(({ agentId }) => agentId)).toEqual(["x"]);
  });

  it("starts nothing for a replacement of a local owner and logs it once", async () => {
    await addHost("a:6767"); await addHost("b:6767");
    const { runtime } = build();
    clientOf(a).snapshot([]); clientOf(b).snapshot([]);
    await settle();
    await expect(runtime.spawn({ requestId: "r1", hostId: "local", cwd: "/work", workspaceId: null, harness: "claude", model: null, brief: "go", labels: {} })).rejects.toBeInstanceOf(SpawnSkippedError);
    expect(clientOf(a).created).toEqual([]);
    expect(clientOf(b).created).toEqual([]);
    expect(logs.filter(line => line.includes("local"))).toHaveLength(1);
  });

  it("waits in resolver when no host is enabled or an enabled host is in error state", async () => {
    const { resolvers } = build();
    await expect(resolvers[0]!.resolve(PR)).rejects.toBeInstanceOf(PortUnavailableError);
    a.requiredPassword = "pw";
    await hosts.add({ label: "A", connection: "a:6767", password: "pw" });
    await settle();
    await hosts.stop();
    a.requiredPassword = "changed";
    hosts = new PaseoHosts({ dataDir: dir, createClient: daemons.createClient, restartBackoffMs: { base: 1, max: 2 } });
    hosts.start();
    await settle();
    const { resolvers: erroredResolvers } = build();
    await expect(erroredResolvers[0]!.resolve(PR)).rejects.toBeInstanceOf(PortUnavailableError);
  });

  it("attaches saved hosts when hosts.start() runs after paseoRuntime() and across hosts.stop() -> hosts.start()", async () => {
    await addHost("a:6767");
    await hosts.stop();
    hosts = new PaseoHosts({ dataDir: dir, createClient: daemons.createClient, restartBackoffMs: { base: 1, max: 2 } });
    // Attached before hosts.start() runs, as server/index.ts does at boot.
    const { runtime, resolvers } = build();
    await expect(resolvers[0]!.resolve(PR)).rejects.toBeInstanceOf(PortUnavailableError);
    hosts.start();
    await settle();
    clientOf(a).snapshot([agentSnapshot("boot-agent")]);
    clientOf(a).timelines["boot-agent"] = CREATED;
    await settle();
    await expect(resolvers[0]!.resolve(PR)).resolves.toMatchObject({ hostId: "srv-a", agentId: "boot-agent" });
    await expect(runtime.send(ownerOn("srv-a", "boot-agent"), "hello", { messageId: "m1" })).resolves.toBe("delivered");

    // Across a stop() -> start() cycle (workspace backup or moveFreeze), stale connections are torn down and new ones attached.
    await hosts.stop();
    await expect(resolvers[0]!.resolve(PR)).rejects.toBeInstanceOf(PortUnavailableError);
    hosts.start();
    await settle();
    clientOf(a).snapshot([agentSnapshot("boot-agent")]);
    await settle();
    await expect(runtime.send(ownerOn("srv-a", "boot-agent"), "again", { messageId: "m2" })).resolves.toBe("delivered");
  });
});
