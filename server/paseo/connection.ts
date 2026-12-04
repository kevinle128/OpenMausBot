import { EventEmitter } from "node:events";
import type { PaseoAgent, PaseoAgentPermissionResponse } from "@getpaseo/client";
import type {
  AgentAttentionRequiredNotification,
  ConnectionState,
  FetchAgentsEntry,
} from "@getpaseo/client/internal/daemon-client";

export type PaseoPermissionRequest = PaseoAgent["pendingPermissions"][number];

export interface PaseoPermissionRequested {
  agentId: string;
  request: PaseoPermissionRequest;
  agent: PaseoAgent;
}

export interface PaseoPermissionResolved {
  agentId: string;
  requestId: string;
}

export interface PaseoConnectionEvents {
  connected: [];
  disconnected: [reason: string | undefined];
  agentUpdate: [agent: PaseoAgent];
  agentRemoved: [agentId: string];
  permissionRequested: [event: PaseoPermissionRequested];
  permissionResolved: [event: PaseoPermissionResolved];
  /** Every permission pending after a snapshot of the agents; `complete` is false while later pages are not watched. */
  permissionsSynced: [event: { pending: Array<{ agentId: string; requestId: string }>; complete: boolean }];
  attentionRequired: [notification: AgentAttentionRequiredNotification];
}

type AgentUpdateMessage = {
  type: string;
  payload?: { kind?: string; agent?: PaseoAgent; agentId?: string };
};

interface AgentSubscriptionObserver {
  snapshot(snapshot: { entries: FetchAgentsEntry[]; pageInfo: { hasMore: boolean } }): void;
  update(message: AgentUpdateMessage): void;
  error?(error: unknown): void;
}

/** The part of DaemonClient this module uses, so a test can stand in for the daemon. */
export interface PaseoClientPort {
  readonly authFailureReason: string | null;
  connect(): Promise<void>;
  close(): Promise<void>;
  subscribeConnectionStatus(listener: (status: ConnectionState) => void): () => void;
  observeAgents(options: { scope: "active"; includeBackground: boolean }): {
    ready: Promise<unknown>;
    subscribe(observer: AgentSubscriptionObserver): () => void;
    release(): Promise<void>;
  };
  /** The daemon's own id, known after the first connect. */
  getLastServerInfoMessage?(): { serverId: string } | null;
  onAgentAttentionRequired(handler: (notification: AgentAttentionRequiredNotification) => void): () => void;
  respondToPermission(agentId: string, requestId: string, response: PaseoPermissionResponse): Promise<void>;
  /** Absent from a client that predates the daemon request `fs.path.inspect.request`. */
  inspectPath?(cwd: string, path: string, options?: { timeout?: number }): Promise<PaseoPathInspection>;
  /** Absent from a client that predates the daemon request `git.readonly.check.request`. */
  checkReadonlyGit?(cwd: string, options?: { requestId?: string; timeout?: number }): Promise<PaseoReadonlyGitCheck>;
  /** Tests that do not need them leave these out. */
  sendAgentMessage?(agentId: string, text: string, options?: { messageId?: string; activeTurnBehavior?: "steer" | "interrupt" }): Promise<unknown>;
  updateAgent?(agentId: string, updates: { name?: string; labels?: Record<string, string> }): Promise<void>;
  createAgent?(options: PaseoCreateAgentOptions): Promise<PaseoAgent>;
  /** One page of the workspaces the daemon lists. */
  fetchWorkspaces?(options?: { includeBackground?: boolean }): Promise<{ entries: PaseoWorkspace[]; pageInfo: { hasMore: boolean } }>;
  findWorkspace?(workspaceId: string): Promise<PaseoWorkspace | null>;
  createWorkspace?(input: PaseoCreateWorkspaceInput): Promise<{ workspace: PaseoWorkspace | null; error?: string | null }>;
  fetchAgent?(agentId: string): Promise<{ agent: PaseoAgent } | null>;
  waitForFinish?(agentId: string, timeoutMs?: number): Promise<PaseoFinish>;
  getAgentSkillsStatus?(): Promise<{ available: string[]; installed: string[] }>;
  fetchAgentTimeline?(agentId: string, options?: { direction?: "tail" | "after"; limit?: number; projection?: "projected" }): Promise<{
    entries: Array<{ item: { type: string; text?: unknown; name?: unknown; status?: unknown; detail?: { type?: string; command?: unknown; filePath?: unknown; [field: string]: unknown } } }>;
  }>;
}

