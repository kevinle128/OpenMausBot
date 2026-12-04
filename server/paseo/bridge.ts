import { createApprovalNotifier } from "./approval-notice.ts";
import type { PaseoConnection } from "./connection.ts";
import { startDispatcherWake, type DispatcherWakeDeps } from "./dispatcher-wake.ts";
import { startPaseoGatekeeper, type PaseoGatekeeperDeps } from "./gatekeeper.ts";
import { createLiveAgents } from "./live-agents.ts";
import type { PaseoHosts } from "./hosts/service.ts";
import type { SecretsService } from "../secrets/service.ts";
import { HOST_REMOVED } from "../../shared/paseo-host-card.ts";

export type PaseoBridgeWiring = Omit<PaseoGatekeeperDeps, "connection" | "host" | "log" | "agentContext"> & {
  /** With this, a Paseo agent a Dispatcher bot created wakes that bot's thread when it finishes or fails. */
  dispatcher?: Pick<DispatcherWakeDeps, "store" | "wake">;
  /** With this, the agents the daemons list name a secret request on its card, and an approved request is told to its agent. */
  secrets?: Pick<SecretsService, "attach">;
};

export interface PaseoBridge {
  /** The first enabled host when the bridge started: the PR orchestrator still uses this one host. Null when none was enabled. */
  connection: PaseoConnection | null;
  /** Stops every host's gatekeeper and the Dispatcher wake. The hosts service owns the connections and closes them. */
  stop(): Promise<void>;
}

type HostPorts = Pick<PaseoHosts, "list" | "connection" | "on" | "off">;

/**
 * Wires the permission gatekeeper and the secret notices to every enabled host, each with its own live agents, notifier and
 * gatekeeper, and follows the hosts as they are added, enabled, disabled and removed. Removing or disabling a host closes its
 * open cards. The Dispatcher wake listens on every enabled host and follows the hosts the same way.
 */
export function startPaseoBridge(hosts: HostPorts, wiring?: PaseoBridgeWiring): PaseoBridge {
  const log = (message: string) => console.log(message);
  const primary = hosts.list().find((host) => host.enabled);
  const connection = primary ? hosts.connection(primary.id) : null;
  const stops: Array<() => void> = [];
  if (wiring) {
    const { dispatcher, secrets, ...gatekeeper } = wiring;
    const running = new Map<string, { connection: PaseoConnection; agents: ReturnType<typeof createLiveAgents>; notifier: ReturnType<typeof createApprovalNotifier>; stopGatekeeper(closeCardsAs?: string): void }>();
    const labelOf = (id: string) => () => hosts.list().find((host) => host.id === id)?.label ?? id;

    /** Enabled hosts the daemon refuses at the moment: each is attached when its connection connects. */
    const awaiting = new Map<string, { connection: PaseoConnection; active: boolean; stop(): void }>();
    const stopAwaiting = (id: string): void => {
      awaiting.get(id)?.stop();
      awaiting.delete(id);
    };
    const stopHost = (id: string, closeCardsAs?: string): void => {
      stopAwaiting(id);
      const one = running.get(id);
      if (!one) return;
      running.delete(id);
      for (const stop of [() => one.stopGatekeeper(closeCardsAs), () => one.notifier.stop(), () => one.agents.stop()]) {
        try {
          stop();
        } catch (error) {
          log(`paseo bridge: a listener did not stop cleanly (${error instanceof Error ? error.message : String(error)})`);
        }
      }
    };
    const startHost = (id: string): void => {
      const view = hosts.list().find((host) => host.id === id && host.enabled);
      const live = view ? hosts.connection(id) : null;
      if (!live) return;
      if (view!.status === "error") {
        if (awaiting.get(id)?.connection === live) return;
        stopAwaiting(id);
        // A callback already queued when the host is removed still runs once; `active` makes it do nothing.
        const entry = { connection: live, active: true, stop: () => { entry.active = false; live.off("connected", onConnected); } };
        const onConnected = () => { if (entry.active) onAdded(id); };
        live.on("connected", onConnected);
        awaiting.set(id, entry);
        return;
      }
      if (running.get(id)?.connection === live) return;
      stopHost(id, HOST_REMOVED);
      const agents = createLiveAgents(live);
      const notifier = createApprovalNotifier({ connection: live, agents, log });
      const stopGatekeeper = startPaseoGatekeeper({
        ...gatekeeper, connection: live, host: { id, label: labelOf(id) }, log, agentContext: (agentId) => live.agentContext(agentId),
      });
      running.set(id, { connection: live, agents, notifier, stopGatekeeper });
    };
    const guarded = (action: (id: string) => void) => (id: string): void => {
      try {
        action(id);
      } catch (error) {
        log(`paseo bridge: could not follow a host change (${error instanceof Error ? error.message : String(error)})`);
      }
    };
    const onAdded = guarded(startHost);
    const onRemoved = guarded((id) => stopHost(id, HOST_REMOVED));
    for (const host of hosts.list()) if (host.enabled) guarded(startHost)(host.id);
    hosts.on("hostAdded", onAdded);
    hosts.on("hostRemoved", onRemoved);
    stops.push(() => {
      hosts.off("hostAdded", onAdded);
      hosts.off("hostRemoved", onRemoved);
      for (const id of [...running.keys(), ...awaiting.keys()]) stopHost(id);
    });
    if (secrets) {
      stops.push(secrets.attach({
        find: (agentId) => {
          let match: { hostId: string; hostLabel: string; agent: NonNullable<ReturnType<ReturnType<typeof createLiveAgents>["get"]>>; notifier: ReturnType<typeof createApprovalNotifier> } | null = null;
          for (const [id, one] of running) {
            const agent = one.agents.get(agentId);
            if (!agent) continue;
            if (match) return null;
            match = { hostId: id, hostLabel: labelOf(id)(), agent, notifier: one.notifier };
          }
          return match;
        },
      }));
    }
    if (dispatcher) stops.push(startDispatcherWake({ ...dispatcher, hosts, log }));
  }
  return {
    connection,
    async stop() {
      for (const stop of stops.splice(0).reverse()) {
        try {
          stop();
        } catch (error) {
          log(`paseo bridge: a listener did not stop cleanly (${error instanceof Error ? error.message : String(error)})`);
        }
      }
    },
  };
}
