import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { FakeDaemons } from "../testing/fake-daemons.ts";
import { DuplicateDaemonError, HostRefusedError, HostsStoppingError, PaseoHosts } from "./service.ts";

const settle = (ms = 30) => new Promise(resolve => setTimeout(resolve, ms));

let dir: string;
let daemons: FakeDaemons;
const open: PaseoHosts[] = [];

function hosts(over: { testTimeoutMs?: number } = {}) {
  const service = new PaseoHosts({ dataDir: dir, createClient: daemons.createClient, restartBackoffMs: { base: 1, max: 2 }, ...over });
  open.push(service);
  return service;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "omb-paseo-hosts-"));
  daemons = new FakeDaemons();
});
afterEach(async () => {
  await Promise.all(open.splice(0).map(service => service.stop()));
  chmodSync(dir, 0o700);
  rmSync(dir, { recursive: true, force: true });
});

describe("PaseoHosts", () => {
  it("adds a host after a test connect, learns its serverId and shows no password", async () => {
    daemons.add("laptop:6767", "srv-laptop").requiredPassword = "s3cret";
    const service = hosts();
    service.start();
    const view = await service.add({ label: "Laptop", connection: "laptop:6767", password: "s3cret" });
    expect(view).toMatchObject({ label: "Laptop", connection: "laptop:6767", enabled: true, serverId: "srv-laptop", passwordSaved: true });
    await settle();
    expect(service.list()[0]!.status).toBe("connected");
    expect(JSON.stringify(service.list())).not.toContain("s3cret");
  });

  it("refuses a host whose daemon refuses the password, and saves nothing", async () => {
    daemons.add("laptop:6767", "srv-laptop").requiredPassword = "s3cret";
    const service = hosts();
    service.start();
    const error = await service.add({ label: "Laptop", connection: "laptop:6767", password: "wrong" }).catch(e => e);
    expect(error).toBeInstanceOf(HostRefusedError);
    expect(error.message).toContain("incorrect_password");
    expect(error.message).not.toContain("wrong");
    expect(service.list()).toEqual([]);
    expect(() => readFileSync(join(dir, "paseo-hosts.json"))).toThrow();
    expect(() => readFileSync(join(dir, "paseo-host-secrets.json"))).toThrow();
  });

  it("never writes a password to the log", async () => {
    daemons.add("laptop:6767", "srv-laptop").requiredPassword = "s3cret";
    const lines: string[] = [];
    const service = new PaseoHosts({ dataDir: dir, createClient: daemons.createClient, restartBackoffMs: { base: 1, max: 2 }, log: line => lines.push(line) });
    open.push(service);
    service.start();
    await service.add({ label: "Laptop", connection: "laptop:6767", password: "s3cret" });
    await service.add({ label: "Other", connection: "laptop:6767", password: "wrong" }).catch(() => {});
    await settle();
    expect(lines.join("\n")).not.toContain("s3cret");
    expect(lines.join("\n")).not.toContain("wrong");
  });

  it("gives up on a test connect after the timeout", async () => {
    daemons.add("slow:6767", "srv-slow").hangConnect = true;
    const service = hosts({ testTimeoutMs: 20 });
    service.start();
    await expect(service.add({ label: "Slow", connection: "slow:6767" })).rejects.toBeInstanceOf(HostRefusedError);
    expect(service.list()).toEqual([]);
  });

  it("keeps the password on disk with mode 0600 and keeps it when an update sends an empty one", async () => {
    const daemon = daemons.add("laptop:6767", "srv-laptop");
    daemon.requiredPassword = "s3cret";
    const service = hosts();
    service.start();
    const { id } = await service.add({ label: "Laptop", connection: "laptop:6767", password: "s3cret" });
    expect(statSync(join(dir, "paseo-host-secrets.json")).mode & 0o777).toBe(0o600);
    const view = await service.update(id, { label: "Laptop 2", password: "" });
    expect(view).toMatchObject({ label: "Laptop 2", passwordSaved: true });
    expect(JSON.parse(readFileSync(join(dir, "paseo-host-secrets.json"), "utf8"))).toEqual({ [id]: { connection: "laptop:6767", password: "s3cret" } });
    daemon.requiredPassword = "replaced";
    chmodSync(join(dir, "paseo-host-secrets.json"), 0o644);
    await service.update(id, { password: "replaced" });
    expect(statSync(join(dir, "paseo-host-secrets.json")).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(join(dir, "paseo-host-secrets.json"), "utf8"))).toEqual({ [id]: { connection: "laptop:6767", password: "replaced" } });
  });

  it("reconnects every saved host after a restart with no input, and keeps the learned serverId", async () => {
    daemons.add("laptop:6767", "srv-laptop");
    daemons.add("mini:6767", "srv-mini").requiredPassword = "pw";
    const first = hosts();
    first.start();
    await first.add({ label: "Laptop", connection: "laptop:6767" });
    await first.add({ label: "Mini", connection: "mini:6767", password: "pw" });
    await first.stop();

    const second = hosts();
    second.start();
    await settle();
    expect(second.list().map(host => [host.label, host.status, host.serverId])).toEqual([["Laptop", "connected", "srv-laptop"], ["Mini", "connected", "srv-mini"]]);
  });

  it("learns the serverId on the first connect when the test connect did not give one", async () => {
    writeFileSync(join(dir, "paseo-hosts.json"), JSON.stringify([{ id: "h1", label: "Laptop", connection: "laptop:6767", enabled: true, serverId: null }]));
    daemons.add("laptop:6767", "srv-laptop");
    const service = hosts();
    service.start();
    await settle();
    expect(service.list()[0]!.serverId).toBe("srv-laptop");
    expect(JSON.parse(readFileSync(join(dir, "paseo-hosts.json"), "utf8"))[0].serverId).toBe("srv-laptop");
  });

  it("closes the connection of a disabled host and leaves the others up", async () => {
    daemons.add("laptop:6767", "srv-laptop");
    daemons.add("mini:6767", "srv-mini");
    const service = hosts();
    service.start();
    const laptop = await service.add({ label: "Laptop", connection: "laptop:6767" });
    const mini = await service.add({ label: "Mini", connection: "mini:6767" });
    await settle();
    await service.update(laptop.id, { enabled: false });
    expect(service.connection(laptop.id)!.connected).toBe(false);
    expect(service.list().find(host => host.id === laptop.id)!.status).toBe("disabled");
    expect(service.connection(mini.id)!.connected).toBe(true);
    await service.update(laptop.id, { enabled: true });
    await settle();
    expect(service.connection(laptop.id)!.connected).toBe(true);
  });

  it("removes a host with its connection and its password, and tells listeners", async () => {
    daemons.add("laptop:6767", "srv-laptop");
    const service = hosts();
    service.start();
    const events: string[] = [];
    service.on("hostAdded", id => events.push(`added ${id}`));
    service.on("hostRemoved", id => events.push(`removed ${id}`));
    const { id } = await service.add({ label: "Laptop", connection: "laptop:6767", password: "pw" });
    await service.remove(id);
    expect(service.list()).toEqual([]);
    expect(service.connection(id)).toBeNull();
    expect(events).toEqual([`added ${id}`, `removed ${id}`]);
    expect(JSON.parse(readFileSync(join(dir, "paseo-host-secrets.json"), "utf8"))).toEqual({});
  });

  it("tells listeners when a host is disabled and enabled, and does not announce a disabled host that changes address", async () => {
    daemons.add("laptop:6767", "srv-laptop");
    daemons.add("mini:6767", "srv-mini");
    const service = hosts();
    service.start();
    const { id } = await service.add({ label: "Laptop", connection: "laptop:6767" });
    const events: string[] = [];
    service.on("hostAdded", () => events.push("added"));
    service.on("hostRemoved", () => events.push("removed"));
    await service.update(id, { enabled: false });
    await service.update(id, { connection: "mini:6767" });
    await service.update(id, { enabled: true });
    expect(events).toEqual(["removed", "removed", "added"]);
  });

  it("refuses a second host whose daemon already belongs to a saved host, and saves nothing", async () => {
    const first = daemons.add("laptop:6767", "srv-laptop");
    first.requiredPassword = "s3cret";
    daemons.addAlias("laptop-vpn:6767", first);
    const service = hosts();
    service.start();
    await service.add({ label: "Laptop", connection: "laptop:6767", password: "s3cret" });
    const secrets = readFileSync(join(dir, "paseo-host-secrets.json"), "utf8");
    const error = await service.add({ label: "Laptop again", connection: "laptop-vpn:6767", password: "s3cret" }).catch(e => e);
    expect(error).toBeInstanceOf(DuplicateDaemonError);
    expect(service.list()).toHaveLength(1);
    expect(readFileSync(join(dir, "paseo-host-secrets.json"), "utf8")).toBe(secrets);
    expect(JSON.parse(readFileSync(join(dir, "paseo-hosts.json"), "utf8"))).toHaveLength(1);
  });

  it("refuses an edit that points a host at another saved host's daemon, and keeps the record and password", async () => {
    const laptop = daemons.add("laptop:6767", "srv-laptop");
    daemons.add("mini:6767", "srv-mini");
    daemons.addAlias("laptop-vpn:6767", laptop);
    const service = hosts();
    service.start();
    await service.add({ label: "Laptop", connection: "laptop:6767" });
    const mini = await service.add({ label: "Mini", connection: "mini:6767", password: "pw" });
    const before = JSON.stringify(service.list());
    const error = await service.update(mini.id, { connection: "laptop-vpn:6767" }).catch(e => e);
    expect(error).toBeInstanceOf(DuplicateDaemonError);
    expect(JSON.stringify(service.list())).toBe(before);
  });

  it("tests the connection before it saves an edit: a wrong password changes nothing and leaves the live client alone", async () => {
    const daemon = daemons.add("laptop:6767", "srv-laptop");
    daemon.requiredPassword = "s3cret";
    const service = hosts();
    service.start();
    const { id } = await service.add({ label: "Laptop", connection: "laptop:6767", password: "s3cret" });
    await settle();
    const live = service.connection(id)!;
    const liveClients = daemon.open.length;
    const secrets = readFileSync(join(dir, "paseo-host-secrets.json"), "utf8");
    const saved = readFileSync(join(dir, "paseo-hosts.json"), "utf8");
    const error = await service.update(id, { password: "wrong" }).catch(e => e);
    expect(error).toBeInstanceOf(HostRefusedError);
    expect(error.message).toContain("incorrect_password");
    expect(readFileSync(join(dir, "paseo-host-secrets.json"), "utf8")).toBe(secrets);
    expect(readFileSync(join(dir, "paseo-hosts.json"), "utf8")).toBe(saved);
    expect(service.connection(id)).toBe(live);
    expect(live.connected).toBe(true);
    expect(daemon.open).toHaveLength(liveClients);
    const unreachable = await service.update(id, { connection: "nowhere:6767" }).catch(e => e);
    expect(unreachable).toBeInstanceOf(HostRefusedError);
    expect(service.list()[0]).toMatchObject({ connection: "laptop:6767", status: "connected" });
  });

  it("replaces the live client after an edit whose test connection succeeds", async () => {
    const daemon = daemons.add("laptop:6767", "srv-laptop");
    daemon.requiredPassword = "new-pw";
    const service = hosts();
    service.start();
    const { id } = await service.add({ label: "Laptop", connection: "laptop:6767", password: "new-pw" });
    await settle();
    const live = service.connection(id)!;
    const view = await service.update(id, { password: "new-pw" });
    await settle();
    expect(view).toMatchObject({ passwordSaved: true, serverId: "srv-laptop" });
    expect(service.connection(id)).not.toBe(live);
    expect(service.connection(id)!.connected).toBe(true);
  });

  it("does not run a host whose live connection reports a daemon another enabled host already holds, and shows a fixed error", async () => {
    const one = daemons.add("one:6767", "srv-one");
    const two = daemons.add("two:6767", "srv-two");
    const service = hosts();
    service.start();
    const first = await service.add({ label: "One", connection: "one:6767" });
    const second = await service.add({ label: "Two", connection: "two:6767" });
    await settle();
    await service.update(second.id, { enabled: false });
    two.serverId = one.serverId;
    const events: string[] = [];
    service.on("hostRemoved", id => events.push(`removed ${id}`));
    await service.update(second.id, { enabled: true });
    await settle();
    expect(service.list().find(host => host.id === second.id)).toMatchObject({ status: "error", lastError: "duplicate_daemon" });
    expect(service.connection(second.id)!.connected).toBe(false);
    expect(events).toEqual([`removed ${second.id}`]);
    expect(service.list().find(host => host.id === first.id)).toMatchObject({ status: "connected" });
    await service.update(second.id, { enabled: false });
    expect(service.list().find(host => host.id === second.id)!.status).toBe("disabled");
  });

  it("keeps each host's saved serverId equal to the daemon it reached last, so a new host for that daemon is refused", async () => {
    const daemon = daemons.add("a:6767", "srv-x");
    daemons.addAlias("a-vpn:6767", daemon);
    const service = hosts();
    service.start();
    const { id } = await service.add({ label: "A", connection: "a:6767" });
    await settle();
    expect(service.list()[0]!.serverId).toBe("srv-x");
    const client = daemon.open[0]!;
    client.lose();
    daemon.serverId = "srv-y";
    client.regain();
    await settle();
    expect(service.list()[0]).toMatchObject({ id, serverId: "srv-y", status: "connected" });
    expect(JSON.parse(readFileSync(join(dir, "paseo-hosts.json"), "utf8"))[0].serverId).toBe("srv-y");
    const error = await service.add({ label: "B", connection: "a-vpn:6767" }).catch(e => e);
    expect(error).toBeInstanceOf(DuplicateDaemonError);
    expect(service.list()).toHaveLength(1);
  });

  it("puts a host in error when its connection reaches a daemon another enabled host already holds", async () => {
    const x = daemons.add("a:6767", "srv-x");
    daemons.add("b:6767", "srv-y");
    const service = hosts();
    service.start();
    const a = await service.add({ label: "A", connection: "a:6767" });
    const b = await service.add({ label: "B", connection: "b:6767" });
    await settle();
    const removed: string[] = [];
    service.on("hostRemoved", host => removed.push(host));
    const client = x.open[0]!;
    client.lose();
    x.serverId = "srv-y";
    client.regain();
    await settle();
    expect(service.list().find(host => host.id === a.id)).toMatchObject({ status: "error", lastError: "duplicate_daemon", serverId: "srv-y" });
    expect(service.list().find(host => host.id === b.id)).toMatchObject({ status: "connected", serverId: "srv-y" });
    expect(removed).toEqual([a.id]);
  });

  it("stops a connection that reached a held daemon even when saving its error state fails", async () => {
    const x = daemons.add("a:6767", "srv-x");
    daemons.add("b:6767", "srv-y");
    const lines: string[] = [];
    const service = new PaseoHosts({ dataDir: dir, createClient: daemons.createClient, restartBackoffMs: { base: 1, max: 2 }, log: line => lines.push(line) });
    open.push(service);
    service.start();
    const a = await service.add({ label: "A", connection: "a:6767" });
    await service.add({ label: "B", connection: "b:6767" });
    await settle();
    const removed: string[] = [];
    service.on("hostRemoved", host => removed.push(host));
    const client = x.open[0]!;
    client.lose();
    x.serverId = "srv-y";
    chmodSync(dir, 0o500);
    client.regain();
    await settle();
    chmodSync(dir, 0o700);
    expect(service.list().find(host => host.id === a.id)).toMatchObject({ status: "error", lastError: "duplicate_daemon" });
    expect(removed).toEqual([a.id]);
    expect(x.open).toHaveLength(0);
    expect(lines).toContain("paseo host A: could not save the daemon id");
  });

  it("refuses an unknown host", async () => {
    const service = hosts();
    service.start();
    await expect(service.update("nope", { label: "x" })).rejects.toThrow(/No such host/);
    await expect(service.remove("nope")).rejects.toThrow(/No such host/);
  });
});

