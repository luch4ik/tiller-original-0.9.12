import { HttpError } from './httpError.js';

/** Short lease: a failed deploy cannot leave the app permanently locked. */
export class DeployGate {
  private until = 0;
  private pending = 0;
  constructor(private readonly now = Date.now) {}
  get draining(): boolean { return this.until > this.now(); }
  get inFlight(): number { return this.pending; }
  prepare(busy: boolean): boolean {
    if (busy || this.pending > 0) return false;
    this.until = this.now() + 60_000;
    return true;
  }
  async run<T>(action: () => Promise<T>): Promise<T> {
    if (this.draining) throw new HttpError(503, 'draining', true, 'Tiller is activating an update. Please retry in a few seconds.');
    this.pending++;
    try { return await action(); } finally { this.pending--; }
  }
}
