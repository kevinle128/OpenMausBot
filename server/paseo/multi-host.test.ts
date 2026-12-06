import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { createExternalApprovals } from "../external-approvals.ts";
import type { PaseoPort } from "../secrets/service.ts";
import type { Message } from "../store.ts";
import { inspectOnThisDisk } from "../testing/fake-daemon-fs.ts";
import type { AutoApproval } from "./auto-approval.ts";
import { startPaseoBridge, type PaseoBridge } from "./bridge.ts";
import type { PaseoReadonlyGitCheck } from "./connection.ts";
import { PaseoHosts } from "./hosts/service.ts";
import { FakeDaemons, type FakeDaemon, type FakeDaemonClient } from "./testing/fake-daemons.ts";

const settle = (ms = 40) => new Promise((resolve) => setTimeout(resolve, ms));
const ENV_FILE = ".env";

let dir: string;
let workDir: string;
let daemons: FakeDaemons;
let hosts: PaseoHosts;
let bridge: PaseoBridge | null;
let a: FakeDaemon;
let b: FakeDaemon;
let answered: Array<{ host: string; agentId: string; requestId: string; behavior: string }>;
let inspected: string[];
let gitAsked: string[];
/** What each host's daemon says about git; a host with no entry has a client that predates the request. */
let gitAnswer: Record<string, (cwd: string) => Promise<PaseoReadonlyGitCheck>>;
let lines: Message[];
let history: AutoApproval[];
let logs: string[];
let approvals: ReturnType<typeof createExternalApprovals>;
let port: PaseoPort | null;
let sentTo: Array<{ host: string; agentId: string; text: string }>;

const git = (isSafe: boolean) => async (cwd: string): Promise<PaseoReadonlyGitCheck> => ({ cwd, safe: isSafe, reason: isSafe ? null : "core.pager is set", requestId: "g" });

function createClient(connection: string, password?: string): FakeDaemonClient {
  const client = daemons.createClient(connection, password);
  Object.assign(client, {
    respondToPermission: async (agentId: string, requestId: string, response: { behavior?: string }) => {
      answered.push({ host: connection, agentId, requestId, behavior: String(response.behavior) });
    },
    inspectPath: (cwd: string, path: string) => {
      inspected.push(connection);
      return inspectOnThisDisk(cwd, path);
    },
    sendAgentMessage: async (agentId: string, text: string) => {
      sentTo.push({ host: connection, agentId, text });
    },
    ...(gitAnswer[connection] ? { checkReadonlyGit: (cwd: string) => (gitAsked.push(connection), gitAnswer[connection]!(cwd)) } : {}),
  });
  return client;
}

function startBridge(): PaseoBridge {
  return startPaseoBridge(hosts, {
    store: {
      bot: (id: string) => (id === "paseo-gatekeeper" ? { id, name: "Paseo", threadId: "paseo-thread" } : undefined),
      createBot: (_profile: unknown, opts: { id?: string }) => ({ id: opts.id ?? "x", name: "Paseo", threadId: "paseo-thread" }),
      appendMessage: (_threadId: string, message: Partial<Message>) => {
        const added = { id: `m${lines.length + 1}`, at: Date.now(), ...message } as Message;
        lines.push(added);
        return added;
      },
      patchMessage: (_threadId: string, id: string, patch: Partial<Message>) => Object.assign(lines.find((line) => line.id === id) ?? {}, patch),
      messagesFor: () => lines,
    } as never,
    approvals,
    decider: { ask: (async () => ({ ok: false, provider: "jev", reason: "disabled" })) as never },
    notify: () => {},
    screenLocked: async () => false,
    history: (entry) => history.push(entry),
    secrets: { attach: (attached: PaseoPort) => { port = attached; return () => { port = null; }; } },
  });
}

const agentWith = (id: string, command: string, requestId = "r1") => ({
  id, title: `Agent ${id}`, cwd: workDir, status: "running", provider: "claude",
  pendingPermissions: [{ id: requestId, name: "Bash", kind: "tool", provider: "claude", detail: { type: "shell", command } }],
});
const idleAgent = (id: string) => ({ id, title: `Agent ${id}`, cwd: workDir, status: "idle", provider: "claude", pendingPermissions: [] });
const cards = () => lines.filter((line) => line.card).map((line) => line.card!);

