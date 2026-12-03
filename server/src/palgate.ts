import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const exec = promisify(execFile);

/** The fixed gate table: these are the only strings that ever reach the remote command. */
export const GATES = {
  btzet: { label: 'btzet main gate', command: 'palgate open btzet 1' },
  shlomi: { label: 'gate שלומי 15', command: 'palgate open shlomi 1' },
  trio: { label: 'שער טריו אייר · חיפה', command: 'palgate open trio 1' },
} as const;
export type GateId = keyof typeof GATES;

export function isGateId(value: unknown): value is GateId {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(GATES, value);
}

/** `auto` is a routing intent, not a device: "whichever gate suits the hour". */
export type GateRequest = GateId | 'auto';

export function isGateRequest(value: unknown): value is GateRequest {
  return value === 'auto' || isGateId(value);
}

/** The owner's clock, regardless of where this helm runs. */
function jerusalemHour(now: Date): number {
  return Number(new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Jerusalem', hour: '2-digit', hour12: false,
  }).format(now));
}

/** 07:00-14:59 -> third gate; anything else (15:00 through 06:59) -> main gate. */
export function resolveGate(request: GateRequest, now = new Date()): GateId {
  if (request !== 'auto') return request;
  const hour = jerusalemHour(now);
  return hour >= 7 && hour < 15 ? 'trio' : 'btzet';
}

/** One explicit command per gate; no model interpretation and no retries. */
export function createGateOpener(command: (gate: GateId) => Promise<unknown>, now = Date.now) {
  const pending = new Map<GateId, Promise<{ status: string; gate: GateId }>>();
  const lastAttempt = new Map<GateId, number>();
  return async function openGate(gate: GateId = 'btzet') {
    if (!isGateId(gate)) throw new Error('Unknown gate.');
    const inFlight = pending.get(gate);
    if (inFlight) return inFlight;
    if (now() - (lastAttempt.get(gate) ?? -Infinity) < 15000) {
      throw new Error('Gate command just sent. Wait before trying again.');
    }
    lastAttempt.set(gate, now());
    const run = (async () => {
      try {
        await command(gate);
        return { status: 'command-accepted', gate };
      } catch {
        throw new Error('PalGate did not confirm the command. Physical state is unknown; no automatic retry.');
      } finally {
        pending.delete(gate);
      }
    })();
    pending.set(gate, run);
    return run;
  };
}

/** Current VPS owns the PalGate CLI. Keep overrides for other installations. */
export function gateHost(env: NodeJS.ProcessEnv = process.env): string {
  return env.TILLER_GATE_HOST?.trim() || 'omc-luchik';
}
const GATE_HOST = gateHost();
export function gateInvocation(gate: GateId, host = GATE_HOST): [string, string[]] {
  if (!isGateId(gate)) throw new Error('Unknown gate.');
  return host === 'local'
    ? ['palgate', ['open', gate, '1']]
    : ['ssh', ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=8', host, GATES[gate].command]];
}
export const openPalgate = createGateOpener((gate) => {
  const [command, args] = gateInvocation(gate);
  return exec(command, args, { timeout: 20000, maxBuffer: 65536 });
});
