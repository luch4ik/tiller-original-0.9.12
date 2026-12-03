import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { readJsonState, writeJsonAtomic } from './stateFile.js';

/**
 * Call-reflection history — the helm's memory of analyzed calls. Each row
 * keeps who it was, when, which preset ran, and a transcript excerpt; a new
 * reflection for the same contact gets the prior excerpts injected, so the
 * model walks in already knowing the thread of the relationship.
 */

export type CallRow = {
  id: string;
  ts: number;
  contact: string;
  file: string;
  preset: string;
  model: string | null;
  threadId: string | null;
  excerpt: string;
};

const CAP = 400;
const EXCERPT_MAX = 600;

/** First run is empty; a damaged file is set aside rather than overwritten by the next record. */
function read(file:string): CallRow[] {
  return readJsonState(file, (parsed) => {
    if (!Array.isArray(parsed)) throw new Error('Call history is not a list');
    return parsed.slice(-CAP) as CallRow[];
  }, 'call history') ?? [];
}

export class CallHistory {
  private rows:CallRow[];
  private file:string;
  constructor(directory=process.env.TILLER_STATE_DIR??'.'){
    this.file=path.join(directory,'call-history.json');this.rows=read(this.file);
  }

  private persist(): void {
    try {
      writeJsonAtomic(this.file, this.rows);
    } catch {
      /* history must never block a reflection */
    }
  }

  list(): CallRow[] {
    return [...this.rows].reverse(); // newest first
  }

  /** Last analyses for this contact (loose match), oldest→newest. */
  prior(contact: string, limit = 3): CallRow[] {
    const needle = contact.trim().toLowerCase();
    if (!needle) return [];
    return this.rows
      .filter((row) => row.contact.trim().toLowerCase() === needle)
      .slice(-limit);
  }

  record(row: Omit<CallRow, 'id' | 'ts'>): CallRow {
    const full: CallRow = {
      ...row,
      id: randomUUID(),
      ts: Date.now(),
      excerpt: row.excerpt.slice(0, EXCERPT_MAX),
    };
    this.rows.push(full);
    if (this.rows.length > CAP) this.rows.splice(0, this.rows.length - CAP);
    this.persist();
    return full;
  }

  attachThread(id: string, threadId: string): boolean {
    const row = this.rows.find((entry) => entry.id === id);
    if (!row) return false;
    row.threadId = threadId;
    this.persist();
    return true;
  }
}