export type PaseoPermissionResponse = PaseoAgentPermissionResponse;

/** A workspace as the daemon lists it: the fields OpenMausBot reads. */
export interface PaseoWorkspace {
  id: string;
  name: string;
  projectDisplayName?: string;
  projectRootPath: string;
  workspaceDirectory?: string;
  workspaceKind: string;
  background?: boolean;
}

/** An existing local directory, or a new Paseo-managed worktree cut from a repository. */
export type PaseoCreateWorkspaceInput = {
  title?: string;
  idempotencyKey?: string;
  source: { kind: "directory"; path: string } | { kind: "worktree"; cwd: string; branchName?: string; baseBranch?: string };
};

/** How a wait for an agent ended; `lastMessage` is what the agent wrote last and is untrusted data. */
export interface PaseoFinish {
  status: "idle" | "error" | "permission" | "timeout";
  error: string | null;
  lastMessage: string | null;
}

/** What a new agent needs. The daemon returns the same agent for a repeated `idempotencyKey`. */
export interface PaseoCreateAgentOptions {
  title?: string;
  provider: string;
  cwd: string;
  workspaceId?: string;
  model?: string;
  initialPrompt: string;
  labels: Record<string, string>;
  idempotencyKey: string;
}

/** One projected timeline item. `detail` is untrusted data: a shell call carries `command`, `output` and `exitCode`. */
export interface PaseoTimelineItem { type: string; name?: unknown; /** A tool call: running, completed, failed or canceled. */ status?: unknown; detail?: Record<string, unknown> }

/** What the daemon reports about a path on its machine, from `lstat` on the path itself: a link is a `symlink`, never its target. */
export interface PaseoPathInspection {
  exists: boolean;
  kind: "file" | "directory" | "symlink" | "other" | null;
  size: number | null;
  error: string | null;
}

/** What the daemon says about running git reads in a directory on its machine: `safe` is true only when no git setting or hook there
 * would make a read run another program; `reason` says why not. */
export interface PaseoReadonlyGitCheck {
  cwd: string;
  safe: boolean;
  reason: string | null;
  requestId: string;
}

export interface PaseoConnectionOptions {
  /** Builds a fresh client for each attempt; the caller owns the address and the password. */
  createClient: () => PaseoClientPort;
  /** Wait before the next fresh client after the daemon refused this one. */
  restartBackoffMs?: { base: number; max: number };
  log?: (message: string) => void;
  /** Replaced by tests. */
  now?: () => number;
  /** How long a path inspection waits for the daemon. */
  inspectTimeoutMs?: number;
}

export const INSPECT_PATH_TIMEOUT_MS = 2_000;

/** How long a request we answered stays muted if the daemon still lists it: a later agent update can carry it again
 * before the daemon has dropped it, and reporting it would open a second card for an answered request. */
export const RESPONDED_TTL_MS = 60_000;

/** The start of every message OpenMausBot sends an agent about a Vault secret approval. It is never the person's own request. */
export const SECRETS_APPROVAL_NOTICE_PREFIX = "already approved omb secrets:";
/** Notices written by earlier versions stay in agent timelines. */
const LEGACY_APPROVAL_NOTICE_PREFIX = "already approved ak secrets:";
const APPROVAL_NOTICE_PREFIXES = [SECRETS_APPROVAL_NOTICE_PREFIX, LEGACY_APPROVAL_NOTICE_PREFIX];

export class PaseoConnection extends EventEmitter<PaseoConnectionEvents> {
  private readonly options: PaseoConnectionOptions;
  private client: PaseoClientPort | null = null;
  private stopped = true;
  private loop: Promise<void> | null = null;
  private wake: (() => void) | null = null;
  private endSession: (() => void) | null = null;
  private readonly pending = new Map<string, Map<string, PaseoPermissionRequest>>();
  /** The messages this process sent to agents, so they are never mistaken for the person's words. */
  private readonly sentByUs = new Set<string>();
  /** `agentId/requestId` of every request we answered, with the time the mute ends. */
  private readonly responded = new Map<string, number>();

  constructor(options: PaseoConnectionOptions) {
    super();
    this.options = options;
  }

  private isUp = false;
  private daemonId: string | null = null;
  private failure: string | null = null;
  private failureKind: FailureCode | null = null;

  /** The daemon's own id, once it has connected; kept across reconnects. */
  get serverId(): string | null {
    return this.daemonId;
  }

