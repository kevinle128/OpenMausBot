import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { createHostClient } from "@getpaseo/client/node";
import type { PaseoClientPort } from "../connection.ts";

/** A client for one daemon over `host:port` or `ssh://`; the password goes in the config, never in the connection. */
export function createDaemonClient(connection: string, password: string | undefined): PaseoClientPort {
  return createHostClient(connection, {
    clientId: `omb-paseo-${process.pid}`,
    clientType: "cli",
    ...(password ? { password } : {}),
    reconnect: { enabled: true, baseDelayMs: 1_000, maxDelayMs: 15_000 },
  }) as unknown as PaseoClientPort;
}

type ToolMethods = Required<Pick<PaseoClientPort, "fetchWorkspaces" | "findWorkspace" | "createWorkspace" | "fetchAgent" | "waitForFinish" | "getAgentSkillsStatus" | "createAgent">>;
/** The `as unknown` above hides drift; this fails to compile when the SDK's methods no longer fit the port's. */
export const sdkFitsToolMethods: DaemonClient extends ToolMethods ? true : never = true;
