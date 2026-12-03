/**
 * The laptop's screen in the app, for when live sessions misbehave: noVNC in
 * the browser ⇄ this websocket ⇄ wayvnc on a private unix socket.
 *
 * wayvnc listens on no network port: its socket lives in the owner's runtime
 * directory (0700), so only this helm, after its own authentication, can reach
 * it. It runs only while someone watches and stops a little after the last
 * viewer leaves; the laptop says on its own screen when a view opens.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { WebSocket } from 'ws';

/** Long enough to survive a phone flipping networks; short enough that a closed view closes. */
const IDLE_STOP_MS = 30_000;
const START_TIMEOUT_MS = 8_000;

export type ScreenOptions = {
  runtimeDir: string;
  /** The compositor socket wayvnc captures; null when this host has no Wayland session. */
  waylandDisplay?: () => string | null;
  /** Said on the laptop's own screen when the first viewer arrives. */
  announce?: (viewers: number) => void;
  command?: string;
  spawnImpl?: typeof spawn;
  /** How long wayvnc outlives its last viewer. */
  idleStopMs?: number;
};

/** The newest `wayland-N` socket in the runtime dir: the helm's unit may predate the session. */
export function findWaylandDisplay(runtimeDir: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const named = env.WAYLAND_DISPLAY;
  if (named && existsSync(path.isAbsolute(named) ? named : path.join(runtimeDir, named))) return named;
  try {
    const sockets = readdirSync(runtimeDir)
      .filter(name => /^wayland-\d+$/.test(name))
      .map(name => ({ name, at: statSync(path.join(runtimeDir, name)) }))
      .filter(entry => entry.at.isSocket())
      .sort((a, b) => b.at.mtimeMs - a.at.mtimeMs);
    return sockets[0]?.name ?? null;
  } catch {
    return null;
  }
}

export class LaptopScreen {
  readonly socketPath: string;
  private child: ChildProcess | null = null;
  private starting: Promise<void> | null = null;
  private viewers = new Set<WebSocket>();
  private idle: ReturnType<typeof setTimeout> | null = null;

  constructor(private options: ScreenOptions) {
    this.socketPath = path.join(options.runtimeDir, 'tiller-screen.sock');
  }

  /** True when this host can show a screen at all. */
  available(): boolean {
    return Boolean((this.options.waylandDisplay ?? (() => findWaylandDisplay(this.options.runtimeDir)))());
  }

  viewerCount(): number { return this.viewers.size; }

  /** Whether wayvnc is running now (it should only while someone watches). */
  running(): boolean { return Boolean(this.child && this.child.exitCode === null); }

  private start(): Promise<void> {
    if (this.child && this.child.exitCode === null && existsSync(this.socketPath)) return Promise.resolve();
    this.starting ??= new Promise<void>((resolve, reject) => {
      const display = (this.options.waylandDisplay ?? (() => findWaylandDisplay(this.options.runtimeDir)))();
      if (!display) { reject(new Error('No desktop session on this laptop.')); return; }
      try { unlinkSync(this.socketPath); } catch { /* none left over */ }
      const child = (this.options.spawnImpl ?? spawn)(this.options.command ?? 'wayvnc', [
        '--unix-socket', '--render-cursor', '--max-fps=20', '--name=Laptop',
        `--socket=${path.join(this.options.runtimeDir, 'tiller-screen.ctl')}`,
        this.socketPath,
      ], { env: { ...process.env, WAYLAND_DISPLAY: display, XDG_RUNTIME_DIR: this.options.runtimeDir }, stdio: ['ignore', 'ignore', 'pipe'] });
      this.child = child;
      let log = '';
      child.stderr?.on('data', chunk => { log = (log + chunk).slice(-400); });
      const deadline = Date.now() + START_TIMEOUT_MS;
      const poll = setInterval(() => {
        if (existsSync(this.socketPath)) { clearInterval(poll); resolve(); return; }
        if (child.exitCode !== null || Date.now() > deadline) {
          clearInterval(poll);
          reject(new Error(`The screen server did not start${log ? `: ${log.trim().split('\n').at(-1)}` : '.'}`));
        }
      }, 50);
      child.on('exit', () => {
        if (this.child === child) this.child = null;
        for (const viewer of this.viewers) viewer.close(1011, 'The screen server stopped.');
      });
    }).finally(() => { this.starting = null; });
    return this.starting;
  }

  /** One viewer, one RFB connection on wayvnc's socket; bytes pass through untouched. */
  async attach(viewer: WebSocket): Promise<void> {
    if (this.idle) { clearTimeout(this.idle); this.idle = null; }
    this.viewers.add(viewer);
    viewer.once('close', () => this.leave(viewer));
    try {
      await this.start();
    } catch (error) {
      viewer.close(1011, (error as Error).message.slice(0, 120));
      return;
    }
    if (viewer.readyState !== WebSocket.OPEN) return;
    const rfb = net.connect(this.socketPath);
    rfb.on('data', chunk => { if (viewer.readyState === WebSocket.OPEN) viewer.send(chunk, { binary: true }); });
    rfb.on('error', () => viewer.close(1011, 'The screen connection failed.'));
    rfb.on('close', () => { if (viewer.readyState === WebSocket.OPEN) viewer.close(1000, 'Screen closed.'); });
    viewer.on('message', data => rfb.write(Buffer.isBuffer(data) ? data : Buffer.from(data as ArrayBuffer)));
    viewer.once('close', () => rfb.destroy());
    if (this.viewers.size === 1) this.options.announce?.(1);
  }

  private leave(viewer: WebSocket): void {
    this.viewers.delete(viewer);
    if (this.viewers.size || this.idle) return;
    this.idle = setTimeout(() => { this.idle = null; if (!this.viewers.size) this.stop(); }, this.options.idleStopMs ?? IDLE_STOP_MS);
    this.idle.unref();
  }

  stop(): void {
    const child = this.child;
    this.child = null;
    if (child && child.exitCode === null) child.kill('SIGTERM');
    try { unlinkSync(this.socketPath); } catch { /* already gone */ }
  }
}
