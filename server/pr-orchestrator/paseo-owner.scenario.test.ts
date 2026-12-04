import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createPrOrchestratorHost, type PrOrchestratorHost } from "../host/pr-orchestrator-host.ts";
import { PaseoHosts } from "../paseo/hosts/service.ts";
import { FakeDaemons } from "../paseo/testing/fake-daemons.ts";
import { VaultStore } from "../vault-store.ts";
import { writeConnectorSecret } from "./connector-secrets.ts";
import { createWebhookIngressHandler } from "../webhook-ingress.ts";
import type { WebhookManager } from "../webhooks.ts";
import { validFixtures } from "./contract/conformance/index.ts";
import { signBatch } from "./signature.ts";
import { openOrchestratorStore } from "./store.ts";
import { agentSnapshot } from "../paseo/testing/fake-paseo-client.ts";

const HUB_KEY = "fake-hub-key-for-paseo-scenario-0123456789";
const PR_KEY = "github:acme/widgets#42";
const CONFIG = {
  enabled: true,
  connectors: { "github-event": { use: "github-event", enabled: true } },
  adapters: { runtime: { enabled: true } },
  commands: { backoffSeconds: { initial: 1, max: 1 } },
  routines: { useDefaults: true },
};

let dir: string;
let host: PrOrchestratorHost;
let server: Server;
let hosts: PaseoHosts | undefined;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "paseo-owner-scenario-")); });
afterEach(async () => {
  await hosts?.stop();
  hosts = undefined;
  await new Promise<void>(resolve => { server?.closeAllConnections(); server?.close(() => resolve()); });
  await host?.stop();
  rmSync(dir, { recursive: true, force: true });
});

const event = (type: string) => validFixtures().find(item => item.type === type)!.event;

async function post(base: string, events: unknown[]): Promise<void> {
  const body = JSON.stringify({ v: 1, events });
  const timestamp = String(Math.floor(Date.now() / 1000));
  const answer = await fetch(`${base}/events/github-event`, {
    method: "POST", body,
    headers: { "content-type": "application/json", "x-omb-timestamp": timestamp, "x-omb-signature": signBatch(Buffer.from(HUB_KEY), timestamp, Buffer.from(body)) },
  });
  expect(answer.status).toBe(200);
}