  /** Why the last attempt failed; null after a connect. */
  get lastError(): string | null {
    return this.failure;
  }

  /** The fixed code behind `lastError`, without the sentence around it; null after a connect. */
  get lastErrorCode(): FailureCode | null {
    return this.failureKind;
  }

  get connected(): boolean {
    return this.isUp;
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.loop = this.run();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.wake?.();
    this.endSession?.();
    const client = this.client;
    if (client) await client.close().catch(() => {});
    await this.loop;
    this.loop = null;
  }

  async respondToPermission(agentId: string, requestId: string, response: PaseoPermissionResponse): Promise<void> {
    const client = this.client;
    if (!client || !this.isUp) throw new Error("The Paseo daemon is not connected");
    await client.respondToPermission(agentId, requestId, response);
    // The request stays pending until the daemon's own update drops it: that update reports it resolved, and an update
    // that still lists it in the meantime is not a new request.
    this.responded.set(respondedKey(agentId, requestId), this.now() + RESPONDED_TTL_MS);
  }

  /** Sends text to an agent as a user message. The caller sends only to an idle agent: this never interrupts a turn. */
  async sendMessage(agentId: string, text: string): Promise<void> {
    const client = this.client;
    if (!client?.sendAgentMessage || !this.isUp) throw new Error("The Paseo daemon is not connected");
    if (this.sentByUs.size > 500) this.sentByUs.clear();
    this.sentByUs.add(text);
    await client.sendAgentMessage(agentId, text);
  }

  /**
   * Sends text the way the Paseo app sends a typed message, with the app's default
   * send behaviour, `activeTurnBehavior: "steer"`: a running turn gets the text, an idle agent starts a turn. No `sourceAgentId`.
   * The daemon keeps a receipt per message id, so a repeat of the same id and text sends nothing.
   */
  async sendAgentMessageAsUser(agentId: string, text: string, options: { messageId: string }): Promise<void> {
    const client = this.client;
    if (!client?.sendAgentMessage || !this.isUp) throw new Error("The Paseo daemon is not connected");
    this.rememberSent(text);
    await client.sendAgentMessage(agentId, text, { messageId: options.messageId, activeTurnBehavior: "steer" });
  }

  async setAgentLabels(agentId: string, labels: Record<string, string>): Promise<void> {
    const client = this.client;
    if (!client?.updateAgent || !this.isUp) throw new Error("The Paseo daemon is not connected");
    await client.updateAgent(agentId, { labels });
  }

  async createAgent(options: PaseoCreateAgentOptions): Promise<PaseoAgent> {
    const client = this.client;
    if (!client?.createAgent || !this.isUp) throw new Error("The Paseo daemon is not connected");
    // The brief becomes the new agent's first user message; it is ours, not the person's, so the permission guard must not read it as theirs.
    this.rememberSent(options.initialPrompt);
    return client.createAgent(options);
  }

  /** One page of the daemon's workspaces; `more` is true when the daemon holds further pages. */
  async listWorkspaces(): Promise<{ workspaces: PaseoWorkspace[]; more: boolean }> {
    const client = this.up("fetchWorkspaces");
    const page = await client.fetchWorkspaces!();
    return { workspaces: page.entries, more: page.pageInfo.hasMore };
  }

  async findWorkspace(workspaceId: string): Promise<PaseoWorkspace | null> {
    return this.up("findWorkspace").findWorkspace!(workspaceId);
  }

  async createWorkspace(input: PaseoCreateWorkspaceInput): Promise<PaseoWorkspace> {
    const result = await this.up("createWorkspace").createWorkspace!(input);
    if (!result.workspace) throw new Error(result.error || "The Paseo daemon did not create the workspace");
    return result.workspace;
  }

  /** The agent as the daemon holds it now, or null when it does not know the id. */
  async getAgent(agentId: string): Promise<PaseoAgent | null> {
    return (await this.up("fetchAgent").fetchAgent!(agentId))?.agent ?? null;
  }

  /** Waits for the agent's turn to end, at most `timeoutMs`. Rejects early when `signal` aborts. */
  async waitForFinish(agentId: string, timeoutMs: number, signal?: AbortSignal): Promise<PaseoFinish> {
    const client = this.up("waitForFinish");
    if (!signal) return client.waitForFinish!(agentId, timeoutMs);
    if (signal.aborted) throw Object.assign(new Error("The turn ended before the agent finished."), { status: 401 });
    let onAbort: (() => void) | undefined;
    try {
      return await Promise.race([
        client.waitForFinish!(agentId, timeoutMs),
        new Promise<never>((_, reject) => {
          onAbort = () => reject(Object.assign(new Error("The turn ended before the agent finished."), { status: 401 }));
          signal.addEventListener("abort", onAbort, { once: true });
        }),
      ]);
    } finally {
      if (onAbort) signal.removeEventListener("abort", onAbort);
    }
  }

