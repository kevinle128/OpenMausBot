import { PaseoConnection, type PaseoClientPort, type PaseoCreateAgentOptions, type PaseoCreateWorkspaceInput, type PaseoFinish, type PaseoWorkspace } from "../connection.ts";

type Status = Parameters<Parameters<PaseoClientPort["subscribeConnectionStatus"]>[0]>[0];
type Observer = Parameters<ReturnType<PaseoClientPort["observeAgents"]>["subscribe"]>[0];
type Timeline = NonNullable<Awaited<ReturnType<NonNullable<PaseoClientPort["fetchAgentTimeline"]>>>["entries"]>[number]["item"];

export interface SentMessage { agentId: string; text: string; options: Record<string, unknown> | undefined }

/** A scripted Paseo daemon: it records every call and answers from what a test sets. No call leaves the process. */
export class FakePaseoClient implements PaseoClientPort {
  authFailureReason: string | null = null;
  observer: Observer | null = null;
  sent: SentMessage[] = [];
  created: PaseoCreateAgentOptions[] = [];
  labelled: Array<{ agentId: string; labels: Record<string, string> }> = [];
  timelines: Record<string, Timeline[]> = {};
  /** Makes the next sendAgentMessage fail with this error. */
  sendError: Error | null = null;
  /** The daemon takes the next message, then the connection breaks before the answer arrives. */
  failAfterAccept = false;
  /** How many times the daemon was asked for a timeline. */
  timelineReads = 0;
  /** The workspaces the daemon lists, and the ones created through it. */
  workspaces: PaseoWorkspace[] = [];
  createdWorkspaces: PaseoCreateWorkspaceInput[] = [];
  /** How a wait for an agent ends, by agent id; an agent not named here finishes with no message. */
  finishes: Record<string, PaseoFinish> = {};
  waits: Array<{ agentId: string; timeoutMs: number | undefined }> = [];
  skillStatus = { available: [] as string[], installed: [] as string[] };
  /** Every agent the daemon knows: listed, updated or created. */
  private readonly known = new Map<string, Record<string, unknown>>();
  /** A message id that the daemon already holds, as its receipts do: the same text again does nothing, other text is refused. */
  repeats = 0;
  private readonly receipts = new Map<string, string>();
  /** The agent that createAgent returns, by idempotency key. */
  private readonly made = new Map<string, unknown>();
  private listener: ((status: Status) => void) | null = null;

  async connect() { this.listener?.({ status: "connected" }); }
  async close() {}
  subscribeConnectionStatus(listener: (status: Status) => void) { this.listener = listener; return () => {}; }
  /** The connection status the SDK reports to its subscriber. */
  status(next: Status) { this.listener?.(next); }
  observeAgents() {
    return { ready: Promise.resolve({}), subscribe: (observer: Observer) => { this.observer = observer; return () => {}; }, release: async () => {} };
  }
  onAgentAttentionRequired() { return () => {}; }
  async respondToPermission() {}
  async sendAgentMessage(agentId: string, text: string, options?: Record<string, unknown>) {
    if (this.sendError) throw this.sendError;
    const messageId = typeof options?.messageId === "string" ? options.messageId : null;
    if (messageId !== null) {
      const held = this.receipts.get(`${agentId}/${messageId}`);
      if (held !== undefined) {
        if (held !== text) throw new Error("agent_request_key_conflict");
        this.repeats += 1;
        return;
      }
      this.receipts.set(`${agentId}/${messageId}`, text);
    }
    this.sent.push({ agentId, text, options });
    if (this.failAfterAccept) {
      this.failAfterAccept = false;
      throw new Error("socket reset");
    }
  }
  async updateAgent(agentId: string, updates: { labels?: Record<string, string> }) { this.labelled.push({ agentId, labels: updates.labels ?? {} }); }
  async createAgent(options: PaseoCreateAgentOptions) {
    this.created.push(options);
    if (!this.made.has(options.idempotencyKey)) {
      this.made.set(options.idempotencyKey, { id: `new-${this.made.size + 1}`, provider: options.provider, model: options.model ?? "default", cwd: options.cwd, workspaceId: options.workspaceId ?? "ws-new", status: "running", labels: options.labels, archivedAt: null, pendingPermissions: [] });
    }
    const agent = this.made.get(options.idempotencyKey) as Record<string, unknown>;
    this.known.set(agent.id as string, agent);
    return agent as never;
  }
  async fetchWorkspaces() { return { entries: this.workspaces, pageInfo: { hasMore: false } }; }
  async findWorkspace(workspaceId: string) { return this.workspaces.find(workspace => workspace.id === workspaceId) ?? null; }
  async createWorkspace(input: PaseoCreateWorkspaceInput) {
    this.createdWorkspaces.push(input);
    const workspace: PaseoWorkspace = { id: `wks_${this.createdWorkspaces.length}`, name: input.title ?? "workspace", projectRootPath: input.source.kind === "directory" ? input.source.path : input.source.cwd, workspaceKind: input.source.kind };
    this.workspaces.push(workspace);
    return { workspace };
  }
  async fetchAgent(agentId: string) { const agent = this.known.get(agentId); return agent ? { agent: agent as never } : null; }
  async waitForFinish(agentId: string, timeoutMs?: number): Promise<PaseoFinish> {
    this.waits.push({ agentId, timeoutMs });
    return this.finishes[agentId] ?? { status: "idle", error: null, lastMessage: null };
  }
  async getAgentSkillsStatus() { return this.skillStatus; }
  async fetchAgentTimeline(agentId: string) {
    this.timelineReads += 1;
    return { entries: (this.timelines[agentId] ?? []).map(item => ({ item })) }; }

  /** The daemon lists these agents (a complete snapshot). */
  snapshot(agents: Array<Record<string, unknown>>) {
    const full: Array<Record<string, unknown>> = agents.map(agent => ({ pendingPermissions: [], labels: {}, archivedAt: null, ...agent }));
    for (const agent of full) this.known.set(agent.id as string, agent);
    this.observer?.snapshot({ entries: full.map(agent => ({ agent })) as never, pageInfo: { hasMore: false } });
  }
  update(agent: Record<string, unknown>) {
    const full: Record<string, unknown> = { pendingPermissions: [], labels: {}, archivedAt: null, ...agent };
    this.known.set(full.id as string, full);
    this.observer?.update({ type: "agent_update", payload: { kind: "upsert", agent: full as never } });
  }
  remove(agentId: string) { this.known.delete(agentId); this.observer?.update({ type: "agent_update", payload: { kind: "remove", agentId } }); }
  lose() { this.listener?.({ status: "disconnected", reason: "lost" }); }
  regain() { this.listener?.({ status: "connected" }); }
}

/** A started connection over a fake daemon. */
export async function connectedFake(client = new FakePaseoClient()): Promise<{ client: FakePaseoClient; connection: PaseoConnection }> {
  const connection = new PaseoConnection({ createClient: () => client, restartBackoffMs: { base: 1, max: 2 } });
  connection.start();
  await new Promise(resolve => setTimeout(resolve, 5));
  return { client, connection };
}

export const agentSnapshot = (id: string, over: Record<string, unknown> = {}) =>
  ({ id, provider: "claude", model: "opus", cwd: `/work/${id}`, workspaceId: `ws-${id}`, status: "idle", updatedAt: new Date().toISOString(), ...over });
