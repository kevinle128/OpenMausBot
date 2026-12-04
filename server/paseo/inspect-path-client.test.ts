import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { PaseoClientPort } from "./connection.ts";
import { afterEach, describe, expect, it } from "vitest";
import { WebSocketServer, type WebSocket } from "ws";

type Frame = { type: string; message?: { type: string; requestId?: string; cwd?: string; path?: string } };

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(closers.splice(0).map((close) => close()));
});

/** A daemon that completes the hello handshake and answers `requestType` with `reply`. */
async function startDaemon(reply: (request: NonNullable<Frame["message"]>) => unknown, requestType = "fs.path.inspect.request") {
  const received: Array<NonNullable<Frame["message"]>> = [];
  const server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await once(server, "listening");
  server.on("connection", (socket: WebSocket) => {
    socket.on("message", (raw) => {
      const frame = JSON.parse(String(raw)) as Frame;
      if (frame.type === "hello") {
        socket.send(JSON.stringify({ type: "session", message: { type: "status", payload: { status: "server_info", serverId: "fake-daemon", hostname: "fake" } } }));
      } else if (frame.type === "session" && frame.message?.type === requestType) {
        received.push(frame.message);
        socket.send(JSON.stringify({ type: "session", message: reply(frame.message) }));
      }
    });
  });
  const url = `ws://127.0.0.1:${(server.address() as AddressInfo).port}/ws`;
  const client = new DaemonClient({ url, clientId: "omb-test", clientType: "cli", reconnect: { enabled: false } });
  closers.push(async () => {
    await client.close();
    server.clients.forEach((socket) => socket.terminate());
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  await client.connect();
  return { client, received };
}

const answer = (request: NonNullable<Frame["message"]>, fields: Record<string, unknown>) => ({
  type: "fs.path.inspect.response",
  payload: { cwd: request.cwd, path: request.path, exists: true, kind: "file", size: 12, error: null, requestId: request.requestId, ...fields },
});

describe("DaemonClient.inspectPath (patched @getpaseo/client)", () => {
  it("sends fs.path.inspect.request with the cwd and path and resolves with the daemon's answer", async () => {
    const { client, received } = await startDaemon((request) => answer(request, { kind: "symlink", size: null }));
    const result = await client.inspectPath("/work/app", "keys/server.pem", { timeout: 2_000 });
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({ type: "fs.path.inspect.request", cwd: "/work/app", path: "keys/server.pem" });
    expect(received[0]?.requestId).toEqual(expect.any(String));
    expect(result).toEqual({ cwd: "/work/app", path: "keys/server.pem", exists: true, kind: "symlink", size: null, error: null, requestId: received[0]?.requestId });
  });

  it("reports a missing path", async () => {
    const { client } = await startDaemon((request) => answer(request, { exists: false, kind: null, size: null }));
    await expect(client.inspectPath("/work/app", "gone.txt", { timeout: 2_000 })).resolves.toMatchObject({ exists: false, kind: null });
  });

  it("rejects an answer that does not match the response shape", async () => {
    const { client } = await startDaemon((request) => answer(request, { kind: "socket" }));
    await expect(client.inspectPath("/work/app", "x", { timeout: 2_000 })).rejects.toThrow();
  });

  it("rejects when the daemon does not answer in time", async () => {
    const { client } = await startDaemon(() => ({ type: "pong" }));
    await expect(client.inspectPath("/work/app", "x", { timeout: 150 })).rejects.toThrow();
  });
});

const gitAnswer = (request: NonNullable<Frame["message"]>, fields: Record<string, unknown>) => ({
  type: "git.readonly.check.response",
  payload: { cwd: request.cwd, safe: true, reason: null, requestId: request.requestId, ...fields },
});

describe("DaemonClient.checkReadonlyGit (patched @getpaseo/client)", () => {
  const check = "git.readonly.check.request";

  it("sends git.readonly.check.request with the cwd and resolves with the daemon's verdict", async () => {
    const { client, received } = await startDaemon((request) => gitAnswer(request, { safe: false, reason: "core.pager is set" }), check);
    const port: Pick<PaseoClientPort, "checkReadonlyGit" | "inspectPath"> = client;
    const result = await port.checkReadonlyGit!("/work/app", { timeout: 2_000 });
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({ type: check, cwd: "/work/app" });
    expect(received[0]?.requestId).toEqual(expect.any(String));
    expect(result).toEqual({ cwd: "/work/app", safe: false, reason: "core.pager is set", requestId: received[0]?.requestId });
  });

  it("resolves a safe directory", async () => {
    const { client } = await startDaemon((request) => gitAnswer(request, {}), check);
    await expect(client.checkReadonlyGit("/work/app", { timeout: 2_000 })).resolves.toMatchObject({ safe: true, reason: null });
  });

  it("rejects an answer that does not match the response shape", async () => {
    const { client } = await startDaemon((request) => gitAnswer(request, { safe: "yes" }), check);
    await expect(client.checkReadonlyGit("/work/app", { timeout: 2_000 })).rejects.toThrow();
  });

  it("rejects when the daemon does not answer in time", async () => {
    const { client } = await startDaemon(() => ({ type: "pong" }), check);
    await expect(client.checkReadonlyGit("/work/app", { timeout: 150 })).rejects.toThrow();
  });
});

describe("the patched response check ignores inherited names", () => {
  it.each(["__proto__", "toString", "constructor", "hasOwnProperty"])("takes a daemon message of type %s as unknown and lets the request time out", async (type) => {
    const unhandled: unknown[] = [];
    const record = (error: unknown) => unhandled.push(error);
    process.on("uncaughtException", record);
    try {
      const { client } = await startDaemon(() => ({ type }));
      await expect(client.inspectPath("/work/app", "x", { timeout: 150 })).rejects.toThrow(/timeout|timed out/i);
      await new Promise((resolve) => setTimeout(resolve, 20));
    } finally {
      process.off("uncaughtException", record);
    }
    expect(unhandled).toEqual([]);
  });
});