  /** The names of the skills the daemon's host manages, and which of them are installed there. */
  async listSkills(): Promise<{ available: string[]; installed: string[] }> {
    return this.up("getAgentSkillsStatus").getAgentSkillsStatus!();
  }

  /** The live client when it can do `method`; otherwise a plain error. */
  private up(method: keyof PaseoClientPort): PaseoClientPort {
    const client = this.client;
    if (!client || !this.isUp) throw new Error("The Paseo daemon is not connected");
    if (!client[method]) throw new Error(`The Paseo client cannot ${method}`);
    return client;
  }

  /** Keeps the last 500 texts OpenMausBot sent, dropping the oldest first. */
  private rememberSent(text: string): void {
    this.sentByUs.delete(text);
    if (this.sentByUs.size >= 500) this.sentByUs.delete(this.sentByUs.values().next().value as string);
    this.sentByUs.add(text);
  }

  /** The last `limit` timeline items of an agent, projected. */
  async timelineTail(agentId: string, limit: number): Promise<PaseoTimelineItem[]> {
    const client = this.client;
    if (!client?.fetchAgentTimeline || !this.isUp) throw new Error("The Paseo daemon is not connected");
    const page = await client.fetchAgentTimeline(agentId, { direction: "tail", limit, projection: "projected" });
    return page.entries.map(({ item }) => ({ type: item.type, ...(item.name === undefined ? {} : { name: item.name }), ...(item.status === undefined ? {} : { status: item.status }), ...(item.detail ? { detail: item.detail } : {}) }));
  }

  /** The last `limit` timeline items of an agent as the tools show them: `timelineTail` plus what a message says. */
  async recentActivity(agentId: string, limit: number): Promise<Array<PaseoTimelineItem & { text?: string }>> {
    const client = this.up("fetchAgentTimeline");
    const page = await client.fetchAgentTimeline!(agentId, { direction: "tail", limit, projection: "projected" });
    return page.entries.map(({ item }) => ({
      type: item.type, ...(typeof item.text === "string" ? { text: item.text } : {}), ...(item.name === undefined ? {} : { name: item.name }),
      ...(item.status === undefined ? {} : { status: item.status }), ...(item.detail ? { detail: item.detail } : {}),
    }));
  }

