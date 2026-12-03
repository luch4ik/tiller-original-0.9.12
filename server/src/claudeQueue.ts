import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { readJsonState, writeJsonAtomic } from './stateFile.js';

/** Durable messages waiting for a foreign Claude terminal to let go. */
export type QueuedMessage = {
  id: string;
  threadId: string;
  clientId: string;
  text: string;
  createdAt: number;
};

const STATE_DIR = process.env.TILLER_STATE_DIR ?? '.';
const QUEUE_FILE = path.join(STATE_DIR, 'claude-queue.json');
const MAX_PER_THREAD = 50;
const MAX_TEXT = 32_000;

/** Malformed rows are dropped one by one; a file that is not a list at all is
 * set aside for recovery instead of being overwritten by the next enqueue. */
function readQueue(): QueuedMessage[] {
  return readJsonState(QUEUE_FILE, (parsed) => {
    if (!Array.isArray(parsed)) throw new Error('Queue file is not a list');
    return parsed.filter(
      (row): row is QueuedMessage =>
        row &&
        typeof row.id === 'string' &&
        typeof row.threadId === 'string' &&
        typeof row.clientId === 'string' &&
        typeof row.text === 'string' &&
        typeof row.createdAt === 'number',
    );
  }, 'claude queue') ?? [];
}

export class ClaudeQueue {
  private rows = readQueue();

  list(threadId?: string): QueuedMessage[] {
    return this.rows
      .filter((row) => !threadId || row.threadId === threadId)
      .map((row) => ({ ...row }));
  }

  enqueue(threadId: string, text: string, clientId?: string): QueuedMessage {
    const trimmed = text.trim();
    if (!trimmed) throw new Error('Nothing to queue.');
    if (trimmed.length > MAX_TEXT) throw new Error(`Queued messages are limited to ${MAX_TEXT} characters.`);
    const count = this.rows.filter((row) => row.threadId === threadId).length;
    if (count >= MAX_PER_THREAD) throw new Error(`This queue is full (${MAX_PER_THREAD} messages).`);
    const row: QueuedMessage = {
      id: `queue-${randomUUID()}`,
      threadId,
      clientId: clientId ?? randomUUID(),
      text: trimmed,
      createdAt: Date.now(),
    };
    this.rows.push(row);
    try {
      this.persist();
    } catch (error) {
      this.rows.pop();
      throw error;
    }
    return { ...row };
  }

  remove(id: string, threadId?: string): QueuedMessage | null {
    const at = this.rows.findIndex((row) => row.id === id && (!threadId || row.threadId === threadId));
    if (at < 0) return null;
    const [removed] = this.rows.splice(at, 1);
    try {
      this.persist();
    } catch (error) {
      if (removed) this.rows.splice(at, 0, removed);
      throw error;
    }
    return removed ? { ...removed } : null;
  }

  removeThread(threadId: string): void {
    const before = this.rows;
    this.rows = this.rows.filter((row) => row.threadId !== threadId);
    if (this.rows.length === before.length) return;
    try {
      this.persist();
    } catch (error) {
      this.rows = before;
      throw error;
    }
  }

  private persist(): void {
    writeJsonAtomic(QUEUE_FILE, this.rows);
  }
}
