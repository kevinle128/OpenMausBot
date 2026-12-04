import { describe, expect, it, vi } from "vitest";
import { createPaseoHostRoutes } from "./paseo-hosts.ts";
import { PASS } from "./table.ts";
import { ZodError } from "zod";
import { DuplicateDaemonError, HostRefusedError, HostsStoppingError, NoSuchHostError, type PaseoHostView } from "../paseo/hosts/service.ts";

const view: PaseoHostView = { id: "h1", label: "Laptop", connection: "laptop:6767", enabled: true, serverId: "srv", passwordSaved: true, status: "connected", lastError: null };

function setup(scopes: string[] = ["admin"]) {
  const hosts = {
    list: vi.fn(() => [view]),
    add: vi.fn(async () => view),
    update: vi.fn(async () => view),
    remove: vi.fn(async () => {}),
  };
  const route = createPaseoHostRoutes({ hosts });
  async function call(method: string, path: string, body?: unknown) {
    const out: { status?: number; body?: unknown } = {};
    const result = await route({
      req: {} as never, res: {} as never, url: new URL(`http://x${path}`), path, method,
      auth: { scopes } as never,
      json: ((_res: unknown, status: number, payload: unknown) => { out.status = status; out.body = payload; }) as never,
      readBody: (async () => body) as never,
    });
    return { result, ...out };
  }
  return { hosts, call };
}

