/**
 * Whether the owner is sitting at this laptop: a panel is lit and the blackout
 * light switch (Super+Escape, ~/.config/hypr/scripts/blackout.sh) is not armed.
 * The phone gets no laptop-session alerts while that is true — the terminal is
 * in front of them. `null` is "cannot tell" (no compositor, not this machine),
 * and callers then notify as before.
 */
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { hyprlandInstances, runtimeDir } from './desktopSessions.js';

const execFileAsync = promisify(execFile);

/** Lit panels from `hyprctl -j monitors`; null when the output is not a monitor list. */
export function anyPanelLit(monitors: unknown): boolean | null {
  if (!Array.isArray(monitors) || !monitors.length) return null;
  return monitors.some((row) => row && typeof row === 'object' && (row as { dpmsStatus?: unknown }).dpmsStatus !== false);
}

export function blackoutArmed(dir = runtimeDir()): boolean {
  return existsSync(join(dir, 'nvx-blackout', 'active'));
}

export async function deskInUse(): Promise<boolean | null> {
  if (blackoutArmed()) return false;
  // The service may hold a stale signature after a compositor restart; try the live instances too.
  for (const signature of new Set([process.env.HYPRLAND_INSTANCE_SIGNATURE, ...hyprlandInstances()].filter(Boolean))) {
    try {
      const { stdout } = await execFileAsync('hyprctl', ['-j', 'monitors'], {
        timeout: 2000, maxBuffer: 1024 * 1024, env: { ...process.env, HYPRLAND_INSTANCE_SIGNATURE: signature as string },
      });
      const lit = anyPanelLit(JSON.parse(stdout));
      if (lit !== null) return lit;
    } catch { /* next instance */ }
  }
  return null;
}
