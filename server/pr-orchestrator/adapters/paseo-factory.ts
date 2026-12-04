import type { PaseoConnection } from "../../paseo/connection.ts";
import { DUPLICATE_DAEMON } from "../../paseo/hosts/service.ts";
import { PortUnavailableError, SpawnSkippedError, type AgentRuntimePort, type OwnerResolver } from "../ports.ts";
import type { Owner } from "../types.ts";
import type { AdapterContext, PaseoHostLookup } from "./build.ts";
import { createPaseoRuntime } from "./paseo-runtime.ts";
import { parsePrUrl } from "./pr-url.ts";

/** An owner with this host id matches no host and is left alone. */
const LEGACY_HOST_ID = "local";

type Report = Parameters<AgentRuntimePort["watchCreations"]>[0];
type HostRuntime = ReturnType<typeof createPaseoRuntime>;
interface Running { connection: PaseoConnection; runtime: HostRuntime; unwatch: (() => void) | null }

/**
 * The Paseo runtime over every enabled host, with its owner resolver. Each host gets its own runtime; an owner is served by the
 * host whose daemon id equals `owner.hostId`, and never by another. Hosts that are added, enabled, disabled or removed while it
 * runs are followed. Null while the server has no host list.
 */
export function paseoRuntime(hosts: PaseoHostLookup | null, ctx: AdapterContext): { runtime: AgentRuntimePort; resolvers: OwnerResolver[]; stop(): void } | null {
  if (!hosts) return null;
  const running = new Map<string, Running>();
  const listeners = new Set<Report>();
  const warned = new Set<string>();
  const report: Report = created => { for (const listener of listeners) listener(created); };
  const serverIdOf = (id: string): string | null => hosts.list().find(host => host.id === id)?.serverId ?? hosts.connection(id)?.serverId ?? null;

  /** Hosts that are enabled but refused at the moment: each is started when its connection connects. */
  const awaiting = new Map<string, { connection: PaseoConnection; active: boolean; stop(): void }>();
  const stopAwaiting = (id: string): void => {
    awaiting.get(id)?.stop();
    awaiting.delete(id);
  };
  const stopHost = (id: string): void => {
    stopAwaiting(id);
    const one = running.get(id);
    if (!one) return;
    running.delete(id);
    one.unwatch?.();
    one.runtime.stop();
  };
  const startHost = (id: string): void => {
    const view = hosts.list().find(host => host.id === id && host.enabled);
    const connection = view ? hosts.connection(id) : null;
    if (!connection) return;
    if (view!.status === "error") {
      if (view!.lastError === DUPLICATE_DAEMON) return;
      if (awaiting.get(id)?.connection === connection) return;
      stopAwaiting(id);
      const entry = { connection, active: true, stop: () => { entry.active = false; connection.off("connected", onConnected); } };
      const onConnected = () => { if (entry.active) onAdded(id); };
      connection.on("connected", onConnected);
      awaiting.set(id, entry);
      return;
    }
    if (running.get(id)?.connection === connection) return;
    stopHost(id);
    const runtime = createPaseoRuntime({
      connection, hostId: () => serverIdOf(id), log: ctx.log, now: ctx.now,
      gitlabHosts: () => [new URL(ctx.config().adapters.forge.gitlab.baseUrl).host],
      enabled: () => { const { enabled: on, bindOwners } = ctx.config().adapters.runtime; return on && bindOwners; },
    });
    running.set(id, { connection, runtime, unwatch: listeners.size > 0 ? runtime.watchCreations(report) : null });
  };
  const guarded = (action: (id: string) => void) => (id: string): void => {
    try {
      action(id);
    } catch (error) {
      ctx.log(`pr-orchestrator: could not follow a Paseo host change: ${error instanceof Error ? error.message : String(error)}`);
    }
  };
  const onAdded = guarded(startHost);
  const onRemoved = guarded(stopHost);
  const onStopped = (): void => {
    for (const id of [...running.keys(), ...awaiting.keys()]) onRemoved(id);
  };
  const onStarted = (): void => {
    onStopped();
    for (const host of hosts.list()) onAdded(host.id);
  };
  for (const host of hosts.list()) onAdded(host.id);
  hosts.on("hostAdded", onAdded);
  hosts.on("hostRemoved", onRemoved);
  hosts.on("started", onStarted);
  hosts.on("stopped", onStopped);

  /** The host that serves this owner; null for an owner of the old "local" kind. A host that is not running now is waited for. */
  const hostOf = (owner: Owner): HostRuntime | null => {
    for (const [id, one] of running) if (serverIdOf(id) === owner.hostId) return one.runtime;
    if (owner.hostId === LEGACY_HOST_ID) {
      if (!warned.has(owner.agentId)) {
        warned.add(owner.agentId);
        ctx.log(`pr-orchestrator: agent ${owner.agentId} is bound to the old host "${LEGACY_HOST_ID}", which matches no Paseo host; it gets no messages`);
      }
      return null;
    }
    throw new PortUnavailableError(`the Paseo host ${owner.hostId} is not connected`);
  };

  const resolver: OwnerResolver = {
    name: "paseo-timeline",
    async resolve(pr) {
      if (pr.url === null || !parsePrUrl(pr.url, [new URL(ctx.config().adapters.forge.gitlab.baseUrl).host])) return "next";
      if (running.size === 0 && awaiting.size === 0) throw new PortUnavailableError("no Paseo host is enabled");
      let unavailable: PortUnavailableError | null = null;
      for (const one of running.values()) {
        try {
          const found = await one.runtime.resolver.resolve(pr);
          if (found !== "next") return found;
        } catch (error) {
          if (!(error instanceof PortUnavailableError)) throw error;
          unavailable = error;
        }
      }
      // A host that cannot answer may hold the PR's agent: wait instead of calling the PR ownerless.
      if (unavailable) throw unavailable;
      if (awaiting.size > 0) throw new PortUnavailableError("a Paseo host is not connected");
      return "next";
    },
  };

  const runtime: AgentRuntimePort = {
    runtime: "paseo",
    watchCreations(listener) {
      listeners.add(listener);
      for (const one of running.values()) one.unwatch ??= one.runtime.watchCreations(report);
      return () => {
        listeners.delete(listener);
        if (listeners.size > 0) return;
        for (const one of running.values()) { one.unwatch?.(); one.unwatch = null; }
      };
    },
    async send(owner, message, opts) {
      if (owner.runtime !== "paseo") return "gone";
      return hostOf(owner)?.send(owner, message, opts) ?? "gone";
    },
    async isAlive(owner) {
      if (owner.runtime !== "paseo") return false;
      return hostOf(owner)?.isAlive(owner) ?? false;
    },
    async spawn(req) {
      const wanted = req.hostId;
      if (wanted === LEGACY_HOST_ID) {
        ctx.log(`pr-orchestrator: the replaced owner is bound to the old host "${LEGACY_HOST_ID}", which matches no Paseo host; no new agent is started`);
        throw new SpawnSkippedError("owner is bound to an old host");
      }
      if (wanted !== undefined) {
        for (const [id, one] of running) if (serverIdOf(id) === wanted) return one.runtime.spawn(req);
        throw new PortUnavailableError(`the Paseo host ${wanted} is not connected`);
      }
      const pool = [...running.values()];
      const chosen = pool.find(one => one.connection.connected) ?? pool[0];
      if (!chosen) throw new PortUnavailableError("no Paseo host is enabled");
      return chosen.runtime.spawn(req);
    },
    async label(owner, key, value) {
      await hostOf(owner)?.label(owner, key, value);
    },
  };

  return {
    runtime, resolvers: [resolver],
    stop() {
      hosts.off("hostAdded", onAdded);
      hosts.off("hostRemoved", onRemoved);
      hosts.off("started", onStarted);
      hosts.off("stopped", onStopped);
      for (const id of [...running.keys(), ...awaiting.keys()]) stopHost(id);
      listeners.clear();
    },
  };
}
