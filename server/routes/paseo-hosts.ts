// Admin-only list of the Paseo daemons OMB connects to. No response carries a daemon password; a password is only ever sent in.
import { ZodError } from "zod";
import { DuplicateDaemonError, HostRefusedError, HostsStoppingError, NoSuchHostError, type PaseoHosts } from "../paseo/hosts/service.ts";
import { PASS, type RouteHandler } from "./table.ts";

export interface PaseoHostRoutesDeps {
  hosts: Pick<PaseoHosts, "list" | "add" | "update" | "remove">;
}

const LIST = "/api/paseo/hosts";
const ONE = /^\/api\/paseo\/hosts\/([^/]+)$/;
const BODY_LIMIT = 16 * 1024;
const CREATE_KEYS = ["label", "connection", "password"];
const UPDATE_KEYS = [...CREATE_KEYS, "enabled"];

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

export function createPaseoHostRoutes(deps: PaseoHostRoutesDeps): RouteHandler {
  return async ({ req, res, path, method, auth, json, readBody }) => {
    const one = ONE.exec(path);
    if (path !== LIST && !one) return PASS;
    if (!auth.scopes.includes("admin")) return json(res, 403, { error: "Paseo hosts need the admin scope" });
    try {
      if (!one) {
        if (method === "GET") return json(res, 200, { hosts: deps.hosts.list() });
        if (method !== "POST") return json(res, 405, { error: "Use GET or POST" });
        const body = await readFields(req, readBody, CREATE_KEYS);
        if (typeof body === "string") return json(res, 400, { error: body });
        return json(res, 201, await deps.hosts.add(body as { label: string; connection: string; password?: string }));
      }
      if (method !== "DELETE" && method !== "PUT") return json(res, 405, { error: "Use PUT or DELETE" });
      let id: string;
      try {
        id = decodeURIComponent(one[1]!);
      } catch {
        return json(res, 400, { error: "The host id is not valid" });
      }
      if (method === "DELETE") {
        await deps.hosts.remove(id);
        return json(res, 200, { ok: true });
      }
      const body = await readFields(req, readBody, UPDATE_KEYS);
      if (typeof body === "string") return json(res, 400, { error: body });
      return json(res, 200, await deps.hosts.update(id, body));
    } catch (error) {
      if (error instanceof NoSuchHostError) return json(res, 404, { error: error.message });
      if (error instanceof DuplicateDaemonError) return json(res, 409, { error: error.message });
      if (error instanceof HostRefusedError) return json(res, 400, { error: `The daemon refused the connection: ${error.message}` });
      if (error instanceof HostsStoppingError) return json(res, 503, { error: error.message });
      if (error instanceof ZodError) return json(res, 400, { error: "Send a label up to 256 characters and a connection such as host:port or ssh://user@host?daemonPort=6767, without a password in it" });
      throw error;
    }
  };

  async function readFields(req: Parameters<RouteHandler>[0]["req"], readBody: Parameters<RouteHandler>[0]["readBody"], keys: string[]): Promise<Record<string, unknown> | string> {
    const body: unknown = await readBody(req, BODY_LIMIT);
    if (!isRecord(body)) return "Send a JSON object";
    const unknown = Object.keys(body).find((key) => !keys.includes(key));
    if (unknown) return `${unknown} is not a host field; send ${keys.join(", ")}`;
    for (const key of ["label", "connection", "password"]) if (body[key] !== undefined && typeof body[key] !== "string") return `${key} must be a string`;
    if (body.enabled !== undefined && typeof body.enabled !== "boolean") return "enabled must be true or false";
    return body;
  }
}
