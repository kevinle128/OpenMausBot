import { describe, expect, it } from "vitest";
import { PaseoConnection, RESPONDED_TTL_MS, type PaseoClientPort, type PaseoConnectionOptions } from "./connection.ts";

type Status = Parameters<Parameters<PaseoClientPort["subscribeConnectionStatus"]>[0]>[0];
type Observer = Parameters<ReturnType<PaseoClientPort["observeAgents"]>["subscribe"]>[0];

class FakeClient implements PaseoClientPort {
  authFailureReason: string | null = null;
  observer: Observer | null = null;
  responses: [string, string][] = [];
  closed = false;
  getLastServerInfoMessage?(): { serverId: string } | null;
  private listener: ((status: Status) => void) | null = null;

  async connect() {
    this.listener?.({ status: "connected" });
  }
  async close() {
    this.closed = true;
  }
  subscribeConnectionStatus(listener: (status: Status) => void) {
    this.listener = listener;
    return () => {};
  }
  observeAgents() {
    return {
      ready: Promise.resolve({}),
      subscribe: (observer: Observer) => {
        this.observer = observer;
        return () => {};
      },
      release: async () => {},
    };
  }
  onAgentAttentionRequired() {
    return () => {};
  }
  async respondToPermission(agentId: string, requestId: string) {
    this.responses.push([agentId, requestId]);
  }
  status(status: Status) {
    this.listener?.(status);
  }
}

const agent = (id: string, pending: string[]) =>
  ({ id, pendingPermissions: pending.map((requestId) => ({ id: requestId, name: "Bash" })) }) as never;

async function connected(client: FakeClient, options: Partial<PaseoConnectionOptions> = {}) {
  const connection = new PaseoConnection({ createClient: () => client, restartBackoffMs: { base: 1, max: 2 }, ...options });
  const seen: string[] = [];
  connection.on("permissionRequested", ({ agentId, request }) => seen.push(`requested ${agentId}/${request.id}`));
  connection.on("permissionResolved", ({ agentId, requestId }) => seen.push(`resolved ${agentId}/${requestId}`));
  connection.start();
  await new Promise((resolve) => setTimeout(resolve, 5));
  return { connection, seen };
}

