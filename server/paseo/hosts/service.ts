import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { join } from "node:path";
import { NOBODY_THERE, PERMANENT_FAILURES, PaseoConnection, failureCode, type PaseoClientPort } from "../connection.ts";
import { parsePaseoHostRecord } from "./record.ts";
import { readHostPassword, writeHostPassword } from "./secrets.ts";
import { readHosts, writeHosts } from "./store.ts";
import type { PaseoHostRecord } from "./types.ts";

export const TEST_CONNECT_TIMEOUT_MS = 10_000;
const STOPPING = "Paseo hosts are stopping";

/** The daemon did not accept the test connection. The message is one fixed code (`incorrect_password`, `password_required`, `auth_refused`, `unreachable`, `timeout`, `invalid_connection`), never the SDK's text or the password. */
export class HostRefusedError extends Error {}
export class NoSuchHostError extends Error {
  constructor(id: string) { super(`No such host: ${id}`); }
}
/** Another saved host already connects to this daemon. Two hosts never serve one daemon: its agents would be asked about twice. */
export class DuplicateDaemonError extends Error {
  constructor() { super("Another saved host already uses this daemon"); }
}
/** A host mutation arrived before `start()` or after `stop()`. */
export class HostsStoppingError extends Error {
  readonly status = 503;
  constructor() { super(STOPPING); }
}
/** The fixed `lastError` of a host whose live connection reached a daemon that another enabled host holds. */
export const DUPLICATE_DAEMON = "duplicate_daemon";

export interface PaseoHostView extends PaseoHostRecord {
  passwordSaved: boolean;
  status: "connected" | "connecting" | "disabled" | "error";
  lastError: string | null;
}

export interface PaseoHostsDeps {
  dataDir: string;
  createClient(connection: string, password: string | undefined): PaseoClientPort;
  log?: (message: string) => void;
  restartBackoffMs?: { base: number; max: number };
  testTimeoutMs?: number;
}

export interface PaseoHostInput { label: string; connection: string; password?: string }
export interface PaseoHostPatch { label?: string; connection?: string; password?: string; enabled?: boolean }

/** The saved Paseo hosts and one live connection for each enabled one. */
export class PaseoHosts extends EventEmitter<{ hostAdded: [id: string]; hostRemoved: [id: string]; started: []; stopped: [] }> {
  private readonly hostsPath: string;
  private readonly secretsPath: string;
  private records: PaseoHostRecord[] = [];
  private readonly connections = new Map<string, PaseoConnection>();
  /** The tail of each host's lifecycle changes: add, edit, disable and remove of one host run one after another. */
  private readonly chains = new Map<string, Promise<unknown>>();
  /** Hosts whose live connection reached a daemon another enabled host holds: they stay stopped until edited or enabled again. */
  private readonly duplicates = new Set<string>();
  private closed = true;
  /** Aborts of the test connections that are running, so a stop does not wait for them. */
  private readonly aborts = new Set<() => void>();
  /** Every client close that has started and not settled; stop() waits for them all. */
  private readonly closing = new Set<Promise<unknown>>();

  private readonly deps: PaseoHostsDeps;

  constructor(deps: PaseoHostsDeps) {
    super();
    this.deps = deps;
    this.hostsPath = join(deps.dataDir, "paseo-hosts.json");
    this.secretsPath = join(deps.dataDir, "paseo-host-secrets.json");
    this.records = readHosts(this.hostsPath, (reason) => this.log(reason));
  }

  start(): void {
    if (!this.closed) return;
    this.closed = false;
    this.duplicates.clear();
    this.records = readHosts(this.hostsPath, (reason) => this.log(reason));
    for (const record of this.records) if (record.enabled) this.open(record).start();
    this.emit("started");
  }

  async stop(): Promise<void> {
    this.closed = true;
    this.duplicates.clear();
    this.emit("stopped");
    for (const abort of this.aborts) abort();
    const active = [...this.connections.values()];
    this.connections.clear();
    await Promise.all([...active.map((connection) => this.track(connection.stop())), ...this.closing]);
  }

  private track<T>(task: Promise<T>): Promise<T> {
    const tracked = task.finally(() => this.closing.delete(tracked));
    this.closing.add(tracked);
    return tracked;
  }

  list(): PaseoHostView[] {
    return this.records.map((record) => this.view(record));
  }

  /** The live connection of a host, or null when the host is unknown. A disabled host keeps a stopped connection. */
  connection(id: string): PaseoConnection | null {
    return this.connections.get(id) ?? null;
  }

