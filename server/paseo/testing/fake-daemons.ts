import { FakePaseoClient } from "./fake-paseo-client.ts";

/** One client attempt against a fake daemon. `close()` is recorded, so a test sees which attempts are still open. */
export class FakeDaemonClient extends FakePaseoClient {
  closed = false;
  readonly daemon: FakeDaemon;
  /** The password this attempt brought. */
  readonly password: string | undefined;
  constructor(daemon: FakeDaemon, password: string | undefined) { super(); this.daemon = daemon; this.password = password; }

  override async connect() {
    const { daemon } = this;
    if (daemon.hangConnect) return new Promise<void>(() => {});
    await daemon.connectGate;
    if (daemon.connectError) throw daemon.connectError;
    if (daemon.requiredPassword !== null && this.password !== daemon.requiredPassword) {
      this.authFailureReason = this.password ? "incorrect_password" : "password_required";
      throw new Error(this.authFailureReason);
    }
    this.authFailureReason = null;
    await super.connect();
  }

  override async close() {
    this.closed = true;
    await this.daemon.closeGate;
  }

  getLastServerInfoMessage() { return { serverId: this.daemon.serverId }; }
}

/** A fake daemon that knows its own id and, when `requiredPassword` is set, refuses a client that does not bring it. Every `createClient` call gets its own client. */
export class FakeDaemon {
  /** The daemon's own id; a test can change it to show a daemon that moved to another address. */
  serverId: string;
  requiredPassword: string | null = null;
  /** A connect that never answers. */
  hangConnect = false;
  /** Every close settles only after this promise. */
  closeGate: Promise<void> | null = null;
  /** Every connect waits for this promise first. */
  connectGate: Promise<void> | null = null;
  /** Makes `createClient` throw, as the SDK does for a target it cannot parse. */
  createError: Error | null = null;
  /** Makes every connect fail with this error. */
  connectError: Error | null = null;
  readonly clients: FakeDaemonClient[] = [];
  constructor(serverId: string) { this.serverId = serverId; }

  get open(): FakeDaemonClient[] { return this.clients.filter((client) => !client.closed); }
  /** Every message any client sent this daemon. */
  get sent() { return this.clients.flatMap((client) => client.sent); }
  /** The daemon reports this agent to every client that is still open. */
  update(agent: Record<string, unknown>) { for (const client of this.open) client.update(agent); }
}

/** Several fake daemons keyed by connection string; a test passes `createClient` where the code under test builds a client. */
export class FakeDaemons {
  private readonly byConnection = new Map<string, FakeDaemon>();

  /** Another address that reaches a daemon already added: the same daemon seen through a second connection string. */
  addAlias(connection: string, daemon: FakeDaemon): void {
    if (this.byConnection.has(connection)) throw new Error(`A fake daemon already answers ${connection}`);
    this.byConnection.set(connection, daemon);
  }

  add(connection: string, serverId: string): FakeDaemon {
    if (this.byConnection.has(connection)) throw new Error(`A fake daemon already answers ${connection}`);
    const daemon = new FakeDaemon(serverId);
    this.byConnection.set(connection, daemon);
    return daemon;
  }

  /** Clients that are still open, over every daemon. */
  get open(): FakeDaemonClient[] { return [...this.byConnection.values()].flatMap((daemon) => daemon.open); }

  createClient = (connection: string, password?: string): FakeDaemonClient => {
    const daemon = this.byConnection.get(connection);
    if (!daemon) throw new Error(`No fake daemon answers ${connection}`);
    if (daemon.createError) throw daemon.createError;
    const client = new FakeDaemonClient(daemon, password);
    daemon.clients.push(client);
    return client;
  };
}