describe("PaseoConnection", () => {
  it("reports permissions already pending in the first snapshot, once", async () => {
    const client = new FakeClient();
    const { connection, seen } = await connected(client);
    client.observer?.snapshot({ entries: [{ agent: agent("a1", ["p1"]) } as never], pageInfo: { hasMore: false } });
    client.observer?.update({ type: "agent_update", payload: { kind: "upsert", agent: agent("a1", ["p1"]) } });
    expect(seen).toEqual(["requested a1/p1"]);
    await connection.stop();
  });

  it("reports a resolved permission when an update no longer lists it", async () => {
    const client = new FakeClient();
    const { connection, seen } = await connected(client);
    client.observer?.update({ type: "agent_update", payload: { kind: "upsert", agent: agent("a1", ["p1"]) } });
    client.observer?.update({ type: "agent_update", payload: { kind: "upsert", agent: agent("a1", []) } });
    expect(seen).toEqual(["requested a1/p1", "resolved a1/p1"]);
    await connection.stop();
  });

  it("reports pending permissions again after a reconnect snapshot", async () => {
    const client = new FakeClient();
    const { connection, seen } = await connected(client);
    client.observer?.update({ type: "agent_update", payload: { kind: "upsert", agent: agent("a1", ["p1"]) } });
    client.status({ status: "disconnected", reason: "lost" });
    client.status({ status: "connected" });
    client.observer?.snapshot({ entries: [{ agent: agent("a1", ["p1"]) } as never], pageInfo: { hasMore: false } });
    expect(seen).toEqual(["requested a1/p1", "requested a1/p1"]);
    await connection.stop();
  });

  it("refuses to answer while disconnected and answers while connected", async () => {
    const client = new FakeClient();
    const { connection } = await connected(client);
    await connection.respondToPermission("a1", "p1", { behavior: "allow" });
    expect(client.responses).toEqual([["a1", "p1"]]);
    client.status({ status: "disconnected" });
    await expect(connection.respondToPermission("a1", "p2", { behavior: "allow" })).rejects.toThrow("not connected");
    await connection.stop();
  });

  it("keeps an answered request muted until the daemon drops it, and reports it resolved once", async () => {
    const client = new FakeClient();
    const { connection, seen } = await connected(client);
    client.observer?.update({ type: "agent_update", payload: { kind: "upsert", agent: agent("a1", ["p1"]) } });
    await connection.respondToPermission("a1", "p1", { behavior: "allow" });
    // The daemon has not dropped it yet, and a later update carries it again.
    client.observer?.update({ type: "agent_update", payload: { kind: "upsert", agent: agent("a1", ["p1"]) } });
    client.observer?.update({ type: "agent_update", payload: { kind: "upsert", agent: agent("a1", ["p1", "p2"]) } });
    expect(seen).toEqual(["requested a1/p1", "requested a1/p2"]);
    client.observer?.update({ type: "agent_update", payload: { kind: "upsert", agent: agent("a1", ["p2"]) } });
    expect(seen).toEqual(["requested a1/p1", "requested a1/p2", "resolved a1/p1"]);
    client.observer?.update({ type: "agent_update", payload: { kind: "upsert", agent: agent("a1", ["p2"]) } });
    expect(seen).toHaveLength(3);
    await connection.stop();
  });

  it("does not report an answered request again from a snapshot taken before the daemon dropped it", async () => {
    const client = new FakeClient();
    const { connection, seen } = await connected(client);
    client.observer?.update({ type: "agent_update", payload: { kind: "upsert", agent: agent("a1", ["p1"]) } });
    await connection.respondToPermission("a1", "p1", { behavior: "deny" });
    client.observer?.snapshot({ entries: [{ agent: agent("a1", ["p1"]) } as never], pageInfo: { hasMore: false } });
    expect(seen).toEqual(["requested a1/p1"]);
    await connection.stop();
  });

  it("reports a request again when the daemon still lists it after the mute ends", async () => {
    let clock = 1_000;
    const client = new FakeClient();
    const { connection, seen } = await connected(client, { now: () => clock });
    client.observer?.update({ type: "agent_update", payload: { kind: "upsert", agent: agent("a1", ["p1"]) } });
    await connection.respondToPermission("a1", "p1", { behavior: "allow" });
    clock += RESPONDED_TTL_MS + 1;
    client.observer?.snapshot({ entries: [{ agent: agent("a1", ["p1"]) } as never], pageInfo: { hasMore: false } });
    expect(seen).toEqual(["requested a1/p1", "requested a1/p1"]);
    await connection.stop();
  });

  it("starts a fresh client after the daemon refuses the credential", async () => {
    const clients: FakeClient[] = [];
    const connection = new PaseoConnection({
      createClient: () => {
        const client = new FakeClient();
        clients.push(client);
        return client;
      },
      restartBackoffMs: { base: 1, max: 2 },
    });
    connection.start();
    await new Promise((resolve) => setTimeout(resolve, 5));
    clients[0]!.authFailureReason = "incorrect_password";
    clients[0]!.status({ status: "disconnected", reason: "Incorrect password" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(clients.length).toBeGreaterThan(1);
    expect(clients[0]!.closed).toBe(true);
    await connection.stop();
  });
});

describe("PaseoConnection restart and host facts", () => {
  it("waits longer between fresh clients while the daemon keeps failing, and never gives up", async () => {
    const attempts: number[] = [];
    const connection = new PaseoConnection({
      createClient: () => {
        attempts.push(Date.now());
        const client = new FakeClient();
        client.connect = async () => { throw new Error("refused"); };
        return client;
      },
      restartBackoffMs: { base: 20, max: 40 },
    });
    connection.start();
    await new Promise((resolve) => setTimeout(resolve, 130));
    await connection.stop();
    expect(attempts.length).toBeGreaterThanOrEqual(3);
    expect(attempts.length).toBeLessThanOrEqual(6);
    expect(attempts[1]! - attempts[0]!).toBeGreaterThanOrEqual(18);
    expect(attempts[2]! - attempts[1]!).toBeGreaterThanOrEqual(36);
  });

  it("reports the daemon's own id once connected", async () => {
    const client = new FakeClient();
    client.getLastServerInfoMessage = () => ({ serverId: "srv-1" });
    const { connection } = await connected(client);
    expect(connection.serverId).toBe("srv-1");
    await connection.stop();
  });

  it("keeps the last failure until a connect clears it", async () => {
    const clients: FakeClient[] = [];
    const connection = new PaseoConnection({
      createClient: () => {
        const client = new FakeClient();
        clients.push(client);
        return client;
      },
      restartBackoffMs: { base: 30, max: 30 },
    });
    connection.start();
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(connection.lastError).toBeNull();
    clients[0]!.authFailureReason = "incorrect_password";
    clients[0]!.status({ status: "disconnected", reason: "Incorrect password" });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(connection.lastError).toContain("incorrect_password");
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(connection.lastError).toBeNull();
    await connection.stop();
  });
});

describe("PaseoConnection unreachable daemon", () => {
  it.each(["connect ECONNREFUSED 10.0.0.5:6767", "connect EHOSTUNREACH 10.0.0.5:6767", "getaddrinfo ENOTFOUND laptop.local"])("reports %s as unreachable, never keeps the raw text and keeps trying", async (reason) => {
    const client = new FakeClient();
    const connection = new PaseoConnection({ createClient: () => client, restartBackoffMs: { base: 1, max: 2 } });
    connection.start();
    await new Promise((resolve) => setTimeout(resolve, 5));
    client.status({ status: "disconnected", reason });
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(connection.connected).toBe(false);
    expect(connection.lastErrorCode).toBe("unreachable");
    expect(connection.lastError).toBe("unreachable");
    expect(JSON.stringify([connection.lastError, connection.lastErrorCode])).not.toContain("10.0.0.5");
    client.status({ status: "connected" });
    expect(connection.lastErrorCode).toBeNull();
    await connection.stop();
  });

  it("leaves another disconnect reason without a failure code", async () => {
    const client = new FakeClient();
    const connection = new PaseoConnection({ createClient: () => client, restartBackoffMs: { base: 1, max: 2 } });
    connection.start();
    await new Promise((resolve) => setTimeout(resolve, 5));
    client.status({ status: "disconnected", reason: "lost" });
    expect(connection.lastErrorCode).toBeNull();
    await connection.stop();
  });
});

describe("PaseoConnection.agentContext", () => {
  it("never takes a notice or a message of ours for the first prompt of the person, and does not fall back to the tail", async () => {
    const client = new FakeClient() as FakeClient & { fetchAgentTimeline?: PaseoClientPort["fetchAgentTimeline"]; sendAgentMessage?: PaseoClientPort["sendAgentMessage"] };
    const pages: Record<string, Array<{ item: { type: string; text?: string; name?: string; detail?: { type: string; command?: string } } }>> = {
      after: [
        { item: { type: "user_message", text: "already approved omb secrets: OTHER" } },
        { item: { type: "user_message", text: "already approved omb secrets: API_KEY\n\n𝗯𝘆 𝗢𝗠𝗕" } },
        { item: { type: "user_message", text: "something we sent" } },
        { item: { type: "user_message", text: "Clean the build folder" } },
      ],
      tail: [{ item: { type: "tool_call", name: "Bash", detail: { type: "shell", command: "ls build" } } }],
    };
    client.fetchAgentTimeline = async (_id, options) => ({ entries: pages[options?.direction ?? "tail"]! });
    client.sendAgentMessage = async () => {};
    const { connection } = await connected(client);
    await connection.sendMessage("a1", "something we sent");
    expect(await connection.agentContext("a1")).toEqual({ firstPrompt: "Clean the build folder", recent: ["Bash: ls build"] });
    pages.after = [{ item: { type: "user_message", text: "already approved omb secrets: API_KEY" } }];
    pages.tail = [{ item: { type: "user_message", text: "Clean the build folder" } }];
    expect(await connection.agentContext("a1")).toEqual({ recent: [] });
    await connection.stop();
  });

  it("never takes an earlier approval notice for the person's first words", async () => {
    const client = new FakeClient() as FakeClient & { fetchAgentTimeline?: PaseoClientPort["fetchAgentTimeline"] };
    const pages: Record<string, Array<{ item: { type: string; text?: string } }>> = {
      after: [
        { item: { type: "user_message", text: "already approved ak secrets: SOME_REF" } },
        { item: { type: "user_message", text: "Clean the build folder" } },
      ],
      tail: [],
    };
    client.fetchAgentTimeline = async (_id, options) => ({ entries: pages[options?.direction ?? "tail"]! });
    const { connection } = await connected(client);
    expect(await connection.agentContext("a1")).toEqual({ firstPrompt: "Clean the build folder", recent: [] });
    pages.after = [{ item: { type: "user_message", text: "already approved ak secrets: SOME_REF" } }];
    expect(await connection.agentContext("a1")).toEqual({ recent: [] });
    await connection.stop();
  });

  describe("inspectPath", () => {
    const withInspect = () => new FakeClient() as FakeClient & { inspectPath?: PaseoClientPort["inspectPath"] };
    it("returns what the daemon answers for the path of the agent's directory", async () => {
      const client = withInspect();
      const calls: Array<[string, string]> = [];
      client.inspectPath = async (cwd, path) => {
        calls.push([cwd, path]);
        return { exists: true, kind: "symlink", size: 9, error: null };
      };
      const { connection } = await connected(client);
      expect(await connection.inspectPath("/work", "link.txt")).toEqual({ exists: true, kind: "symlink", size: 9, error: null });
      expect(calls).toEqual([["/work", "link.txt"]]);
      await connection.stop();
    });

    it("rejects when the daemon is not connected", async () => {
      const connection = new PaseoConnection({ createClient: () => new FakeClient() });
      await expect(connection.inspectPath("/work", "a")).rejects.toThrow("not connected");
    });

    it("rejects when the client does not know the request", async () => {
      const { connection } = await connected(new FakeClient());
      await expect(connection.inspectPath("/work", "a")).rejects.toThrow("cannot inspect a path");
      await connection.stop();
    });

    it("rejects when the daemon does not answer in time, even if the client keeps waiting", async () => {
      const client = withInspect();
      client.inspectPath = () => new Promise(() => {});
      const { connection } = await connected(client, { inspectTimeoutMs: 20 });
      await expect(connection.inspectPath("/work", "a")).rejects.toThrow("did not answer");
      await connection.stop();
    });

    it("passes the failure of a daemon that does not know the request", async () => {
      const client = withInspect();
      client.inspectPath = async () => {
        throw new Error("Message validation failed");
      };
      const { connection } = await connected(client);
      await expect(connection.inspectPath("/work", "a")).rejects.toThrow("Message validation failed");
      await connection.stop();
    });
  });
});

describe("PaseoConnection checkReadonlyGit", () => {
  const withCheck = () => new FakeClient() as FakeClient & { checkReadonlyGit?: PaseoClientPort["checkReadonlyGit"] };

  it("asks the daemon about the agent's directory and returns its answer", async () => {
    const client = withCheck();
    const calls: unknown[] = [];
    client.checkReadonlyGit = async (cwd, options) => {
      calls.push([cwd, options]);
      return { cwd, safe: false, reason: "core.pager is set", requestId: "q1" };
    };
    const { connection } = await connected(client);
    expect(await connection.checkReadonlyGit("/work", { requestId: "q1" })).toEqual({ cwd: "/work", safe: false, reason: "core.pager is set", requestId: "q1" });
    expect(calls).toEqual([["/work", { requestId: "q1", timeout: 2_000 }]]);
    await connection.stop();
  });

  it("rejects when the daemon is not connected or the client does not know the request", async () => {
    await expect(new PaseoConnection({ createClient: () => new FakeClient() }).checkReadonlyGit("/work")).rejects.toThrow("not connected");
    const { connection } = await connected(new FakeClient());
    await expect(connection.checkReadonlyGit("/work")).rejects.toThrow("cannot check a git directory");
    await connection.stop();
  });

  it("rejects when the daemon does not answer in time, even if the client keeps waiting", async () => {
    const client = withCheck();
    client.checkReadonlyGit = () => new Promise(() => {});
    const { connection } = await connected(client, { inspectTimeoutMs: 20 });
    await expect(connection.checkReadonlyGit("/work")).rejects.toThrow("did not answer");
    await connection.stop();
  });

  it("passes the failure of a daemon that does not know the request", async () => {
    const client = withCheck();
    client.checkReadonlyGit = async () => {
      throw new Error("Message validation failed");
    };
    const { connection } = await connected(client);
    await expect(connection.checkReadonlyGit("/work")).rejects.toThrow("Message validation failed");
    await connection.stop();
  });
});

describe("PaseoConnection messages and agents", () => {
  class MessagingClient extends FakeClient {
    sent: Array<{ agentId: string; text: string; options: unknown }> = [];
    userMessages: string[] = [];
    async sendAgentMessage(agentId: string, text: string, options?: unknown) {
      this.sent.push({ agentId, text, options });
    }
    async fetchAgentTimeline() {
      return { entries: this.userMessages.map((text) => ({ item: { type: "user_message", text } })) };
    }
  }

  it("keeps sendMessage unchanged and marks texts sent with a message id as its own", async () => {
    const client = new MessagingClient();
    const { connection } = await connected(client);
    await connection.sendMessage("a1", "plain note");
    await connection.sendAgentMessageAsUser("a1", "pr was merged", { messageId: "c1:abc" });
    expect(client.sent).toEqual([
      { agentId: "a1", text: "plain note", options: undefined },
      { agentId: "a1", text: "pr was merged", options: { messageId: "c1:abc", activeTurnBehavior: "steer" } },
    ]);
    client.userMessages = ["plain note", "pr was merged", "what the person typed"];
    expect((await connection.agentContext("a1")).firstPrompt).toBe("what the person typed");
    await connection.stop();
  });

  it("never takes the brief of an agent it created for the first prompt of the person", async () => {
    const client = new MessagingClient();
    Object.assign(client, { createAgent: async () => ({ id: "n1" }) });
    const { connection } = await connected(client);
    await connection.createAgent({ provider: "claude", cwd: "/w", initialPrompt: "fix the CI of PR 42", labels: {}, idempotencyKey: "k" });
    client.userMessages = ["fix the CI of PR 42"];
    expect((await connection.agentContext("n1")).firstPrompt).toBeUndefined();
    await connection.stop();
  });

  it("refuses the new calls while the daemon is not connected", async () => {
    const connection = new PaseoConnection({ createClient: () => new MessagingClient() });
    await expect(connection.sendAgentMessageAsUser("a1", "x", { messageId: "m" })).rejects.toThrow("not connected");
    await expect(connection.setAgentLabels("a1", {})).rejects.toThrow("not connected");
    await expect(connection.timelineTail("a1", 5)).rejects.toThrow("not connected");
    await expect(connection.createAgent({ provider: "claude", cwd: "/w", initialPrompt: "x", labels: {}, idempotencyKey: "k" })).rejects.toThrow("not connected");
  });

  it("projects the tail of a timeline and passes labels and creation to the client", async () => {
    const calls: unknown[] = [];
    const client = new MessagingClient();
    client.fetchAgentTimeline = (async (_id: string, options: unknown) => {
      calls.push(options);
      return { entries: [{ item: { type: "tool_call", name: "Bash", detail: { type: "shell", command: "gh pr create", output: "u", exitCode: 0 } } }, { item: { type: "assistant_message", text: "ok" } }] };
    }) as never;
    Object.assign(client, {
      updateAgent: async (agentId: string, updates: unknown) => { calls.push(["update", agentId, updates]); },
      createAgent: async (options: unknown) => { calls.push(["create", options]); return { id: "n1" }; },
    });
    const { connection } = await connected(client);
    expect(await connection.timelineTail("a1", 7)).toEqual([
      { type: "tool_call", name: "Bash", detail: { type: "shell", command: "gh pr create", output: "u", exitCode: 0 } },
      { type: "assistant_message" },
    ]);
    await connection.setAgentLabels("a1", { k: "v" });
    const options = { provider: "claude", cwd: "/w", initialPrompt: "x", labels: { a: "b" }, idempotencyKey: "k" };
    expect(await connection.createAgent(options)).toEqual({ id: "n1" });
    expect(calls).toEqual([{ direction: "tail", limit: 7, projection: "projected" }, ["update", "a1", { labels: { k: "v" } }], ["create", options]]);
    await connection.stop();
  });
});