  add(input: PaseoHostInput): Promise<PaseoHostView> {
    const record = parsePaseoHostRecord({ id: randomUUID(), label: input.label, connection: input.connection, enabled: true, serverId: null });
    return this.serialize(record.id, async () => {
      const serverId = await this.testConnect(record.connection, input.password || undefined);
      if (this.closed) throw new HostsStoppingError();
      this.assertUnique(serverId, record.id);
      const saved = { ...record, serverId };
      this.persist(saved.id, [...this.records, saved], input.password || undefined);
      this.open(saved).start();
      this.emit("hostAdded", saved.id);
      return this.view(saved);
    });
  }

  update(id: string, patch: PaseoHostPatch): Promise<PaseoHostView> {
    return this.serialize(id, async () => {
      const current = this.require(id);
      const connectionChanged = patch.connection !== undefined && patch.connection !== current.connection;
      const checked = parsePaseoHostRecord({
        ...current,
        ...(patch.label !== undefined ? { label: patch.label } : {}),
        ...(patch.connection !== undefined ? { connection: patch.connection } : {}),
        ...(patch.enabled !== undefined ? { enabled: patch.enabled } : {}),
      });
      // A new address or password is tried before anything is saved: a refusal leaves the record, the password and the live client as they were.
      let next = checked;
      if (connectionChanged || patch.password) {
        const serverId = await this.testConnect(checked.connection, patch.password || (connectionChanged ? undefined : this.password(current)));
        if (this.closed) throw new HostsStoppingError();
        this.assertUnique(serverId, id);
        next = { ...checked, serverId: connectionChanged ? serverId : serverId ?? current.serverId };
      }
      // A saved password belongs to the daemon it was typed for: another destination never inherits it.
      const secret = patch.password || (connectionChanged ? "" : undefined);
      this.persist(id, this.records.map((record) => (record.id === id ? next : record)), secret);
      // Listeners hear of the change as soon as it is saved: the cards of the old connection close before its client has shut down.
      if (secret !== undefined || connectionChanged) {
        this.duplicates.delete(id);
        this.emit("hostRemoved", id);
        await this.close(id);
        if (next.enabled && !this.closed) this.open(next).start();
        if (next.enabled) this.emit("hostAdded", id);
      } else if (next.enabled !== current.enabled) {
        const connection = this.connections.get(id);
        this.duplicates.delete(id);
        if (next.enabled) {
          if (!this.closed) this.open(next).start();
          this.emit("hostAdded", id);
        } else {
          this.emit("hostRemoved", id);
          if (connection) await this.track(connection.stop());
        }
      }
      return this.view(next);
    });
  }

  remove(id: string): Promise<void> {
    return this.serialize(id, async () => {
      this.require(id);
      this.persist(id, this.records.filter((record) => record.id !== id), "");
      this.duplicates.delete(id);
      this.emit("hostRemoved", id);
      await this.close(id);
    });
  }

  private serialize<T>(id: string, task: () => Promise<T>): Promise<T> {
    if (this.closed) return Promise.reject(new HostsStoppingError());
    const run = (this.chains.get(id) ?? Promise.resolve()).catch(() => {}).then(() => (this.closed ? Promise.reject(new HostsStoppingError()) : task()));
    const tail = run.catch(() => {});
    this.chains.set(id, tail);
    void tail.then(() => { if (this.chains.get(id) === tail) this.chains.delete(id); });
    return run;
  }

  /** Saves the new host list and, when `secret` is given, the password with it ("" deletes it). The password goes first, and a failed
   * write of either leaves the previous state, so no host is saved without the password it needs. */
  private persist(id: string, records: readonly PaseoHostRecord[], secret: string | undefined): void {
    const previous = this.records.find((record) => record.id === id);
    const before = secret === undefined || !previous ? undefined : this.password(previous);
    const connection = records.find((record) => record.id === id)?.connection ?? "";
    if (secret !== undefined) writeHostPassword(this.secretsPath, id, connection, secret);
    try {
      writeHosts(this.hostsPath, records);
    } catch (error) {
      if (secret !== undefined) {
        try { writeHostPassword(this.secretsPath, id, previous?.connection ?? "", before ?? ""); } catch { /* the original failure is the one to report */ }
      }
      throw error;
    }
    this.records = [...records];
  }

  private require(id: string): PaseoHostRecord {
    const record = this.records.find((item) => item.id === id);
    if (!record) throw new NoSuchHostError(id);
    return record;
  }

  private password(record: PaseoHostRecord): string | undefined {
    return readHostPassword(this.secretsPath, record.id, record.connection);
  }

  private passwordSaved(record: PaseoHostRecord): boolean {
    try {
      return this.password(record) !== undefined;
    } catch {
      return false;
    }
  }

  private assertUnique(serverId: string | null, id: string): void {
    if (serverId !== null && this.records.some((record) => record.id !== id && record.serverId === serverId)) throw new DuplicateDaemonError();
  }

