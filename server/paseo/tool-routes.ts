// The routes behind the Paseo tools: each acts on the live connection of the one host the call names.
import { createHash, randomUUID } from "node:crypto";
import type { ServerResponse } from "node:http";
import { z } from "zod";
import { redactSecretsInText } from "../../shared/redact.ts";
import type { json } from "../harness/http.ts";
import { clean, recordsText } from "../records-block.ts";
import { PASS } from "../routes/table.ts";
import type { PaseoConnection, PaseoTimelineItem } from "./connection.ts";
import { DISPATCHER_LABEL } from "./dispatcher-wake.ts";
import type { PaseoHosts } from "./hosts/service.ts";

const PREFIX = "/api/internal/paseo/";
const DEFAULT_WAIT_SEC = 60;
const DEFAULT_ACTIVITY_ITEMS = 20;

const text = (max: number) => z.string().trim().min(1).max(max);
const host = text(200);
const agentId = text(200);
/** What a call may carry; any other field, `labels` included, is dropped. */
const schemas = {
  list_hosts: z.object({}),
  list_workspaces: z.object({ host }),
  create_workspace: z.object({ host, isolation: z.enum(["local", "worktree"]), path: text(4_000), title: text(200).optional(), branchName: text(200).optional(), baseBranch: text(200).optional() }),
  create_agent: z.object({ host, title: text(60), provider: text(100), initialPrompt: text(50_000), workspaceId: text(200), skills: z.array(text(100)).max(20).optional() }),
  send_agent_prompt: z.object({ host, agentId, prompt: text(50_000) }),
  get_agent_status: z.object({ host, agentId }),
  get_agent_activity: z.object({ host, agentId, limit: z.number().int().min(1).max(100).optional() }),
  wait_for_agent: z.object({ host, agentId, timeoutSec: z.number().int().min(1).max(300).optional() }),
  list_skills: z.object({ host }),
};
type Action = keyof typeof schemas;

export class PaseoToolError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export interface PaseoToolContext {
  method: string;
  path: string;
  res: ServerResponse;
  json: typeof json;
  /** The body, already refused when it names another bot or conversation than the bearer's. */
  readBody(): Promise<Record<string, unknown>>;
  botId: string;
  threadId: string;
  /** Rechecks that the owning turn's capability is still active before a side effect. */
  requireActive?: () => void;
  /** Aborts when the owning turn stops or the client disconnects. */
  signal?: AbortSignal;
}

export interface PaseoToolDeps {
  hosts: Pick<PaseoHosts, "list" | "connection">;
  /** Whether the bot's Paseo tools switch is on. */
  enabled(botId: string): boolean;
  /** Whether the thread is a direct chat owned by this bot; room threads are refused. */
  directChat?: (botId: string, threadId: string) => boolean;
}

const OFF = "Paseo tools are off for this bot. A person turns them on in the bot's Access settings.";
const DIRECT_ONLY = "Paseo tools are only available in a direct bot conversation.";