describe("PaseoHosts lifecycle and secrets", () => {
  const secretsFile = () => join(dir, "paseo-host-secrets.json");
  const hostsFile = () => join(dir, "paseo-hosts.json");
  const readable = process.getuid?.() === 0 ? it.skip : it;

  it("clears the saved password when the connection changes without a new one, and the new daemon never gets it", async () => {
    daemons.add("laptop:6767", "srv-laptop").requiredPassword = "s3cret";
    const mini = daemons.add("mini:6767", "srv-mini");
    const service = hosts();
    service.start();
    const { id } = await service.add({ label: "Laptop", connection: "laptop:6767", password: "s3cret" });
    const view = await service.update(id, { connection: "mini:6767" });
    await settle();
    expect(view).toMatchObject({ connection: "mini:6767", passwordSaved: false, serverId: "srv-mini" });
    expect(JSON.parse(readFileSync(secretsFile(), "utf8"))).toEqual({});
    expect(mini.clients.length).toBeGreaterThan(0);
    expect(mini.clients.every(client => client.password === undefined)).toBe(true);
    expect(service.list()[0]).toMatchObject({ status: "connected", serverId: "srv-mini" });
  });

  it("uses the new password when the connection changes with one", async () => {
    daemons.add("laptop:6767", "srv-laptop").requiredPassword = "s3cret";
    const mini = daemons.add("mini:6767", "srv-mini");
    mini.requiredPassword = "other";
    const service = hosts();
    service.start();
    const { id } = await service.add({ label: "Laptop", connection: "laptop:6767", password: "s3cret" });
    await service.update(id, { connection: "mini:6767", password: "other" });
    await settle();
    expect(mini.clients.every(client => client.password === "other")).toBe(true);
    expect(JSON.parse(readFileSync(secretsFile(), "utf8"))).toEqual({ [id]: { connection: "mini:6767", password: "other" } });
    expect(service.list()[0]!.status).toBe("connected");
  });

  it("closes the client it replaces on an edit, and leaves it alone on a label change", async () => {
    const laptop = daemons.add("laptop:6767", "srv-laptop");
    const mini = daemons.add("mini:6767", "srv-mini");
    const service = hosts();
    service.start();
    const { id } = await service.add({ label: "Laptop", connection: "laptop:6767" });
    await settle();
    const before = laptop.open;
    expect(before).toHaveLength(1);
    await service.update(id, { label: "Renamed" });
    expect(laptop.open).toEqual(before);
    await service.update(id, { connection: "mini:6767" });
    await settle();
    expect(laptop.open).toEqual([]);
    expect(mini.open).toHaveLength(1);
    await service.update(id, { enabled: false });
    expect(mini.open).toEqual([]);
    await service.update(id, { enabled: true });
    await settle();
    expect(mini.open).toHaveLength(1);
    await service.remove(id);
    expect(daemons.open).toEqual([]);
  });

  it("leaves one open client with the last edit when edits race", async () => {
    const laptop = daemons.add("laptop:6767", "srv-laptop");
    const mini = daemons.add("mini:6767", "srv-mini");
    const third = daemons.add("third:6767", "srv-third");
    const service = hosts();
    service.start();
    const { id } = await service.add({ label: "Laptop", connection: "laptop:6767" });
    await Promise.all([service.update(id, { connection: "mini:6767" }), service.update(id, { connection: "third:6767" }), service.update(id, { label: "Last" })]);
    await settle();
    expect(laptop.open).toEqual([]);
    expect(mini.open).toEqual([]);
    expect(third.open).toHaveLength(1);
    expect(service.list()).toMatchObject([{ label: "Last", connection: "third:6767", serverId: "srv-third", status: "connected" }]);
    expect(JSON.parse(readFileSync(hostsFile(), "utf8"))).toMatchObject([{ connection: "third:6767", serverId: "srv-third" }]);
  });

  it("leaves no client open when edits race a delete", async () => {
    daemons.add("laptop:6767", "srv-laptop");
    daemons.add("mini:6767", "srv-mini");
    const service = hosts();
    service.start();
    const { id } = await service.add({ label: "Laptop", connection: "laptop:6767", password: "pw" });
    const results = await Promise.allSettled([service.update(id, { connection: "mini:6767" }), service.update(id, { enabled: false }), service.remove(id), service.update(id, { label: "late" })]);
    await settle();
    expect(results.map(result => result.status)).toEqual(["fulfilled", "fulfilled", "fulfilled", "rejected"]);
    expect(daemons.open).toEqual([]);
    expect(service.list()).toEqual([]);
    expect(service.connection(id)).toBeNull();
    expect(JSON.parse(readFileSync(hostsFile(), "utf8"))).toEqual([]);
    expect(JSON.parse(readFileSync(secretsFile(), "utf8"))).toEqual({});
  });

  it("starts closing every live client at once on stop, and aborts a test connection that never answers", async () => {
    const laptop = daemons.add("laptop:6767", "srv-laptop");
    const slow = daemons.add("slow:6767", "srv-slow");
    const service = hosts();
    service.start();
    await service.add({ label: "Laptop", connection: "laptop:6767" });
    await settle();
    expect(laptop.open).toHaveLength(1);
    slow.hangConnect = true;
    const adding = service.add({ label: "Slow", connection: "slow:6767" }).catch(error => error);
    await settle();
    expect(slow.open).toHaveLength(1);
    const stopped = await Promise.race([service.stop().then(() => "stopped"), new Promise(resolve => setTimeout(() => resolve("waited"), 500))]);
    expect(stopped).toBe("stopped");
    expect(laptop.open).toEqual([]);
    expect(slow.open).toEqual([]);
    expect(((await adding) as Error).message).toMatch(/stopping/);
    expect(service.list().map(host => host.label)).toEqual(["Laptop"]);
    await expect(service.add({ label: "Late", connection: "laptop:6767" })).rejects.toThrow(/stopping/);
  });

  it("resolves stop only after a live client's close has settled", async () => {
    const laptop = daemons.add("laptop:6767", "srv-laptop");
    const service = hosts();
    service.start();
    await service.add({ label: "Laptop", connection: "laptop:6767" });
    await settle();
    let release!: () => void;
    laptop.closeGate = new Promise<void>(resolve => { release = resolve; });
    let done = false;
    const stopping = service.stop().then(() => { done = true; });
    await settle(60);
    expect(laptop.clients.every(client => client.closed)).toBe(true);
    expect(done).toBe(false);
    release();
    await stopping;
    expect(done).toBe(true);
  });

  it("resolves stop only after the close an edit already started has settled", async () => {
    const laptop = daemons.add("laptop:6767", "srv-laptop");
    daemons.add("mini:6767", "srv-mini");
    const service = hosts();
    service.start();
    const { id } = await service.add({ label: "Laptop", connection: "laptop:6767" });
    await settle();
    let release!: () => void;
    laptop.closeGate = new Promise<void>(resolve => { release = resolve; });
    const editing = service.update(id, { connection: "mini:6767" }).catch(() => {});
    await settle(60);
    let done = false;
    const stopping = service.stop().then(() => { done = true; });
    await settle(60);
    expect(done).toBe(false);
    release();
    await Promise.all([stopping, editing]);
    expect(done).toBe(true);
    expect(daemons.open).toEqual([]);
  });

  it("resolves stop only after the aborted test client has closed", async () => {
    const slow = daemons.add("slow:6767", "srv-slow");
    slow.hangConnect = true;
    let release!: () => void;
    slow.closeGate = new Promise<void>(resolve => { release = resolve; });
    const service = hosts();
    service.start();
    const adding = service.add({ label: "Slow", connection: "slow:6767" }).catch(error => error);
    await settle();
    let done = false;
    const stopping = service.stop().then(() => { done = true; });
    await settle(60);
    expect(slow.clients.every(client => client.closed)).toBe(true);
    expect(done).toBe(false);
    release();
    await Promise.all([stopping, adding]);
    expect(done).toBe(true);
  });

  it("never opens a client for an add that finishes after stop", async () => {
    const laptop = daemons.add("laptop:6767", "srv-laptop");
    let release!: () => void;
    laptop.connectGate = new Promise<void>(resolve => { release = resolve; });
    const service = hosts();
    service.start();
    const adding = service.add({ label: "Laptop", connection: "laptop:6767" }).catch(error => error);
    await settle();
    await service.stop();
    release();
    expect(((await adding) as Error).message).toMatch(/stopping/);
    expect(laptop.open).toEqual([]);
    expect(() => readFileSync(hostsFile())).toThrow();
  });

  it("keeps the password of a host whose id is __proto__", async () => {
    const daemon = daemons.add("laptop:6767", "srv-laptop");
    daemon.requiredPassword = "pw";
    writeFileSync(hostsFile(), JSON.stringify([{ id: "__proto__", label: "Laptop", connection: "laptop:6767", enabled: true, serverId: null }]));
    writeFileSync(secretsFile(), '{"__proto__": {"connection": "laptop:6767", "password": "pw"}}', { mode: 0o600 });
    const service = hosts();
    service.start();
    await settle();
    expect(service.list()[0]).toMatchObject({ status: "connected", passwordSaved: true });
    daemon.requiredPassword = "pw2";
    await service.update("__proto__", { label: "Renamed", password: "pw2" });
    expect(JSON.parse(readFileSync(secretsFile(), "utf8"))).toEqual(JSON.parse('{"__proto__": {"connection": "laptop:6767", "password": "pw2"}}'));
    expect(Object.keys(JSON.parse(readFileSync(secretsFile(), "utf8")))).toEqual(["__proto__"]);
  });

  it("gives no password to the old destination after a crash between the two writes", async () => {
    const laptop = daemons.add("laptop:6767", "srv-laptop");
    daemons.add("mini:6767", "srv-mini");
    const first = hosts();
    first.start();
    const { id } = await first.add({ label: "Laptop", connection: "laptop:6767", password: "old" });
    await first.stop();
    // The state a crash leaves: the new password is saved for the new destination, the host list still names the old one.
    writeFileSync(secretsFile(), JSON.stringify({ [id]: { connection: "mini:6767", password: "new" } }));
    laptop.clients.length = 0;
    const second = hosts();
    second.start();
    await settle();
    expect(laptop.clients.length).toBeGreaterThan(0);
    expect(laptop.clients.every(client => client.password === undefined)).toBe(true);
    expect(second.list()[0]).toMatchObject({ connection: "laptop:6767", passwordSaved: false });
  });

  it("uses a plain-string password saved by an earlier version with the host's current connection", async () => {
    const laptop = daemons.add("laptop:6767", "srv-laptop");
    laptop.requiredPassword = "legacy";
    writeFileSync(hostsFile(), JSON.stringify([{ id: "h1", label: "Laptop", connection: "laptop:6767", enabled: true, serverId: null }]));
    writeFileSync(secretsFile(), JSON.stringify({ h1: "legacy" }), { mode: 0o600 });
    const service = hosts();
    service.start();
    await settle();
    expect(service.list()[0]).toMatchObject({ status: "connected", passwordSaved: true });
  });

  it("maps a synchronous SDK failure to a fixed code on add, and keeps its text out of the answer and the log", async () => {
    const lines: string[] = [];
    daemons.add("laptop:6767", "srv-laptop").createError = new Error("cannot parse ws://laptop:6767?password=s3cret");
    const service = new PaseoHosts({ dataDir: dir, createClient: daemons.createClient, restartBackoffMs: { base: 1, max: 2 }, log: line => lines.push(line) });
    open.push(service);
    service.start();
    const error = await service.add({ label: "Laptop", connection: "laptop:6767", password: "s3cret" }).catch(e => e);
    expect(error).toBeInstanceOf(HostRefusedError);
    expect(error.message).toBe("invalid_connection");
    expect(lines.join("\n")).not.toContain("s3cret");
    expect(service.list()).toEqual([]);
  });

  it.each([
    ["createClient throws", (daemon: { createError: Error | null }) => { daemon.createError = new Error("boom s3cret ws://laptop:6767?password=s3cret"); }, "invalid_connection"],
    ["connect fails", (daemon: { connectError: Error | null }) => { daemon.connectError = new Error("ECONNREFUSED ws://laptop:6767 pw=s3cret"); }, "unreachable"],
  ])("keeps raw SDK text out of lastError and the log when %s on a live host", async (_name, arm, expected) => {
    const lines: string[] = [];
    arm(daemons.add("laptop:6767", "srv-laptop") as never);
    writeFileSync(hostsFile(), JSON.stringify([{ id: "h1", label: "Laptop", connection: "laptop:6767", enabled: true, serverId: null }]));
    writeFileSync(secretsFile(), JSON.stringify({ h1: "s3cret" }), { mode: 0o600 });
    const service = new PaseoHosts({ dataDir: dir, createClient: daemons.createClient, restartBackoffMs: { base: 1, max: 2 }, log: line => lines.push(line) });
    open.push(service);
    service.start();
    await settle();
    expect(service.list()[0]!.lastError).toBe(expected);
    expect(JSON.stringify(service.list()) + lines.join("\n")).not.toContain("s3cret");
    expect(lines.join("\n")).toContain(expected);
  });

  it("reports a test connect that fails in the daemon with a code, not the SDK text", async () => {
    daemons.add("laptop:6767", "srv-laptop").connectError = new Error("ECONNREFUSED with password s3cret");
    const service = hosts();
    service.start();
    const error = await service.add({ label: "Laptop", connection: "laptop:6767", password: "s3cret" }).catch(e => e);
    expect(error).toBeInstanceOf(HostRefusedError);
    expect(error.message).toBe("unreachable");
  });

  it.each([
    ["ECONNREFUSED", "connect ECONNREFUSED 127.0.0.1:19990"],
    ["EHOSTUNREACH", "connect EHOSTUNREACH 10.0.0.9:6767"],
    ["ENOTFOUND", "getaddrinfo ENOTFOUND laptop.invalid"],
  ])("reports a test connect that the SDK keeps retrying as unreachable once it says %s, without waiting for the timeout", async (_code, reason) => {
    const daemon = daemons.add("laptop:6767", "srv-laptop");
    daemon.hangConnect = true;
    const service = hosts({ testTimeoutMs: 5_000 });
    service.start();
    const adding = service.add({ label: "Laptop", connection: "laptop:6767", password: "s3cret" }).catch(e => e);
    await settle(5);
    daemon.clients[0]!.status({ status: "disconnected", reason, nextRetryAt: null } as never);
    const error = await adding;
    expect(error).toBeInstanceOf(HostRefusedError);
    expect(error.message).toBe("unreachable");
    expect(error.message).not.toContain("s3cret");
    expect(service.list()).toEqual([]);
  });

  it("keeps waiting when the SDK reports a disconnect that names no refused address", async () => {
    const daemon = daemons.add("slow:6767", "srv-slow");
    daemon.hangConnect = true;
    const service = hosts({ testTimeoutMs: 40 });
    service.start();
    const adding = service.add({ label: "Slow", connection: "slow:6767" }).catch(e => e);
    await settle(5);
    daemon.clients[0]!.status({ status: "disconnected", reason: "Transport closed", nextRetryAt: null } as never);
    expect((await adding).message).toBe("timeout");
  });

  it("reports a test connect that times out as timeout", async () => {
    daemons.add("slow:6767", "srv-slow").hangConnect = true;
    const service = hosts({ testTimeoutMs: 20 });
    service.start();
    const error = await service.add({ label: "Slow", connection: "slow:6767" }).catch(e => e);
    expect(error.message).toBe("timeout");
  });

  readable("saves no host when the password cannot be written", async () => {
    daemons.add("laptop:6767", "srv-laptop");
    const service = hosts();
    service.start();
    chmodSync(dir, 0o500);
    await expect(service.add({ label: "Laptop", connection: "laptop:6767", password: "pw" })).rejects.toThrow();
    chmodSync(dir, 0o700);
    expect(service.list()).toEqual([]);
    expect(daemons.open).toEqual([]);
    expect(() => readFileSync(hostsFile())).toThrow();
  });

  readable("keeps the previous password, record and client when an update cannot write the password", async () => {
    const laptop = daemons.add("laptop:6767", "srv-laptop");
    daemons.add("mini:6767", "srv-mini");
    const service = hosts();
    service.start();
    const { id } = await service.add({ label: "Laptop", connection: "laptop:6767", password: "old" });
    await settle();
    chmodSync(dir, 0o500);
    await expect(service.update(id, { connection: "mini:6767", password: "new" })).rejects.toThrow();
    chmodSync(dir, 0o700);
    expect(service.list()[0]).toMatchObject({ connection: "laptop:6767", passwordSaved: true, status: "connected" });
    expect(JSON.parse(readFileSync(secretsFile(), "utf8"))).toEqual({ [id]: { connection: "laptop:6767", password: "old" } });
    expect(laptop.open).toHaveLength(1);
  });

  it("restores the previous password when the host list cannot be written", async () => {
    daemons.add("laptop:6767", "srv-laptop");
    daemons.add("mini:6767", "srv-mini");
    const service = hosts();
    service.start();
    const { id } = await service.add({ label: "Laptop", connection: "laptop:6767", password: "old" });
    rmSync(hostsFile());
    mkdirSync(join(hostsFile(), "blocker"), { recursive: true });
    await expect(service.update(id, { connection: "mini:6767", password: "new" })).rejects.toThrow();
    expect(JSON.parse(readFileSync(secretsFile(), "utf8"))).toEqual({ [id]: { connection: "laptop:6767", password: "old" } });
    expect(service.list()[0]).toMatchObject({ connection: "laptop:6767", passwordSaved: true });
  });

  it("does not wipe other passwords when the secrets file is corrupt", async () => {
    daemons.add("laptop:6767", "srv-laptop");
    const service = hosts();
    service.start();
    writeFileSync(secretsFile(), '{"other": "keep-me", ', { mode: 0o600 });
    await expect(service.add({ label: "Laptop", connection: "laptop:6767", password: "pw" })).rejects.toThrow(/not valid JSON/);
    expect(readFileSync(secretsFile(), "utf8")).toBe('{"other": "keep-me", ');
    expect(service.list()).toEqual([]);
    expect(() => readFileSync(hostsFile())).toThrow();
    expect(daemons.open).toEqual([]);
  });

  describe("the status of a saved host that cannot connect", () => {
    const save = (connection: string, password?: string) => {
      writeFileSync(hostsFile(), JSON.stringify([{ id: "h1", label: "Laptop", connection, enabled: true, serverId: null }]));
      if (password !== undefined) writeFileSync(secretsFile(), JSON.stringify({ h1: password }), { mode: 0o600 });
    };

    it("is error with the code when the daemon refuses the saved password, and keeps reconnecting", async () => {
      const daemon = daemons.add("laptop:6767", "srv-laptop");
      daemon.requiredPassword = "right";
      save("laptop:6767", "wrong");
      const service = hosts();
      service.start();
      await settle();
      expect(service.list()[0]).toMatchObject({ status: "error", lastError: "incorrect_password" });
      expect(daemon.clients.length).toBeGreaterThan(1);
      daemon.requiredPassword = "wrong";
      await settle(60);
      expect(service.list()[0]).toMatchObject({ status: "connected", lastError: null });
    });

    it("is error with password_required when no password is saved for a daemon that needs one", async () => {
      daemons.add("laptop:6767", "srv-laptop").requiredPassword = "right";
      save("laptop:6767");
      const service = hosts();
      service.start();
      await settle();
      expect(service.list()[0]).toMatchObject({ status: "error", lastError: "password_required", passwordSaved: false });
    });

    it("stays connecting with unreachable while nobody answers at the address", async () => {
      daemons.add("laptop:6767", "srv-laptop").connectError = new Error("ECONNREFUSED");
      save("laptop:6767", "s3cret");
      const service = hosts();
      service.start();
      await settle();
      expect(service.list()[0]).toMatchObject({ status: "connecting", lastError: "unreachable" });
    });

    it("clears stale permanent error on re-enable and updates serverId on password change", async () => {
      const daemon = daemons.add("laptop:6767", "srv-laptop");
      daemon.requiredPassword = "right";
      save("laptop:6767", "wrong");
      const service = hosts();
      service.start();
      await settle();
      expect(service.list()[0]).toMatchObject({ status: "error", lastError: "incorrect_password" });
      await service.update("h1", { enabled: false });
      daemon.connectError = new Error("ECONNREFUSED");
      const reenabled = await service.update("h1", { enabled: true });
      expect(reenabled.status).toBe("connecting");
      expect(reenabled.lastError).toBeNull();
      daemon.connectError = null;
      daemon.serverId = "srv-reinstalled";
      daemon.requiredPassword = "newpw";
      await service.update("h1", { enabled: false });
      const rotated = await service.update("h1", { password: "newpw" });
      expect(rotated.serverId).toBe("srv-reinstalled");
    });

    it("does not persist a held serverId onto a rejected duplicate host", async () => {
      const first = daemons.add("first:6767", "srv-one");
      const second = daemons.add("second:6767", "srv-two");
      const service = hosts();
      service.start();
      const owner = await service.add({ label: "Owner", connection: "first:6767" });
      const dup = await service.add({ label: "Other", connection: "second:6767" });
      await settle();
      second.serverId = "srv-one";
      second.open[0]!.lose();
      await settle(60);
      expect(service.list().find((h) => h.id === dup.id)).toMatchObject({ status: "error", lastError: "duplicate_daemon", serverId: null });
      first.requiredPassword = "pw";
      const updated = await service.update(owner.id, { password: "pw" });
      expect(updated.serverId).toBe("srv-one");
    });

    it("loads saved hosts before start() and rejects mutations until start() runs", async () => {
      daemons.add("laptop:6767", "srv-laptop");
      save("laptop:6767");
      const service = hosts();
      expect(service.list()).toMatchObject([{ id: "h1", label: "Laptop", connection: "laptop:6767" }]);
      await expect(service.add({ label: "Other", connection: "laptop:6767" })).rejects.toMatchObject({ status: 503, message: /stopping/ });
      await expect(service.add({ label: "Other", connection: "laptop:6767" })).rejects.toBeInstanceOf(HostsStoppingError);
      await expect(service.update("h1", { label: "Renamed" })).rejects.toBeInstanceOf(HostsStoppingError);
      await expect(service.remove("h1")).rejects.toBeInstanceOf(HostsStoppingError);
      service.start();
      await settle();
      expect(service.list()).toMatchObject([{ id: "h1", status: "connected" }]);
    });

    it("ignores repeated start() and keeps new connections when start() overlaps stop()", async () => {
      const daemon = daemons.add("laptop:6767", "srv-laptop");
      save("laptop:6767");
      const service = hosts();
      let startedEvents = 0;
      service.on("started", () => { startedEvents += 1; });
      service.start();
      await settle();
      const firstConnection = service.connection("h1");
      expect(firstConnection).not.toBeNull();
      expect(daemon.open).toHaveLength(1);
      service.start();
      await settle();
      expect(startedEvents).toBe(1);
      expect(service.connection("h1")).toBe(firstConnection);
      expect(daemon.open).toHaveLength(1);

      // Delay the first client's close so start() runs before stop() settles.
      let releaseClose!: () => void;
      const firstClient = daemon.open[0]!;
      const originalClose = firstClient.close.bind(firstClient);
      firstClient.close = () => new Promise<void>((resolve) => {
        releaseClose = () => { void originalClose().then(resolve); };
      });
      const stopping = service.stop();
      service.start();
      const restarted = service.connection("h1");
      expect(restarted).not.toBeNull();
      expect(restarted).not.toBe(firstConnection);
      releaseClose();
      await stopping;
      await settle();
      expect(service.connection("h1")).toBe(restarted);
      expect(service.list()).toMatchObject([{ id: "h1", status: "connected" }]);
    });
  });
});