async function boot(fakes: FakeDaemons, connections: string[]): Promise<string> {
  const vault = new VaultStore({ dataDir: dir });
  writeConnectorSecret(join(dir, "pr-orchestrator-secrets.json"), "github-event", HUB_KEY);
  const configPath = join(dir, "pr-orchestrator.json");
  writeFileSync(configPath, JSON.stringify(CONFIG));
  const past = new Date(Date.now() - 3_000);
  utimesSync(configPath, past, past);

  host = createPrOrchestratorHost({ dataDir: dir, vault });
  server = createServer((req, res) => { void createWebhookIngressHandler({} as WebhookManager, undefined, host.door)(req, res); });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  hosts = new PaseoHosts({ dataDir: dir, createClient: fakes.createClient, restartBackoffMs: { base: 1, max: 2 } });
  hosts.start();
  for (const connection of connections) await hosts.add({ label: connection, connection });
  host.attach({ paseo: hosts });
  host.start();
  await vi.waitFor(() => expect(fakes.open.every(client => client.observer !== null)).toBe(true));
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

describe("Paseo owner scenario", () => {
  it("binds the creating session and sends it the merged message at once, while its turn runs", async () => {
    const fakes = new FakeDaemons();
    const daemon = fakes.add("a:6767", "srv-a");
    const base = await boot(fakes, ["a:6767"]);
    const client = daemon.open[0]!;
    const sentSpy = vi.spyOn(client, "sendAgentMessage");

    // A parent session, and a child that it started, which is the one that runs the PR command.
    const parent = agentSnapshot("parent", { status: "running" });
    const child = agentSnapshot("child", { status: "running", labels: { "paseo.parent-agent-id": "parent" } });
    client.snapshot([parent, child]);
    await post(base, [event("pr.opened")]);

    client.timelines.child = [{ type: "tool_call", name: "Bash", detail: { type: "shell", command: "gh pr create --fill", output: "https://github.com/acme/widgets/pull/42\n", exitCode: 0 } }];
    // The connect scan has read both timelines already. The end of the child's turn makes the next read, which finds the call.
    await vi.waitFor(() => expect(client.timelineReads).toBe(2));
    client.update({ ...child, status: "idle" });
    await vi.waitFor(() => expect(client.timelineReads).toBe(3), { timeout: 5_000 });
    await new Promise(resolve => setTimeout(resolve, 50));

    // The parent runs a turn when the PR is merged. The first send reaches the daemon, and its answer is lost.
    client.update({ ...parent, status: "running" });
    client.failAfterAccept = true;
    await post(base, [event("pr.merged")]);
    await vi.waitFor(() => expect(sentSpy.mock.calls.length).toBeGreaterThanOrEqual(2), { timeout: 10_000 });

    expect(client.sent).toHaveLength(1);
    const [first] = client.sent;
    expect(first!.agentId).toBe("parent");
    expect(first!.text).toContain("acme/widgets#42");
    expect(first!.text).toContain("is merged");
    expect(first!.options).toEqual({ messageId: expect.stringMatching(/^.+:[0-9a-f]{16}$/), activeTurnBehavior: "steer" });
    // The retry carries the same id and text: the daemon's receipt takes it and sends nothing new.
    expect(sentSpy.mock.calls[1]).toEqual(sentSpy.mock.calls[0]);
    expect(client.repeats).toBe(1);
    expect(JSON.stringify(sentSpy.mock.calls)).not.toContain("interrupt");
    for (const [, , options] of sentSpy.mock.calls) {
      expect(options).not.toHaveProperty("sourceAgentId");
      expect((options as { activeTurnBehavior?: string }).activeTurnBehavior).toBe("steer");
    }

    await hosts!.stop();
    await host.stop();
    const store = openOrchestratorStore(join(dir, "pr-orchestrator.db"));
    try {
      expect(store.getPr(PR_KEY as never)?.owner).toMatchObject({ runtime: "paseo", agentId: "parent", boundBy: "provenance", cwd: "/work/parent", hostId: "srv-a" });
      const tell = store.commandsFor(PR_KEY as never).filter(command => command.type === "TellOwner");
      expect(tell.map(command => command.outcome)).toEqual(["succeeded"]);
    } finally {
      store.close();
    }
  }, 30_000);

  async function bindOnHostB() {
    const fakes = new FakeDaemons();
    const a = fakes.add("a:6767", "srv-a");
    const b = fakes.add("b:6767", "srv-b");
    const base = await boot(fakes, ["a:6767", "b:6767"]);
    const clientA = a.open[0]!;
    const clientB = b.open[0]!;
    const parent = agentSnapshot("parent", { status: "running" });
    const child = agentSnapshot("child", { status: "running", labels: { "paseo.parent-agent-id": "parent" } });
    clientA.snapshot([agentSnapshot("bystander")]);
    clientB.snapshot([parent, child]);
    await post(base, [event("pr.opened")]);
    clientB.timelines.child = [{ type: "tool_call", name: "Bash", detail: { type: "shell", command: "gh pr create --fill", output: "https://github.com/acme/widgets/pull/42\n", exitCode: 0 } }];
    await vi.waitFor(() => expect(clientB.timelineReads).toBe(2));
    clientB.update({ ...child, status: "idle" });
    await vi.waitFor(() => expect(clientB.timelineReads).toBe(3), { timeout: 5_000 });
    await new Promise(resolve => setTimeout(resolve, 50));
    return { base, a, b, clientB, parent };
  }

  it("sends the merged message to the host where the PR's session runs, and to no other host", async () => {
    const { base, a, b, clientB, parent } = await bindOnHostB();
    clientB.update({ ...parent, status: "running" });
    await post(base, [event("pr.merged")]);
    await vi.waitFor(() => expect(b.sent).toHaveLength(1), { timeout: 10_000 });
    expect(b.sent[0]!.agentId).toBe("parent");
    expect(a.sent).toEqual([]);

    await hosts!.stop();
    await host.stop();
    const store = openOrchestratorStore(join(dir, "pr-orchestrator.db"));
    try {
      expect(store.getPr(PR_KEY as never)?.owner).toMatchObject({ agentId: "parent", hostId: "srv-b" });
    } finally {
      store.close();
    }
  }, 30_000);

  it("holds the message while the owner's host is offline and sends nothing to another host", async () => {
    const { base, a, b, clientB } = await bindOnHostB();
    clientB.lose();
    await post(base, [event("pr.merged")]);
    await new Promise(resolve => setTimeout(resolve, 1_500));
    expect(a.sent).toEqual([]);
    expect(b.sent).toEqual([]);

    await hosts!.stop();
    await host.stop();
    const store = openOrchestratorStore(join(dir, "pr-orchestrator.db"));
    try {
      const tell = store.commandsFor(PR_KEY as never).filter(command => command.type === "TellOwner");
      expect(tell.map(command => ({ status: command.status, outcome: command.outcome, waited: (command.waits ?? 0) > 0 }))).toEqual([{ status: "pending", outcome: null, waited: true }]);
    } finally {
      store.close();
    }
  }, 30_000);

  it("leaves a binding with the old local host id as it is: nothing is sent to any host", async () => {
    const fakes = new FakeDaemons();
    const a = fakes.add("a:6767", "srv-a");
    const b = fakes.add("b:6767", "srv-b");
    const base = await boot(fakes, ["a:6767", "b:6767"]);
    a.open[0]!.snapshot([agentSnapshot("parent")]);
    b.open[0]!.snapshot([agentSnapshot("parent")]);
    const old = { runtime: "paseo", hostId: "local", agentId: "parent", workspaceId: null, projectId: null, harness: null, model: null, cwd: null, boundBy: "claim" as const, boundAt: 1 };
    host.bindOwner(old, { provider: "github", repo: "acme/widgets", number: 42, url: "https://github.com/acme/widgets/pull/42" });
    await post(base, [event("pr.opened")]);
    await post(base, [event("pr.merged")]);
    await new Promise(resolve => setTimeout(resolve, 1_000));
    expect(a.sent).toEqual([]);
    expect(b.sent).toEqual([]);

    await hosts!.stop();
    await host.stop();
    const store = openOrchestratorStore(join(dir, "pr-orchestrator.db"));
    try {
      expect(store.getPr(PR_KEY as never)?.owner).toEqual(old);
      const tell = store.commandsFor(PR_KEY as never).filter(command => command.type === "TellOwner");
      expect(tell.map(command => command.outcome)).toEqual(["skipped"]);
    } finally {
      store.close();
    }
  }, 30_000);
});
