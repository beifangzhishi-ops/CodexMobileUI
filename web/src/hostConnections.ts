import type { HostId } from './types';

type Timer = ReturnType<typeof setTimeout>;
type Lease = { current: () => boolean; ready: () => void };
type Connection = { socket: WebSocket; deadline?: Timer };
type Entry = { host: HostId; attempt: number; timer?: Timer; connection?: Connection };
type Options = {
  url: (host: HostId) => string | URL;
  connect: (host: HostId, socket: WebSocket, attempt: number, lease: Lease) => void;
  disconnect: (host: HostId, socket: WebSocket | undefined, retry: boolean) => void;
  retryDelay?: (attempt: number) => number;
  handshakeTimeout?: number;
  open?: (url: string | URL) => WebSocket;
};

/** One reconnect timer and one socket generation per registered host. */
export class HostConnections {
  private readonly entries = new Map<HostId, Entry>();
  private readonly options: Options;
  private disposed = false;
  constructor(options: Options) { this.options = options; }

  setHosts(hosts: readonly HostId[]) {
    if (this.disposed) return;
    const wanted = new Set(hosts);
    for (const [host, entry] of this.entries) if (!wanted.has(host)) this.remove(entry);
    for (const host of wanted) {
      if (this.entries.has(host)) continue;
      const entry = { host, attempt: 0 };
      this.entries.set(host, entry);
      this.start(entry);
    }
  }

  private remove(entry: Entry) {
    this.entries.delete(entry.host);
    clearTimeout(entry.timer);
    if (entry.connection) this.end(entry, entry.connection, false);
  }

  private schedule(entry: Entry) {
    if (this.disposed || this.entries.get(entry.host) !== entry) return;
    clearTimeout(entry.timer);
    const delay = this.options.retryDelay?.(entry.attempt) ?? Math.min(20_000, 1200 * 2 ** Math.min(entry.attempt, 4));
    entry.attempt++;
    entry.timer = setTimeout(() => { entry.timer = undefined; this.start(entry); }, delay);
  }

  private end(entry: Entry, connection: Connection, retry: boolean) {
    if (entry.connection !== connection) return;
    entry.connection = undefined;
    clearTimeout(connection.deadline);
    connection.socket.onclose = null;
    connection.socket.onmessage = null;
    try { connection.socket.close(); } catch { /* The socket may already be closed. */ }
    this.options.disconnect(entry.host, connection.socket, retry);
    if (retry) this.schedule(entry);
  }

  private start(entry: Entry) {
    if (this.disposed || this.entries.get(entry.host) !== entry || entry.connection) return;
    let socket: WebSocket;
    try { socket = (this.options.open ?? (url => new WebSocket(url)))(this.options.url(entry.host)); }
    catch { this.options.disconnect(entry.host, undefined, true); this.schedule(entry); return; }
    const connection: Connection = { socket };
    entry.connection = connection;
    const current = () => !this.disposed && this.entries.get(entry.host) === entry && entry.connection === connection;
    socket.onclose = () => this.end(entry, connection, true);
    connection.deadline = setTimeout(() => this.end(entry, connection, true), this.options.handshakeTimeout ?? 30_000);
    try {
      this.options.connect(entry.host, socket, entry.attempt, { current, ready: () => {
        if (!current()) return;
        clearTimeout(connection.deadline);
        entry.attempt = 0;
      }});
    } catch { this.end(entry, connection, true); }
  }

  dispose() {
    this.disposed = true;
    for (const entry of this.entries.values()) this.remove(entry);
  }
}