export function createPaseoToolRoutes(deps: PaseoToolDeps) {
  function target(name: string): { id: string; label: string; connection: PaseoConnection } {
    const views = deps.hosts.list();
    const exact = views.filter((view) => view.id === name);
    const named = exact.length ? exact : views.filter((view) => view.label.toLowerCase() === name.toLowerCase());
    if (named.length === 0) {
      throw new PaseoToolError(404, `No Paseo host "${clean(name, 80)}". Hosts: ${views.map((view) => `"${clean(view.label, 60)}"`).join(", ") || "none saved"}. Call list_hosts.`);
    }
    if (named.length > 1) throw new PaseoToolError(409, `More than one Paseo host is labelled "${clean(name, 80)}". Use the id from list_hosts.`);
    const view = named[0]!;
    const connection = deps.hosts.connection(view.id);
    if (view.status !== "connected" || !connection?.connected) {
      throw new PaseoToolError(409, `The Paseo host "${clean(view.label, 60)}" is not connected (${view.status}). Try another host or tell the person.`);
    }
    return { id: view.id, label: view.label, connection };
  }

  async function run(action: Action, input: Record<string, unknown>, threadId: string, ctx: Pick<PaseoToolContext, "requireActive" | "signal">): Promise<string> {
    if (action === "list_hosts") {
      return JSON.stringify(deps.hosts.list().map((view) => ({ id: view.id, label: view.label, status: view.status })));
    }
    const { id, label, connection } = target(String(input.host));
    switch (action) {
      case "list_workspaces": {
        const { workspaces, more } = await connection.listWorkspaces();
        return JSON.stringify({
          host: label,
          workspaces: workspaces.map((one) => ({ id: one.id, name: one.name, directory: one.workspaceDirectory ?? one.projectRootPath, kind: one.workspaceKind })),
          ...(more ? { note: "The host has more workspaces than this list holds." } : {}),
        });
      }
      case "create_workspace": {
        const args = input as z.infer<typeof schemas.create_workspace>;
        if (args.isolation === "local" && (args.branchName || args.baseBranch)) throw new PaseoToolError(400, "branchName and baseBranch need isolation worktree.");
        ctx.requireActive?.();
        const workspace = await connection.createWorkspace({
          ...(args.title ? { title: args.title } : {}),
          idempotencyKey: callKey(threadId, id, action, input),
          source: args.isolation === "local"
            ? { kind: "directory", path: args.path }
            : { kind: "worktree", cwd: args.path, ...(args.branchName ? { branchName: args.branchName } : {}), ...(args.baseBranch ? { baseBranch: args.baseBranch } : {}) },
        });
        return JSON.stringify({ host: label, workspaceId: workspace.id, name: workspace.name, directory: workspace.workspaceDirectory ?? workspace.projectRootPath });
      }
      case "create_agent": {
        const args = input as z.infer<typeof schemas.create_agent>;
        const slash = args.provider.indexOf("/");
        const provider = (slash < 0 ? args.provider : args.provider.slice(0, slash)).trim();
        const model = slash < 0 ? "" : args.provider.slice(slash + 1).trim();
        if (!provider || (slash >= 0 && !model)) throw new PaseoToolError(400, "provider must be a name or provider/model.");
        const workspace = await connection.findWorkspace(args.workspaceId);
        if (!workspace) throw new PaseoToolError(404, `The Paseo host "${clean(label, 60)}" has no workspace "${clean(args.workspaceId, 80)}". Call list_workspaces.`);
        const skills = [...new Set(args.skills ?? [])];
        if (skills.length) {
          const status = await connection.listSkills();
          const missing = skills.filter((name) => !status.installed.includes(name));
          if (missing.length) throw new PaseoToolError(400, `Not installed on "${clean(label, 60)}": ${missing.map((name) => clean(name, 60)).join(", ")}. Call list_skills.`);
        }
        ctx.requireActive?.();
        const agent = await connection.createAgent({
          title: args.title,
          provider,
          ...(model ? { model } : {}),
          cwd: workspace.workspaceDirectory ?? workspace.projectRootPath,
          workspaceId: workspace.id,
          initialPrompt: skills.length ? `Use these skills for this task: ${skills.join(", ")}.\n\n${args.initialPrompt}` : args.initialPrompt,
          labels: { [DISPATCHER_LABEL]: threadId },
          idempotencyKey: callKey(threadId, id, action, input),
        });
        return JSON.stringify({ host: label, agentId: agent.id, status: agent.status, workspaceId: agent.workspaceId ?? workspace.id });
      }
      case "send_agent_prompt": {
        const args = input as z.infer<typeof schemas.send_agent_prompt>;
        await known(connection, label, args.agentId, threadId);
        ctx.requireActive?.();
        await connection.sendAgentMessageAsUser(args.agentId, args.prompt, { messageId: randomUUID() });
        return `Sent to agent ${args.agentId} on "${label}".`;
      }
      case "get_agent_status": {
        const agent = await known(connection, label, String((input as { agentId: string }).agentId), threadId);
        return JSON.stringify({
          host: label, agentId: agent.id, title: agent.title ? clean(String(agent.title), 120) : null, status: agent.status, provider: agent.provider, model: agent.model,
          directory: agent.cwd, workspaceId: agent.workspaceId ?? null, waitingForPermission: agent.pendingPermissions.length > 0,
        });
      }
      case "get_agent_activity": {
        const args = input as z.infer<typeof schemas.get_agent_activity>;
        await known(connection, label, args.agentId, threadId);
        const items = await connection.recentActivity(args.agentId, args.limit ?? DEFAULT_ACTIVITY_ITEMS);
        return recordsText(`agent ${args.agentId} on a Paseo host, its own activity written by another program`, items.map(activityLine).join("\n") || "(nothing yet)", 20_000);
      }
      case "wait_for_agent": {
        const args = input as z.infer<typeof schemas.wait_for_agent>;
        await known(connection, label, args.agentId, threadId);
        ctx.requireActive?.();
        const done = await connection.waitForFinish(args.agentId, (args.timeoutSec ?? DEFAULT_WAIT_SEC) * 1_000, ctx.signal);
        const head = `Agent ${args.agentId} on "${label}": ${done.status}${done.error ? `. Error: ${clean(redactSecretsInText(done.error), 300)}` : ""}.`;
        return done.lastMessage ? `${head}\n${recordsText(`the last message of agent ${args.agentId}, written by another program`, redactSecretsInText(done.lastMessage), 4_000)}` : head;
      }
      case "list_skills": {
        const { available, installed } = await connection.listSkills();
        return JSON.stringify({ host: label, skills: available.map((name) => ({ name, installed: installed.includes(name) })) });
      }
    }
  }

  return {
    async internal(ctx: PaseoToolContext): Promise<typeof PASS | void> {
      if (ctx.method !== "POST" || !ctx.path.startsWith(PREFIX)) return PASS;
      const action = ctx.path.slice(PREFIX.length);
      if (!Object.hasOwn(schemas, action)) return PASS;
      if (!deps.enabled(ctx.botId)) return void ctx.json(ctx.res, 403, { error: OFF });
      if (deps.directChat && !deps.directChat(ctx.botId, ctx.threadId)) return void ctx.json(ctx.res, 403, { error: DIRECT_ONLY });
      const body = await ctx.readBody();
      // The switch can be turned off while the body is read; the call acts only if it is still on.
      if (!deps.enabled(ctx.botId)) return void ctx.json(ctx.res, 403, { error: OFF });
      const parsed = schemas[action as Action].safeParse(body);
      if (!parsed.success) return void ctx.json(ctx.res, 400, { error: "Those arguments don't match the tool's fields." });
      try {
        ctx.json(ctx.res, 200, { text: await run(action as Action, parsed.data as Record<string, unknown>, ctx.threadId, ctx) });
      } catch (error) {
        if (error instanceof PaseoToolError) return void ctx.json(ctx.res, error.status, { error: error.message });
        if (error instanceof Error && typeof (error as { status?: unknown }).status === "number") {
          return void ctx.json(ctx.res, (error as { status: number }).status, { error: error.message });
        }
        if (ctx.signal?.aborted) {
          if (!ctx.res.writableEnded) ctx.json(ctx.res, 499, { error: "cancelled" });
          return;
        }
        const reason = clean(redactSecretsInText(error instanceof Error ? error.message : String(error)), 300);
        ctx.json(ctx.res, 502, { error: `The Paseo host did not do that: ${reason}` });
      }
    },
  };
}

