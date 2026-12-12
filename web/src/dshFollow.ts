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

  target(host: string): string | undefined { return this.targets.get(host); }

  select(host: string, id: string, connection: object | undefined, load: (input: FollowLoad) => Promise<T>): Promise<T> {
    const existing = this.pending.get(host);
    if (existing?.id === id && existing.connection === connection) return existing.result;
    const previous = this.targets.get(host);
    this.targets.set(host, id);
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
      try { resolve(await load({ previous, frames, assertCurrent })); }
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

  disconnect(host: string, connection: object): void {
    if (this.pending.get(host)?.connection === connection) this.pending.delete(host);
  }
}
