import { readJsonState, writeJsonAtomic } from './stateFile.js';

/** Explicit creation provenance, never inferred from host history or cwd. */
export class OwnedThreads {
  private rows = new Map<string, any>();
  constructor(private file: string) {
    // A truncated or corrupt file must not take the whole helm down at boot:
    // it is set aside for recovery and the list starts empty.
    const rows = readJsonState(file, (value) => {
      if (!Array.isArray(value)) throw new Error('Owned threads file is not a list');
      return value;
    }, 'owned-threads') ?? [];
    for (const row of rows) {
      if (typeof row?.id === 'string') this.rows.set(row.id, row);
    }
  }
  has(id: string) { return this.rows.has(id); }
  list() { return [...this.rows.values()].filter(row => !row.archived).map(row => ({ ...row, tillerOwned: true })); }
  record(thread: any) {
    if (typeof thread?.id !== 'string') return;
    // Store summary metadata only, not prompts/transcripts or tool output.
    const { id, name, preview, cwd, updatedAt } = thread;
    this.rows.set(id, { ...this.rows.get(id), id, name, preview, cwd, updatedAt });
    this.save();
  }
  update(id: string, fields: { name?: string; preview?: string; archived?: boolean; updatedAt?: number }) {
    if (!this.has(id)) return;
    this.rows.set(id, { ...this.rows.get(id), ...fields });
    this.save();
  }
  private save() {
    writeJsonAtomic(this.file, [...this.rows.values()]);
  }
}
