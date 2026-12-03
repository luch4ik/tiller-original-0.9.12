/** One inventory build at a time, with the last completed value available to readers. */
export class InventoryMemo<T> {
  private value: { data: T; at: number; revision: number } | undefined;
  private pending: Promise<T> | undefined;
  private revision = 0;

  constructor(private ttlMs: number, private now = Date.now) {}

  /** Invalidation never discards the last good inventory or splits an in-flight build. */
  clear(): void { this.revision++; }

  get(build: () => Promise<T>, waitForFresh = false): Promise<T> {
    if (this.value && this.value.revision === this.revision && this.now() - this.value.at < this.ttlMs) {
      return Promise.resolve(this.value.data);
    }
    if (!this.pending) {
      const revision = this.revision;
      const pending = Promise.resolve().then(build).then(data => {
        this.value = { data, at: this.now(), revision };
        return data;
      }).finally(() => { if (this.pending === pending) this.pending = undefined; });
      this.pending = pending;
      void pending.catch(() => {});
    }
    return this.value && !waitForFresh ? Promise.resolve(this.value.data) : this.pending;
  }
}
