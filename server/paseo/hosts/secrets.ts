import { readFileSync } from "node:fs";
import { writeFileAtomic } from "../../atomic.ts";
import { parseJson } from "../../schema.ts";

/** Write-only store for daemon passwords (`paseo-host-secrets.json`, mode 0600), keyed by host id. No route returns a value from it.
 * Each entry names the connection it was saved for, and is used with that connection only; a plain string from an earlier
 * version is taken to belong to the connection the host has now. */
type Entry = string | { connection: string; password: string };

// A Map, not an object: a host id such as "__proto__" must round-trip like any other.
function readMap(path: string): Map<string, Entry> {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return new Map();
    throw new Error("paseo-host-secrets.json is not readable");
  }
  let parsed: unknown;
  try {
    parsed = parseJson(text);
  } catch {
    throw new Error("paseo-host-secrets.json is not valid JSON");
  }
  // A store that cannot be read whole is never rewritten: that would erase the passwords of other hosts.
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("paseo-host-secrets.json is not an object");
  const map = new Map<string, Entry>();
  for (const [id, value] of Object.entries(parsed)) {
    if (typeof value === "string") {
      if (value) map.set(id, value);
      continue;
    }
    const { connection, password } = (value ?? {}) as { connection?: unknown; password?: unknown };
    if (typeof connection === "string" && typeof password === "string" && password) map.set(id, { connection, password });
  }
  return map;
}

/** The password saved for `id` when it was saved for `connection`; undefined otherwise. Throws when the store exists but cannot be read. */
export function readHostPassword(path: string, id: string, connection: string): string | undefined {
  const map = readMap(path);
  const entry = map.get(id);
  if (entry === undefined) return undefined;
  if (typeof entry === "string") return entry;
  return entry.connection === connection ? entry.password : undefined;
}

/** Saves `value` for `id` and `connection`; an empty value deletes the entry. Throws, and leaves the file as it was, when the store cannot be read. */
export function writeHostPassword(path: string, id: string, connection: string, value: string): void {
  const map = readMap(path);
  if (value.length === 0) map.delete(id);
  else map.set(id, { connection, password: value });
  writeFileAtomic(path, JSON.stringify(Object.fromEntries(map), null, 2) + "\n", { mode: 0o600 });
}
