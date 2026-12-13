// The current selection owns its initial snapshot, paging and buffered deltas.
// A superseded selection can neither publish history nor clear a newer buffer.
type FollowLoad = {
  previous?: string;
  frames: unknown[];
  assertCurrent: () => void;
};
type Pending<T> = { id: string; connection: object | undefined; frames: unknown[]; result: Promise<T> };

export class DshFollow<T> {
  private readonly targets = new Map<string, string>();
  private readonly pending = new Map<string, Pending<T>>();
  private readonly confirmed = new Map<string, {id:string;connection:object|undefined}>();
  private readonly idleSince = new Map<string, number>();

  target(host: string): string | undefined { return this.targets.get(host); }

  isConfirmed(host:string,id:string,connection:object):boolean {
    const current=this.confirmed.get(host);
    return current?.id===id&&current.connection===connection;
  }

  /** Returning to a released, failed or disconnected follow requires a new snapshot. */
  needsSelection(host:string,id:string,connection:object|undefined):boolean {
    const current=this.pending.get(host)??this.confirmed.get(host);
    return !current||current.id!==id||current.connection!==connection;
  }

  select(host: string, id: string, connection: object | undefined, load: (input: FollowLoad) => Promise<T>): Promise<T> {
    this.idleSince.delete(host);
    const existing = this.pending.get(host);
    if (existing?.id === id && existing.connection === connection) return existing.result;
    const previous = this.targets.get(host);
    this.targets.set(host, id);
    this.confirmed.delete(host);
    const frames: unknown[] = [];
    // Register the new owner before issuing any asynchronous native requests.
    let resolve!: (value: T | PromiseLike<T>) => void, reject!: (error: unknown) => void;
    const result = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
    const entry = { id, connection, frames, result };
    this.pending.set(host, entry);
    const assertCurrent = () => {
      if (this.pending.get(host) !== entry) throw Error('DSH_SELECTION_SUPERSEDED');
    };
    void (async () => {
      try {
        const value=await load({ previous, frames, assertCurrent });
        assertCurrent();
        this.confirmed.set(host,{id,connection});
        resolve(value);
      }
      catch (error) { reject(error); }
      finally { if (this.pending.get(host) === entry) this.pending.delete(host); }
    })();
    return result;
  }

  buffer(host: string, id: string, frame: unknown): boolean {
    const entry = this.pending.get(host);
    if (!entry || entry.id !== id) return false;
    entry.frames.push(frame);
    return true;
  }

  /** A native stream can end while its control connection stays online. */
  ended(host: string, id: string, connection: object): boolean {
    if (this.targets.get(host) !== id) return false;
    const pending = this.pending.get(host), confirmed = this.confirmed.get(host);
    if (pending?.connection !== connection && confirmed?.connection !== connection) return false;
    this.disconnect(host, connection);
    return true;
  }

  disconnect(host: string, connection: object): void {
    if (this.pending.get(host)?.connection === connection) this.pending.delete(host);
    if (this.confirmed.get(host)?.connection === connection) this.confirmed.delete(host);
    this.idleSince.delete(host);
  }

  /** Keep active/busy subscriptions; release only after a continuous idle grace period. */
  sweepIdle(retain: (host: string, id: string) => boolean, now: number, graceMs: number): [string, string][] {
    const released: [string, string][] = [];
    for (const [host, id] of this.targets) {
      if (this.pending.has(host) || retain(host,id)) { this.idleSince.delete(host); continue; }
      const since = this.idleSince.get(host);
      if (since === undefined) { this.idleSince.set(host,now); continue; }
      if (now - since < graceMs) continue;
      this.targets.delete(host);
      this.confirmed.delete(host);
      this.idleSince.delete(host);
      released.push([host,id]);
    }
    return released;
  }
}
