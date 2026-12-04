import { parseHostTarget } from "@getpaseo/client/node";
import { z } from "zod";
import type { PaseoHostRecord } from "./types.ts";

const HOST_PORT = /^(?:\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?):(\d{1,5})$/;

const validPort = (text: string | undefined): boolean => text !== undefined && /^\d{1,5}$/.test(text) && Number(text) >= 1 && Number(text) <= 65535;

function isSshTarget(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== "ssh:" || !url.username || url.password || !url.hostname || url.hash) return false;
  if (url.pathname !== "" && url.pathname !== "/") return false;
  if (url.port !== "" && !validPort(url.port)) return false;
  const params = [...url.searchParams];
  return params.length === 1 && params[0]![0] === "daemonPort" && validPort(params[0]![1]);
}

// The SDK also takes unix sockets, ws(s) URLs with query fields and relay targets; only the two forms the Human chose are allowed.
const connection = z.string().superRefine((value, ctx) => {
  const match = HOST_PORT.exec(value);
  const shaped = match ? validPort(match[1]) : isSshTarget(value);
  let accepted = false;
  if (shaped) {
    try {
      accepted = parseHostTarget(value).password === undefined;
    } catch {
      accepted = false;
    }
  }
  if (!accepted) ctx.addIssue({ code: "custom", message: "Invalid host connection" });
});

const recordSchema = z.strictObject({
  id: z.string().min(1),
  label: z.string().min(1).max(256),
  connection,
  enabled: z.boolean(),
  serverId: z.string().min(1).nullable(),
});

/** Throws a ZodError when the record is malformed, has an unknown field (a password included) or its connection is not `host:port` or `ssh://user@host[:sshPort]?daemonPort=N`. */
export function parsePaseoHostRecord(input: unknown): PaseoHostRecord {
  return recordSchema.parse(input);
}
