import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const OWNED_NAME = /^[a-f0-9-]{36}\.[a-z0-9]{1,12}$/;
export const DEFAULT_RETENTION_MS = 7 * 24 * 60 * 60_000;
/** `expiresAt: null` = kept until the owner deletes it. */
type Entry = { name: string; expiresAt: number | null };

/**
 * Retention for a store: a duration, or `null` for unlimited. The owner's
 * helm keeps everything (a lost reboot-wiped /tmp on 2026-09-19 is why);
 * private workspaces keep the default seven days.
 */
export function uploadRetention(env = process.env, isolated = false): number | null {
  const raw = (env.TILLER_UPLOAD_RETENTION_DAYS ?? '').trim().toLowerCase();
  if (raw === 'unlimited' || raw === '0') return null;
  const days = Number(raw);
  if (raw && Number.isFinite(days) && days > 0) return days * 24 * 60 * 60_000;
  return isolated ? DEFAULT_RETENTION_MS : null;
}

/** Only indexed uploads are eligible for cleanup. Unrelated/legacy files stay untouched. */
export class UploadStore {
  private readonly index: string;
  constructor(readonly directory: string, private readonly now = Date.now, readonly retentionMs: number | null = DEFAULT_RETENTION_MS) {
    this.index = path.join(directory, 'uploads-index.json');
  }
  private entries(): Entry[] {
    if (!existsSync(this.index)) return [];
    const rows = JSON.parse(readFileSync(this.index, 'utf8'));
    if (!Array.isArray(rows) || rows.some(row => !OWNED_NAME.test(row?.name ?? '') || !(row?.expiresAt === null || Number.isFinite(row?.expiresAt)))) {
      throw new Error('Upload retention index is invalid; preserve it for recovery.');
    }
    return rows;
  }
  /** An unlimited store never expires anything, including entries stamped before the change. */
  private live(row: Entry): boolean {
    return this.retentionMs === null || row.expiresAt === null || row.expiresAt > this.now();
  }
  private save(rows: Entry[]) {
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    const temporary = `${this.index}.${process.pid}.tmp`;
    writeFileSync(temporary, JSON.stringify(rows), { mode: 0o600 });
    renameSync(temporary, this.index);
  }
  /** Only indexed, unexpired regular files may leave this host. */
  read(file: string): Buffer {
    const name = path.basename(file);
    if (path.resolve(file) !== path.join(this.directory, name) ||
        !this.entries().some(row => row.name === name && this.live(row))) {
      throw new Error('Attachment is missing or expired; upload it again.');
    }
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.size > 25 * 1024 * 1024) throw new Error('Invalid attachment file.');
    return readFileSync(file);
  }
  cleanup(): number {
    const rows = this.entries();
    const keep: Entry[] = [];
    let removed = 0;
    for (const row of rows) {
      if (this.live(row)) { keep.push(row); continue; }
      const file = path.join(this.directory, row.name);
      try {
        if (!lstatSync(file).isFile()) { keep.push(row); continue; }
        unlinkSync(file); removed++;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
    if (keep.length !== rows.length) this.save(keep);
    return removed;
  }
  put(bytes: Buffer, originalName: string): { path: string; expiresAt: number | null } {
    this.cleanup();
    const rows = this.entries();
    const extension = path.extname(originalName).slice(1).toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 12) || 'bin';
    const name = `${randomUUID()}.${extension}`;
    const file = path.join(this.directory, name);
    const expiresAt = this.retentionMs === null ? null : this.now() + this.retentionMs;
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    writeFileSync(file, bytes, { mode: 0o600, flag: 'wx' });
    try { this.save([...rows, { name, expiresAt }]); }
    catch (error) { unlinkSync(file); throw error; }
    return { path: file, expiresAt };
  }
}
