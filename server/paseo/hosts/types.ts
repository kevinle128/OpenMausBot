/** One Paseo daemon the Human added. The daemon password never lives here: it is kept in a separate write-only file keyed by `id`. */
export interface PaseoHostRecord {
  /** OMB's own stable id, created when the host is added. */
  id: string;
  /** The Human's name for the host. */
  label: string;
  /** `host:port` or `ssh://user@host[:sshPort]?daemonPort=N`, without a password. */
  connection: string;
  enabled: boolean;
  /** The daemon's own id, learned on first connect. */
  serverId: string | null;
}