  /** What the daemon, on the machine the agent works on, says is at `path` (relative to `cwd`). Rejects when the daemon is not
   * connected, does not know the request, does not answer in time or fails: the caller then takes nothing for granted. */
  async inspectPath(cwd: string, path: string): Promise<PaseoPathInspection> {
    const client = this.client;
    if (!client || !this.isUp) throw new Error("The Paseo daemon is not connected");
    if (!client.inspectPath) throw new Error("The Paseo client cannot inspect a path");
    const timeout = this.options.inspectTimeoutMs ?? INSPECT_PATH_TIMEOUT_MS;
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        client.inspectPath(cwd, path, { timeout }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("The Paseo daemon did not answer a path inspection")), timeout);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** What the daemon, on the machine the agent works on, says about git reads in `cwd`. Rejects when the daemon is not connected, does
   * not know the request, does not answer in time or fails: the caller then takes nothing for granted. */
  async checkReadonlyGit(cwd: string, options: { requestId?: string; timeout?: number } = {}): Promise<PaseoReadonlyGitCheck> {
    const client = this.client;
    if (!client || !this.isUp) throw new Error("The Paseo daemon is not connected");
    if (!client.checkReadonlyGit) throw new Error("The Paseo client cannot check a git directory");
    const timeout = options.timeout ?? this.options.inspectTimeoutMs ?? INSPECT_PATH_TIMEOUT_MS;
    let timer: NodeJS.Timeout | undefined;
    try {
      return await Promise.race([
        client.checkReadonlyGit(cwd, { ...(options.requestId ? { requestId: options.requestId } : {}), timeout }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error("The Paseo daemon did not answer a git check")), timeout);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }

  /** The shell commands among the agent's last tool calls. */
  async recentShellCommands(agentId: string, limit = 40): Promise<string[]> {
    const client = this.client;
    if (!client?.fetchAgentTimeline || !this.isUp) throw new Error("The Paseo daemon is not connected");
    const page = await client.fetchAgentTimeline(agentId, { direction: "tail", limit, projection: "projected" });
    const commands: string[] = [];
    for (const { item } of page.entries) {
      if (item.type === "tool_call" && item.detail?.type === "shell" && typeof item.detail.command === "string") commands.push(item.detail.command);
    }
    return commands;
  }

  /** The first message the person sent the agent and its last tool calls, for the permission guard. Throws when not connected. */
  async agentContext(agentId: string, limit = 40): Promise<{ firstPrompt?: string; recent: string[] }> {
    const client = this.client;
    if (!client?.fetchAgentTimeline || !this.isUp) throw new Error("The Paseo daemon is not connected");
    const tail = await client.fetchAgentTimeline(agentId, { direction: "tail", limit, projection: "projected" });
    const recent: string[] = [];
    for (const { item } of tail.entries) {
      if (item.type !== "tool_call") continue;
      const name = typeof item.name === "string" ? item.name : "tool";
      const detail = item.detail;
      const what = detail?.type === "shell" && typeof detail.command === "string" ? detail.command
        : detail?.type === "read" && typeof detail.filePath === "string" ? detail.filePath
        : "";
      recent.push(what ? `${name}: ${what}` : name);
    }
    // The earliest user message, when the daemon keeps one. A notice from OpenMausBot and any other text it sent is not the person's.
    const ours = (text: string) => APPROVAL_NOTICE_PREFIXES.some((prefix) => text.startsWith(prefix)) || this.sentByUs.has(text);
    const firstPrompt = await client.fetchAgentTimeline(agentId, { direction: "after", limit: 5, projection: "projected" }).then(
      (page) => page.entries.find((entry) => entry.item.type === "user_message" && typeof entry.item.text === "string" && !ours(entry.item.text))?.item.text as string | undefined,
      () => undefined,
    );
    return { ...(firstPrompt ? { firstPrompt } : {}), recent: recent.slice(-6) };
  }

  private fail(client: PaseoClientPort | null): void {
    this.failureKind = failureCode(client);
    this.failure = failureMessage(this.failureKind);
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  private log(message: string): void {
    this.options.log?.(message);
  }

  private async run(): Promise<void> {
    const backoff = this.options.restartBackoffMs ?? { base: 2_000, max: 30_000 };
    let delay = backoff.base;
    while (!this.stopped) {
      let client: PaseoClientPort | null = null;
      try {
        client = this.options.createClient();
        this.client = client;
        const lasted = await this.session(client);
        if (lasted) delay = backoff.base;
      } catch {
        this.fail(client);
        this.log(`paseo bridge: connection failed: ${this.failure}`);
      } finally {
        this.isUp = false;
        this.client = null;
        this.pending.clear();
        this.responded.clear();
        await client?.close().catch(() => {});
      }
      if (this.stopped) break;
      await this.sleep(delay);
      delay = Math.min(delay * 2, backoff.max);
    }
  }

  /** Resolves true once connected and later lost for good; DaemonClient retries transient drops by itself. */
  private async session(client: PaseoClientPort): Promise<boolean> {
    let established = false;
    let finished: (() => void) | null = null;
    const done = new Promise<void>((resolve) => (finished = resolve));
    this.endSession = () => finished?.();
    const detachStatus = client.subscribeConnectionStatus((status) => {
      if (status.status === "connected") {
        this.isUp = true;
        this.failure = null;
        this.failureKind = null;
        this.daemonId = client.getLastServerInfoMessage?.()?.serverId ?? this.daemonId;
        this.log("paseo bridge: connected");
        this.emit("connected");
      } else if (status.status === "disconnected") {
        const wasUp = this.isUp;
        this.isUp = false;
        this.pending.clear();
        if (wasUp) this.emit("disconnected", status.reason);
        if (client.authFailureReason) {
          this.fail(client);
          finished?.();
        } else if (NOBODY_THERE.test(status.reason ?? "")) {
          // The SDK keeps retrying by itself, so the session goes on; only the fixed code is kept, never its text.
          this.failureKind = "unreachable";
          this.failure = failureMessage("unreachable");
        }
      } else if (status.status === "disposed") {
        finished?.();
      }
    });
    const detachAttention = client.onAgentAttentionRequired((notification) => this.emit("attentionRequired", notification));
    try {
      await Promise.race([client.connect(), done]);
      if (this.stopped) return false;
      const subscription = client.observeAgents({ scope: "active", includeBackground: true });
      subscription.subscribe({
        snapshot: ({ entries, pageInfo }) => {
          if (pageInfo.hasMore) this.log("paseo bridge: more agents exist than the first page; later pages are not watched");
          this.pending.clear();
          for (const entry of entries) this.observe(entry.agent);
          this.emit("permissionsSynced", {
            pending: [...this.pending].flatMap(([agentId, requests]) => [...requests.keys()].map((requestId) => ({ agentId, requestId }))),
            complete: !pageInfo.hasMore,
          });
        },
        update: (message) => this.receive(message),
        error: () => this.log("paseo bridge: agent subscription error"),
      });
      await Promise.race([subscription.ready, done]);
      established = this.isUp;
      await done;
      return established;
    } finally {
      detachStatus();
      detachAttention();
      this.endSession = null;
    }
  }

  private receive(message: AgentUpdateMessage): void {
    if (message.type !== "agent_update" || !message.payload) return;
    if (message.payload.kind === "upsert" && message.payload.agent) this.observe(message.payload.agent);
    else if (message.payload.kind === "remove" && message.payload.agentId) {
      const agentId = message.payload.agentId;
      for (const requestId of Array.from(this.pending.get(agentId)?.keys() ?? [])) this.settle(agentId, requestId);
      this.pending.delete(agentId);
      for (const key of Array.from(this.responded.keys())) if (key.startsWith(`${agentId}/`)) this.responded.delete(key);
      this.emit("agentRemoved", agentId);
    }
  }

  private observe(agent: PaseoAgent): void {
    this.emit("agentUpdate", agent);
    const known = this.pending.get(agent.id) ?? new Map<string, PaseoPermissionRequest>();
    const current = new Map(agent.pendingPermissions.map((request) => [request.id, request]));
    for (const requestId of known.keys()) {
      if (!current.has(requestId)) {
        known.delete(requestId);
        this.emit("permissionResolved", { agentId: agent.id, requestId });
      }
    }
    const now = this.now();
    for (const [key, until] of Array.from(this.responded)) {
      const [owner, requestId] = splitRespondedKey(key);
      if (until <= now || (owner === agent.id && !current.has(requestId!))) this.responded.delete(key);
    }
    for (const [requestId, request] of current) {
      if (known.has(requestId) || this.responded.has(respondedKey(agent.id, requestId))) continue;
      known.set(requestId, request);
      this.emit("permissionRequested", { agentId: agent.id, request, agent });
    }
    if (known.size > 0) this.pending.set(agent.id, known);
    else this.pending.delete(agent.id);
  }

  private settle(agentId: string, requestId: string): void {
    const known = this.pending.get(agentId);
    if (!known?.delete(requestId)) return;
    if (known.size === 0) this.pending.delete(agentId);
    this.emit("permissionResolved", { agentId, requestId });
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(done, ms);
      timer.unref?.();
      function done() {
        clearTimeout(timer);
        resolve();
      }
      this.wake = done;
    });
  }
}

const respondedKey = (agentId: string, requestId: string): string => `${agentId}/${requestId}`;
const splitRespondedKey = (key: string): [string, string] => {
  const at = key.indexOf("/");
  return [key.slice(0, at), key.slice(at + 1)];
};

/** What the SDK says in a disconnect reason when nothing answers at the address. */
export const NOBODY_THERE = /\b(ECONNREFUSED|EHOSTUNREACH|ENOTFOUND)\b/;

/** The codes a retry cannot fix: the daemon answered and refused, or the address is not one. `unreachable` may pass by itself. */
export const PERMANENT_FAILURES: ReadonlySet<FailureCode> = new Set(["incorrect_password", "password_required", "auth_refused", "invalid_connection"]);

export type FailureCode = "incorrect_password" | "password_required" | "auth_refused" | "unreachable" | "invalid_connection";

/** Why a client failed, as one fixed code. The SDK's own text can carry the address or the password, so it is never passed on. */
export function failureCode(client: PaseoClientPort | null): FailureCode {
  if (!client) return "invalid_connection";
  const reason = client.authFailureReason;
  if (!reason) return "unreachable";
  return reason === "incorrect_password" || reason === "password_required" ? reason : "auth_refused";
}

function failureMessage(code: FailureCode): string {
  return code === "unreachable" || code === "invalid_connection" ? code : `The daemon refused the connection: ${code}`;
}
