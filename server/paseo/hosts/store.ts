import { readFileSync } from "node:fs";
import { writeFileAtomic } from "../../atomic.ts";
import { parseJson } from "../../schema.ts";
import { parsePaseoHostRecord } from "./record.ts";
import type { PaseoHostRecord } from "./types.ts";

/** Reads the saved hosts; a record that no longer parses is dropped and reported through `skipped`. */
export function readHosts(path: string, skipped: (reason: string) => void = () => {}): PaseoHostRecord[] {
  let raw: unknown;
  try {
    raw = parseJson(readFileSync(path, "utf8"));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") skipped("paseo-hosts.json is not readable");
    return [];
  }
  if (!Array.isArray(raw)) {
    skipped("paseo-hosts.json is not a list");
    return [];
  }
  const records: PaseoHostRecord[] = [];
  for (const item of raw) {
    try {
      records.push(parsePaseoHostRecord(item));
    } catch {
      skipped("a host record in paseo-hosts.json is invalid and was ignored");
    }
  }
  return records;
}

export function writeHosts(path: string, records: readonly PaseoHostRecord[]): void {
  writeFileAtomic(path, JSON.stringify(records, null, 2) + "\n", { mode: 0o600 });
}