  private async close(id: string): Promise<void> {
    const connection = this.connections.get(id);
    this.connections.delete(id);
    if (connection) await this.track(connection.stop());
  }

  private open(record: PaseoHostRecord): PaseoConnection {
    const label = () => this.records.find((item) => item.id === record.id)?.label ?? record.label;
    const connection = new PaseoConnection({
      createClient: () => this.deps.createClient(record.connection, this.password(record)),
      ...(this.deps.restartBackoffMs ? { restartBackoffMs: this.deps.restartBackoffMs } : {}),
      log: (message) => this.log(`${message} [${label()}]`),
    });
    connection.on("error", (error) => this.log(`paseo host ${label()}: listener failed (${error instanceof Error ? error.message : String(error)})`));
    connection.on("connected", () => { if (this.connections.get(record.id) === connection) this.reached(record.id, connection); });
    this.connections.set(record.id, connection);
    return connection;
  }

  /** A live connection reached its daemon: a daemon that another enabled host holds is not served twice, so this host stops and says why. */
  private reached(id: string, connection: PaseoConnection): void {
    const serverId = connection.serverId;
    const held = serverId !== null && this.records.some((other) => other.id !== id && other.enabled && !this.duplicates.has(other.id) && other.serverId === serverId);
    if (held) {
      this.clearLearned(id);
      this.duplicates.add(id);
      this.log(`paseo host ${this.records.find((item) => item.id === id)?.label ?? id}: ${DUPLICATE_DAEMON}`);
      this.emit("hostRemoved", id);
      void this.track(connection.stop());
      return;
    }
    this.learn(id, serverId);
  }

  private clearLearned(id: string): void {
    const record = this.records.find((item) => item.id === id);
    if (!record || record.serverId === null) return;
    this.records = this.records.map((item) => (item.id === id ? { ...item, serverId: null } : item));
    try {
      writeHosts(this.hostsPath, this.records);
    } catch {
      this.log(`paseo host ${record.label}: could not clear the daemon id`);
    }
  }

  /** Keeps the saved id equal to the daemon the connection reached last, so the duplicate checks compare current values. */
  private learn(id: string, serverId: string | null): void {
    const record = this.records.find((item) => item.id === id);
    if (!record || record.serverId === serverId || serverId === null) return;
    this.records = this.records.map((item) => (item.id === id ? { ...item, serverId } : item));
    try {
      writeHosts(this.hostsPath, this.records);
    } catch {
      this.log(`paseo host ${record.label}: could not save the daemon id`);
    }
  }

  /** Connects once and returns the daemon's id; a refusal is a `HostRefusedError` with a fixed code. */
  private async testConnect(connection: string, password: string | undefined): Promise<string | null> {
    let client: PaseoClientPort;
    try {
      client = this.deps.createClient(connection, password);
    } catch {
      throw new HostRefusedError("invalid_connection");
    }
    const timeoutMs = this.deps.testTimeoutMs ?? TEST_CONNECT_TIMEOUT_MS;
    let timer: NodeJS.Timeout | undefined;
    const timedOut = new Error("timeout");
    const stopped = new HostsStoppingError();
    let abort: (() => void) | undefined;
    let detach: (() => void) | undefined;
    try {
      await Promise.race([
        client.connect(),
        new Promise<never>((_, reject) => {
          detach = client.subscribeConnectionStatus((status) => {
            if (status.status === "disconnected" && NOBODY_THERE.test(status.reason ?? "")) reject(new Error("unreachable"));
          });
        }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(timedOut), timeoutMs);
          abort = () => { reject(stopped); void this.track(client.close().catch(() => {})); };
          this.aborts.add(abort);
        }),
      ]);
      return client.getLastServerInfoMessage?.()?.serverId ?? null;
    } catch (error) {
      if (error === stopped) throw stopped;
      throw new HostRefusedError(error === timedOut ? "timeout" : failureCode(client));
    } finally {
      clearTimeout(timer);
      detach?.();
      if (abort) this.aborts.delete(abort);
      await this.track(client.close().catch(() => {}));
    }
  }

  private view(record: PaseoHostRecord): PaseoHostView {
    const connection = this.connections.get(record.id);
    const code = connection?.lastErrorCode ?? null;
    const refused = !connection?.connected && code !== null && PERMANENT_FAILURES.has(code);
    return {
      ...record,
      passwordSaved: this.passwordSaved(record),
      status: !record.enabled ? "disabled" : this.duplicates.has(record.id) || refused ? "error" : connection?.connected ? "connected" : "connecting",
      lastError: !record.enabled ? null : this.duplicates.has(record.id) ? DUPLICATE_DAEMON : code,
    };
  }

  private log(message: string): void {
    this.deps.log?.(message);
  }
}