describe("paseo host routes", () => {
  it.each([
    ["GET", "/api/paseo/hosts"], ["POST", "/api/paseo/hosts"], ["PUT", "/api/paseo/hosts"], ["DELETE", "/api/paseo/hosts"], ["PATCH", "/api/paseo/hosts"],
    ["GET", "/api/paseo/hosts/h1"], ["POST", "/api/paseo/hosts/h1"], ["PUT", "/api/paseo/hosts/h1"], ["DELETE", "/api/paseo/hosts/h1"], ["PATCH", "/api/paseo/hosts/h1"],
  ])("answers 403 to a non-admin on %s %s", async (method, path) => {
    const { call, hosts } = setup(["read"]);
    expect((await call(method, path, {})).status).toBe(403);
    expect(hosts.add).not.toHaveBeenCalled();
    expect(hosts.update).not.toHaveBeenCalled();
    expect(hosts.remove).not.toHaveBeenCalled();
  });

  it("passes other paths", async () => {
    expect((await setup().call("GET", "/api/other")).result).toBe(PASS);
  });

  it("lists hosts without any password", async () => {
    const { status, body } = await setup().call("GET", "/api/paseo/hosts");
    expect(status).toBe(200);
    expect(body).toEqual({ hosts: [view] });
  });

  it("never returns the password it was sent", async () => {
    const { call, hosts } = setup();
    const { status, body } = await call("POST", "/api/paseo/hosts", { label: "Laptop", connection: "laptop:6767", password: "s3cret" });
    expect(status).toBe(201);
    expect(JSON.stringify(body)).not.toContain("s3cret");
    expect(hosts.add).toHaveBeenCalledWith({ label: "Laptop", connection: "laptop:6767", password: "s3cret" });
  });

  it("answers 400 with the daemon's reason when the daemon refuses", async () => {
    const { call, hosts } = setup();
    hosts.add.mockRejectedValueOnce(new HostRefusedError("incorrect_password"));
    const { status, body } = await call("POST", "/api/paseo/hosts", { label: "Laptop", connection: "laptop:6767", password: "wrong" });
    expect(status).toBe(400);
    expect(JSON.stringify(body)).toContain("incorrect_password");
    expect(JSON.stringify(body)).not.toContain("wrong");
  });

  it("answers 400 with the fixed code when an edit's test connection fails, and 409 when the daemon is another host's", async () => {
    const { call, hosts } = setup();
    hosts.update.mockRejectedValueOnce(new HostRefusedError("incorrect_password"));
    const refused = await call("PUT", "/api/paseo/hosts/h1", { password: "wrong" });
    expect(refused.status).toBe(400);
    expect(JSON.stringify(refused.body)).toContain("incorrect_password");
    expect(JSON.stringify(refused.body)).not.toContain("wrong");
    hosts.update.mockRejectedValueOnce(new DuplicateDaemonError());
    const same = await call("PUT", "/api/paseo/hosts/h1", { connection: "other:6767" });
    expect(same.status).toBe(409);
    expect(same.body).toEqual({ error: new DuplicateDaemonError().message });
    hosts.add.mockRejectedValueOnce(new DuplicateDaemonError());
    expect((await call("POST", "/api/paseo/hosts", { label: "X", connection: "other:6767" })).status).toBe(409);
  });

  it("answers 400 to an unknown field or a malformed record", async () => {
    const { call, hosts } = setup();
    expect((await call("POST", "/api/paseo/hosts", { label: "L", connection: "x:1", serverId: "forged" })).status).toBe(400);
    expect((await call("POST", "/api/paseo/hosts", [])).status).toBe(400);
    hosts.add.mockRejectedValueOnce(new ZodError([]));
    expect((await call("POST", "/api/paseo/hosts", { label: "", connection: "x:1" })).status).toBe(400);
  });

  it.each([["PATCH", "/api/paseo/hosts"], ["DELETE", "/api/paseo/hosts"], ["GET", "/api/paseo/hosts/h1"], ["POST", "/api/paseo/hosts/h1"], ["PATCH", "/api/paseo/hosts/h1"]])("answers 405 to %s %s", async (method, path) => {
    const { call, hosts } = setup();
    expect((await call(method, path, {})).status).toBe(405);
    expect(hosts.add).not.toHaveBeenCalled();
    expect(hosts.update).not.toHaveBeenCalled();
    expect(hosts.remove).not.toHaveBeenCalled();
  });

  it.each(["PUT", "DELETE"])("answers 400 to a malformed percent-encoded id on %s", async method => {
    const { call, hosts } = setup();
    const { status } = await call(method, "/api/paseo/hosts/%E0%A4%A", {});
    expect(status).toBe(400);
    expect(hosts.update).not.toHaveBeenCalled();
    expect(hosts.remove).not.toHaveBeenCalled();
  });

  it("decodes an encoded id", async () => {
    const { call, hosts } = setup();
    await call("DELETE", "/api/paseo/hosts/a%20b");
    expect(hosts.remove).toHaveBeenCalledWith("a b");
  });

  it("updates, deletes and answers 404 for an unknown host", async () => {
    const { call, hosts } = setup();
    expect((await call("PUT", "/api/paseo/hosts/h1", { enabled: false })).status).toBe(200);
    expect(hosts.update).toHaveBeenCalledWith("h1", { enabled: false });
    expect((await call("DELETE", "/api/paseo/hosts/h1")).status).toBe(200);
    hosts.remove.mockRejectedValueOnce(new NoSuchHostError("zzz"));
    expect((await call("DELETE", "/api/paseo/hosts/zzz")).status).toBe(404);
  });

  it("answers 503 when host mutations arrive while PaseoHosts is stopped", async () => {
    const { call, hosts } = setup();
    hosts.add.mockRejectedValueOnce(new HostsStoppingError());
    expect(await call("POST", "/api/paseo/hosts", { label: "Laptop", connection: "laptop:6767" })).toMatchObject({ status: 503, body: { error: "Paseo hosts are stopping" } });
    hosts.update.mockRejectedValueOnce(new HostsStoppingError());
    expect(await call("PUT", "/api/paseo/hosts/h1", { label: "Renamed" })).toMatchObject({ status: 503, body: { error: "Paseo hosts are stopping" } });
    hosts.remove.mockRejectedValueOnce(new HostsStoppingError());
    expect(await call("DELETE", "/api/paseo/hosts/h1")).toMatchObject({ status: 503, body: { error: "Paseo hosts are stopping" } });
  });
});
