import type { RoutineManager } from "../routines.ts";
import type { Store } from "../store.ts";
import { formatAutoApproval, type AutoApprovalLine } from "./auto-approval.ts";
import { ensurePaseoBot } from "./gatekeeper.ts";
import { createDaemonClient } from "./hosts/client.ts";
import { PaseoHosts } from "./hosts/service.ts";
import { createPaseoHostRoutes } from "../routes/paseo-hosts.ts";
import { createPaseoToolRoutes } from "./tool-routes.ts";
import { startPaseoBridge, type PaseoBridge, type PaseoBridgeWiring } from "./bridge.ts";
import { readScreenLocked } from "./screen-lock.ts";

/** What the Paseo bridge takes from the rest of the server. */
export type PaseoHost = Pick<PaseoBridgeWiring, "approvals" | "decider" | "notify"> & {
  /** The conversations: the Paseo bot lives here, and a Dispatcher is found by the thread it speaks in. */
  store: PaseoBridgeWiring["store"] & Pick<Store, "botByThread">;
  /** Writes one line of what was allowed without asking into the Inbox as an already read line. */
  autoApproved(line: AutoApprovalLine): void;
  enqueueWebhook(input: Parameters<RoutineManager["enqueueWebhook"]>[0]): unknown;
  /** Lends the agents every host lists, and each host's notifier, to the `omb secrets` routes. */
  secrets?: PaseoBridgeWiring["secrets"];
};

/** The one call the server makes for Paseo: permissions, secret requests and Dispatcher wake-ups on every host. */
export function startPaseo(host: PaseoHost, hosts: Pick<PaseoHosts, "list" | "connection" | "on" | "off">): PaseoBridge {
  return startPaseoBridge(hosts, {
    store: host.store,
    approvals: host.approvals,
    decider: host.decider,
    notify: host.notify,
    screenLocked: readScreenLocked,
    history: (entry) => {
      const bot = ensurePaseoBot(host.store);
      host.autoApproved({ botId: bot.id, threadId: bot.threadId, key: entry.key, text: (count) => formatAutoApproval(entry, count) });
    },
    ...(host.secrets ? { secrets: host.secrets } : {}),
    dispatcher: {
      store: host.store,
      wake: ({ botId, threadId, deliveryId, message }) => {
        host.enqueueWebhook({
          webhookId: "paseo-dispatcher", webhookName: "Paseo agent update", prompt: message, botId, runOn: "maus",
          deliveryId, receivedAt: Date.now(), eventSource: "wait", resultsThreadId: threadId,
        });
      },
    },
  });
}

/** What the server takes to run every Paseo host: where the host list lives, and whether a bot may use the Paseo tools. */
export type PaseoHostsWiring = PaseoHost & {
  dataDir: string;
  toolsOn(botId: string): boolean;
  /** Whether a conversation is a direct chat owned by the bot; rooms are refused. */
  directChat?: (botId: string, threadId: string) => boolean;
};

/** Wires the hosts, their HTTP routes, the bot tool routes and the bridge. Live connections and listeners start on `start()` and stop on `stop()`. */
export function startPaseoHosts(wiring: PaseoHostsWiring) {
  const hosts = new PaseoHosts({ dataDir: wiring.dataDir, createClient: createDaemonClient, log: (message) => console.log(message) });
  const routes = createPaseoHostRoutes({ hosts });
  const tools = createPaseoToolRoutes({ hosts, enabled: wiring.toolsOn, ...(wiring.directChat ? { directChat: wiring.directChat } : {}) });
  let bridge: PaseoBridge | null = null;
  let running = false;
  let stopping: Promise<void> | null = null;
  const open = (): void => {
    if (bridge) return;
    hosts.start();
    bridge = startPaseo(wiring, hosts);
  };
  const start = (): void => {
    running = true;
    // A stop still closing keeps live connections tearing down: the next start opens once it settles, in stop()'s finally.
    if (!stopping) open();
  };
  const stop = (): Promise<void> => {
    running = false;
    const current = bridge;
    bridge = null;
    if (!current && stopping) return stopping;
    const next: Promise<void> = (stopping ?? Promise.resolve()).then(async () => {
      try {
        await current?.stop();
      } finally {
        await hosts.stop();
      }
    }).finally(() => {
      if (stopping !== next) return;
      stopping = null;
      if (running) open();
    });
    stopping = next;
    return next;
  };
  return { hosts, routes, tools, start, stop };
}