/** The same call from the same conversation names the same daemon request, so a retry makes nothing twice. */
function callKey(threadId: string, hostId: string, action: string, input: Record<string, unknown>): string {
  return `omb-${createHash("sha256").update(JSON.stringify([threadId, hostId, action, input])).digest("hex").slice(0, 32)}`;
}

/** The agent, when this thread created it: a bot steers and reads only its own agents, never another thread's or one it did not start. */
async function known(connection: PaseoConnection, label: string, id: string, threadId: string) {
  const agent = await connection.getAgent(id);
  if (!agent) throw new PaseoToolError(404, `The Paseo host "${clean(label, 60)}" has no agent "${clean(id, 80)}".`);
  if (agent.labels?.[DISPATCHER_LABEL] !== threadId) throw new PaseoToolError(403, "That is not an agent of this thread.");
  return agent;
}

function activityLine(item: PaseoTimelineItem & { text?: string }): string {
  const detail = item.detail ?? {};
  const what = typeof detail.command === "string" ? detail.command : typeof detail.filePath === "string" ? detail.filePath : item.text ?? "";
  const head = [item.type, typeof item.name === "string" ? clean(redactSecretsInText(item.name), 120) : "", typeof item.status === "string" ? `(${item.status})` : ""].filter(Boolean).join(" ");
  // A command line or a message can carry a key; it is scrubbed before the cut so no half of one is left.
  return what ? `${head}: ${clean(redactSecretsInText(what), 300)}` : head;
}