async function addHosts(...connections: string[]): Promise<string[]> {
  const ids: string[] = [];
  for (const connection of connections) ids.push((await hosts.add({ label: connection === "a:6767" ? "Home" : "Office", connection })).id);
  await settle();
  return ids;
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "omb-multi-host-"));
  workDir = mkdtempSync(join(tmpdir(), "omb-multi-host-work-"));
  writeFileSync(join(workDir, ENV_FILE), "A=1\n");
  daemons = new FakeDaemons();
  a = daemons.add("a:6767", "srv-a");
  b = daemons.add("b:6767", "srv-b");
  answered = []; inspected = []; gitAsked = []; gitAnswer = {}; lines = []; history = []; logs = []; port = null; sentTo = [];
  approvals = createExternalApprovals({
    store: {
      appendMessage: (_threadId: string, message: Partial<Message>) => {
        const added = { id: `m${lines.length + 1}`, at: Date.now(), ...message } as Message;
        lines.push(added);
        return added;
      },
      patchMessage: (_threadId: string, id: string, patch: Partial<Message>) => Object.assign(lines.find((line) => line.id === id) ?? {}, patch),
      messagesFor: () => lines,
    } as never,
    log: (message) => logs.push(message),
  });
  hosts = new PaseoHosts({ dataDir: dir, createClient, restartBackoffMs: { base: 1, max: 2 } });
  hosts.start();
  bridge = null;
});
afterEach(async () => {
  await bridge?.stop();
  await hosts.stop();
  rmSync(dir, { recursive: true, force: true });
  rmSync(workDir, { recursive: true, force: true });
});

