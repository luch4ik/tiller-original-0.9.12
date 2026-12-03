import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import path from 'node:path';

/**
 * Small JSON state files under TILLER_STATE_DIR (reminders, call history, the
 * Claude queue, owned threads).
 *
 * Writes go to a private temporary file that is flushed and then renamed over
 * the target, so a reader sees the old contents or the new ones, never half of
 * either: a crash mid-write used to leave a truncated file behind.
 */
export function writeJsonAtomic(file: string, value: unknown): void {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temporary = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    const fd = openSync(temporary, 'w', 0o600);
    try {
      writeFileSync(fd, `${JSON.stringify(value)}\n`);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(temporary, file);
  } catch (error) {
    try { unlinkSync(temporary); } catch { /* never created, or already renamed */ }
    throw error;
  }
}

/**
 * Load a JSON state file; `null` when there is none yet. A file that exists
 * but cannot be read, parsed or validated is moved aside as
 * `<file>.corrupt-<ms>` — kept for recovery and out of the way of the next
 * save — and the caller starts empty. A corrupt reminders.json used to throw
 * at module load, which is a crash loop under systemd rather than a lost list.
 *
 * `validate` returns the typed value or throws; filtering out individual bad
 * rows is the caller's call, a throw quarantines the whole file.
 */
export function readJsonState<T>(file: string, validate: (value: unknown) => T, label: string): T | null {
  let raw: string;
  try {
    raw = readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    return quarantine(file, label, error);
  }
  try {
    return validate(JSON.parse(raw));
  } catch (error) {
    return quarantine(file, label, error);
  }
}

function quarantine(file: string, label: string, error: unknown): null {
  const reason = (error as Error)?.message ?? String(error);
  const aside = `${file}.corrupt-${Date.now()}`;
  try {
    renameSync(file, aside);
    console.error(`[${label}] ${file} is unreadable (${reason}); moved it to ${aside} and started empty.`);
  } catch (renameError) {
    console.error(`[${label}] ${file} is unreadable (${reason}) and could not be moved aside (${(renameError as Error).message}); started empty.`);
  }
  return null;
}