describe("HITL on every host", () => {
  it("answers a request of host B on B only, and checks the agent's files on B", async () => {
    await addHosts("a:6767", "b:6767");
    bridge = startBridge();
    b.update({ ...agentWith("agent-1", "cat"), pendingPermissions: [{ id: "r1", name: "Read", kind: "tool", provider: "claude", detail: { type: "read", filePath: join(workDir, ENV_FILE) } }] });
    await settle();
    expect(answered).toEqual([{ host: "b:6767", agentId: "agent-1", requestId: "r1", behavior: "allow" }]);
    expect(inspected).toEqual(["b:6767"]);
    expect(cards()).toEqual([]);
  });

  it("keeps one card for each host when the same agent id and request id come from both, and each answer reaches its own daemon only", async () => {
    await addHosts("a:6767", "b:6767");
    bridge = startBridge();
    a.update(agentWith("agent-1", "rm -rf build"));
    b.update(agentWith("agent-1", "rm -rf build"));
    await settle();
    expect(cards()).toHaveLength(2);
    expect(cards().map((card) => card.subtitle!.split("\n")[1])).toEqual(["Host: Home", "Host: Office"]);
    approvals.answer(cards()[1]!.requestId!, "allow");
    await settle();
    expect(answered).toEqual([{ host: "b:6767", agentId: "agent-1", requestId: "r1", behavior: "allow" }]);
    expect(cards()[0]!.answered).toBeUndefined();
    approvals.answer(cards()[0]!.requestId!, "deny");
    await settle();
    expect(answered).toEqual([
      { host: "b:6767", agentId: "agent-1", requestId: "r1", behavior: "allow" },
      { host: "a:6767", agentId: "agent-1", requestId: "r1", behavior: "deny" },
    ]);
    expect(history.map((line) => line.agent)).toEqual(["Agent agent-1 @ Office", "Agent agent-1 @ Home"]);
    expect(history.map((line) => line.key)).toEqual([expect.stringMatching(/\|agent-1\|r1\|answer$/), expect.stringMatching(/\|agent-1\|r1\|answer$/)]);
    expect(new Set(history.map((line) => line.key)).size).toBe(2);
  });

  it("keeps one question card for each host for the same agent id and request id, and answers each on its own daemon", async () => {
    await addHosts("a:6767", "b:6767");
    bridge = startBridge();
    const asks = (id: string) => ({
      ...idleAgent(id),
      pendingPermissions: [{ id: "q1", name: "AskUserQuestion", kind: "question", provider: "claude", input: { questions: [{ question: "Which database?", options: ["SQLite", "Postgres"] }] } }],
    });
    a.update(asks("agent-1"));
    b.update(asks("agent-1"));
    await settle();
    expect(cards()).toHaveLength(2);
    expect(cards().every((card) => card.requestType === "question")).toBe(true);
    approvals.answer(cards()[0]!.requestId!, "answer", "Postgres");
    await settle();
    expect(answered).toEqual([{ host: "a:6767", agentId: "agent-1", requestId: "q1", behavior: "allow" }]);
    expect(cards()[1]!.answered).toBeUndefined();
    approvals.answer(cards()[1]!.requestId!, "answer", "SQLite");
    await settle();
    expect(answered.map((one) => one.host)).toEqual(["a:6767", "b:6767"]);
    expect(new Set(history.map((line) => line.key)).size).toBe(2);
  });

  // The git auto-allow trusts only a POSIX absolute directory, so a Windows path is always asked about.
  it.skipIf(process.platform === "win32")("does not allow a read-only git step when host B's daemon says the directory is not safe, and still allows it on A", async () => {
    gitAnswer = { "a:6767": git(true), "b:6767": git(false) };
    await addHosts("a:6767", "b:6767");
    bridge = startBridge();
    b.update(agentWith("agent-b", "git status"));
    a.update(agentWith("agent-a", "git status"));
    await settle();
    expect(gitAsked.sort()).toEqual(["a:6767", "b:6767"]);
    expect(answered).toEqual([{ host: "a:6767", agentId: "agent-a", requestId: "r1", behavior: "allow" }]);
    expect(cards()).toHaveLength(1);
    expect(cards()[0]!.subtitle).toContain("Host: Office");
  });

  it("does not allow a git step on a host whose client cannot check git", async () => {
    await addHosts("a:6767");
    bridge = startBridge();
    a.update(agentWith("agent-a", "git log"));
    await settle();
    expect(answered).toEqual([]);
    expect(cards()).toHaveLength(1);
  });

  it("starts handling a host added after startup, without a restart", async () => {
    await addHosts("a:6767");
    bridge = startBridge();
    await addHosts("b:6767");
    b.update(agentWith("agent-1", "ls -la"));
    await settle();
    expect(answered).toEqual([{ host: "b:6767", agentId: "agent-1", requestId: "r1", behavior: "allow" }]);
  });

  it("handles the first host added when none existed at startup", async () => {
    bridge = startBridge();
    expect(bridge.connection).toBeNull();
    await addHosts("b:6767");
    b.update(agentWith("agent-1", "ls -la"));
    await settle();
    expect(answered).toHaveLength(1);
  });

  it("closes the open cards of a removed host as \"host removed\" and leaves the other host's cards", async () => {
    const [, idB] = await addHosts("a:6767", "b:6767");
    bridge = startBridge();
    a.update(agentWith("agent-1", "rm -rf build"));
    b.update(agentWith("agent-2", "rm -rf build"));
    await settle();
    expect(cards()).toHaveLength(2);
    await hosts.remove(idB!);
    expect(cards()[1]).toMatchObject({ answered: "host removed", dismissed: true });
    expect(cards()[0]!.answered).toBeUndefined();
    expect(approvals.keys()).toHaveLength(1);
  });

  it("closes the open cards of a disabled host the same way, and handles it again once enabled", async () => {
    const [idA] = await addHosts("a:6767");
    bridge = startBridge();
    a.update(agentWith("agent-1", "rm -rf build"));
    await settle();
    await hosts.update(idA!, { enabled: false });
    expect(cards()[0]).toMatchObject({ answered: "host removed", dismissed: true });
    await hosts.update(idA!, { enabled: true });
    await settle();
    a.update(agentWith("agent-1", "ls -la", "r2"));
    await settle();
    expect(answered).toEqual([{ host: "a:6767", agentId: "agent-1", requestId: "r2", behavior: "allow" }]);
  });

  it("closes the cards of a host as soon as it is removed, before its client has shut down, and opens no new card meanwhile", async () => {
    const [idA] = await addHosts("a:6767");
    bridge = startBridge();
    a.update(agentWith("agent-1", "rm -rf build"));
    await settle();
    expect(cards()).toHaveLength(1);
    const client = a.open[0]!;
    let release!: () => void;
    a.closeGate = new Promise<void>((resolve) => { release = resolve; });
    const removing = hosts.remove(idA!);
    await settle();
    expect(cards()[0]).toMatchObject({ answered: "host removed", dismissed: true });
    client.update(agentWith("agent-1", "rm -rf node_modules", "r2"));
    await settle();
    expect(cards()).toHaveLength(1);
    release();
    await removing;
  });

  it("closes the cards of a host as soon as it is disabled, before its client has shut down", async () => {
    const [idA] = await addHosts("a:6767");
    bridge = startBridge();
    a.update(agentWith("agent-1", "rm -rf build"));
    await settle();
    let release!: () => void;
    a.closeGate = new Promise<void>((resolve) => { release = resolve; });
    const disabling = hosts.update(idA!, { enabled: false });
    await settle();
    expect(cards()[0]).toMatchObject({ answered: "host removed", dismissed: true });
    release();
    await disabling;
  });

  it("keeps a card when its host only disconnects, and says the host is offline when the card is answered then", async () => {
    await addHosts("b:6767");
    bridge = startBridge();
    b.update(agentWith("agent-1", "rm -rf build"));
    await settle();
    b.open[0]!.lose();
    await settle();
    expect(cards()).toHaveLength(1);
    expect(cards()[0]!.dismissed).toBeUndefined();
    approvals.answer(cards()[0]!.requestId!, "allow");
    await settle();
    expect(answered).toEqual([]);
    expect(logs.join("\n")).toContain("host offline: Office");
  });

  it("starts no gatekeeper for a host whose daemon another enabled host already holds", async () => {
    const [, idB] = await addHosts("a:6767", "b:6767");
    bridge = startBridge();
    await hosts.update(idB!, { enabled: false });
    b.serverId = a.serverId;
    await hosts.update(idB!, { enabled: true });
    await settle();
    expect(hosts.list().find((host) => host.id === idB)).toMatchObject({ status: "error", lastError: "duplicate_daemon" });
    b.update(idleAgent("only-b"));
    a.update(idleAgent("only-a"));
    await settle();
    expect(port!.find("only-b")).toBeNull();
    expect(port!.find("only-a")).toMatchObject({ hostLabel: "Home" });
    for (const client of b.clients) client.update(agentWith("agent-2", "ls -la"));
    await settle();
    expect(answered).toEqual([]);
  });

  it("lends the secrets service the one host that lists an agent id, and tells only the agent there", async () => {
    await addHosts("a:6767", "b:6767");
    bridge = startBridge();
    a.update(idleAgent("only-a"));
    b.update(idleAgent("only-b"));
    await settle();
    expect(port!.find("only-a")).toMatchObject({ hostLabel: "Home" });
    expect(port!.find("missing")).toBeNull();
    const found = port!.find("only-b");
    expect(found).toMatchObject({ hostLabel: "Office" });
    await found!.notifier.approved({ ref: "API_KEY", agentId: "only-b", vault: "omb" });
    expect(sentTo).toEqual([{ host: "b:6767", agentId: "only-b", text: "already approved omb secrets: API_KEY" }]);
  });

  it("stops listening to every host when the bridge stops", async () => {
    await addHosts("a:6767", "b:6767");
    bridge = startBridge();
    await bridge.stop();
    expect(port).toBeNull();
    a.update(agentWith("agent-1", "ls -la"));
    await settle();
    expect(answered).toEqual([]);
  });
});
