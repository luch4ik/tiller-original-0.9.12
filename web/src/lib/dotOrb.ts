/**
 * Tiller dot orb — the voice orb as a sphere of dots. DOM-free engine.
 *
 * Port of the prototype in tmp/tiller-voice-dots-20260919/engine.js (original work,
 * informed by thinking-orbs and voiceorbs, both MIT). The rules it lives by:
 *
 *   - one REGULAR latitude-ring lattice with a constant dot count: nothing is born, nothing dies
 *   - every phase comes from the ring index, never from a per-dot hash — motion reads as one body
 *   - tempo is constant; audio scales the DEPTH of a gesture (swell, ripple, ink), never its speed
 *   - dot radius and ink move together off one "crest" quantity, so loudness looks like one thing
 *   - behaviours cross-fade over 420 ms; levels attack in 45 ms and release over 240 ms
 *   - listening = wavefronts converge inward and the shell contracts; speaking = wavefronts expand
 *
 * `paint` is the only function that touches a canvas. Everything else runs under plain Node so the
 * engine can be tested — and later shared as golden vectors with the Compose and iOS clients.
 */

export type OrbState = 'idle' | 'connecting' | 'listening' | 'thinking' | 'working' | 'speaking' | 'interrupted';

/**
 * Raw, unsmoothed 0..1 levels. Output bands (`low`/`mid`/`high`) fall back to `output`; the user's
 * own voice may come banded too (`inLow`/`inMid`/`inHigh`), falling back to `input`.
 */
export type OrbSignal = { input: number; output: number; low?: number; mid?: number; high?: number; inLow?: number; inMid?: number; inHigh?: number };

/** tint = accent-tinted mono (default), mono = grey with accent only on listening crests, spectral = cool/warm tints. */
export type OrbVariant = 'tint' | 'mono' | 'spectral';

export type OrbOptions = {
  size: number;
  compact?: boolean;
  variant?: OrbVariant;
  accent?: string;
  rings?: number;
  lonDensity?: number;
};

/** One painted dot, in CSS pixels of the `size × size` square. `rgb` channels are integers. */
export type OrbDot = { x: number; y: number; r: number; rgb: [number, number, number]; alpha: number };

export type DotOrb = {
  setState(s: OrbState): void;
  readonly state: OrbState;
  /** Advance the clock, the smoothing and the behaviour blend, then compute the (z-sorted) frame. */
  step(dt: number, signal: OrbSignal): void;
  /** The last computed frame. Live buffer: valid until the next `step`. */
  frame(): readonly OrbDot[];
  paint(ctx: CanvasRenderingContext2D): void;
  readonly dotCount: number;
};

export const ORB_STATES: readonly OrbState[] = ['idle', 'connecting', 'listening', 'thinking', 'working', 'speaking', 'interrupted'];
export const DEFAULT_ACCENT = '#bbaaff';

const TAU = Math.PI * 2;

type Rgb = [number, number, number];

// ---------------------------------------------------------------------------------------------
// Behaviour table. Each parameter is answered per state and blended by the state weights.
// ---------------------------------------------------------------------------------------------

export type Behaviour = {
  R: number; // shell radius as a fraction of the half-size
  spin: number; // spin about the vertical axis, rad/s (the one thing "faster" means)
  tilt: number; // tilt about the horizontal axis, rad
  breath: number; // idle breathing amplitude, fraction of radius
  wave: number; // ring undulation amplitude (thinking)
  ripIn: number; // inward wavefronts (listening)
  ripOut: number; // outward wavefronts (speaking)
  scan: number; // sweeping bright meridian (thinking)
  ring: number; // dots pulled onto a flat spinning ring (connecting)
  depthInk: number; // how much the far side dims
  base: number; // base ink level, 0 deep .. 1 bright
};

export const BEHAVIOUR: Record<OrbState, Behaviour> = {
  // Idle rests a little smaller than every call state, so a call visibly wakes the orb.
  idle: { R: .78, spin: .12, tilt: .34, breath: .03, wave: 0, ripIn: 0, ripOut: 0, scan: 0, ring: 0, depthInk: .7, base: .5 },
  connecting: { R: .70, spin: .9, tilt: .34, breath: 0, wave: .02, ripIn: 0, ripOut: 0, scan: 0, ring: 1, depthInk: .5, base: .55 },
  listening: { R: .80, spin: .10, tilt: .30, breath: .012, wave: 0, ripIn: 1, ripOut: 0, scan: 0, ring: 0, depthInk: .7, base: .55 },
  thinking: { R: .84, spin: .55, tilt: .42, breath: 0, wave: .045, ripIn: 0, ripOut: 0, scan: 1, ring: 0, depthInk: .75, base: .42 },
  // Working = the workspace assistant is running a tool call: a fast, tilted spin with the scan band,
  // soft outward pulses and a hint of the connecting ring — visibly busy, never grey and still.
  working: { R: .82, spin: 1.3, tilt: .5, breath: 0, wave: .05, ripIn: 0, ripOut: .5, scan: 1, ring: .18, depthInk: .75, base: .5 },
  // A slightly smaller resting shell buys the deeper swell room: full output still reaches the same rim.
  speaking: { R: .82, spin: .16, tilt: .30, breath: 0, wave: .012, ripIn: 0, ripOut: 1, scan: 0, ring: 0, depthInk: .7, base: .6 },
  interrupted: { R: .76, spin: .10, tilt: .30, breath: 0, wave: 0, ripIn: .6, ripOut: 0, scan: 0, ring: 0, depthInk: .6, base: .7 },
};

// Smoothing, in seconds. Behaviours cross-fade symmetrically; levels attack fast and release slow.
export const STATE_BLEND_TAU = 0.42;
export const LEVEL_ATTACK = 0.03;
export const LEVEL_RELEASE = 0.20;
export const HIGH_ATTACK = 0.025; // the high band is the ink; it may flicker a little faster
export const HIGH_RELEASE = 0.15;
export const SNAP_DECAY = 0.35; // "interrupted" snaps the shell in and lets go over 350 ms
const SNAP_CONTRACT = 0.08; // ...by 8 % at full strength

// Tempo. These are the only clocks in the engine — audio never touches them.
const BREATH_RATE = 1.5;
const WAVE_A = { amp: .62, rate: 2.1, perRing: -.52 }; // ring undulation: two incommensurate waves
const WAVE_B = { amp: .38, rate: 1.27, perRing: .83 }; // travelling opposite ways down the rings
const RIPPLE_SPEED = 3.1; // wavefront phase velocity, rad/s
const RIPPLE_K = 7.0; // wavefront spatial frequency over the normalised screen radius
const SCAN_RATE = 2.4; // meridian sweep, rad/s
const SCAN_SPIN = .6; // ...partly counter-rotating against the spin
const SCAN_WIDTH = .22; // gaussian width² of the band, rad²
const RING_SPIN = 1.4; // connecting ring spins faster than the sphere
const RING_LAT = .6; // ...and smears by latitude so it is not a single line
const RING_RADIUS = .55;
const RING_SPREAD = .12;

// Depth of gesture. Audio multiplies these; it never multiplies a clock.
const SWELL_LOW = .14; // low band swells the whole shell (speaking)
const RIPPLE_OUT_BASE = .03; // outward crest displacement, fraction of the distance from centre
const RIPPLE_OUT_MID = .18; // ...grown by the mid band
const RIPPLE_IN_BASE = .035; // inward crest displacement
const RIPPLE_IN_INPUT = .20; // ...grown by the mid band of the user's voice
const CONTRACT_INPUT = .10; // listening: the shell contracts with the input level
const INK_HIGH = .45; // high band brightens (speaking)
const INK_INPUT_HIGH = .40; // the user's own highs brighten the listening shell

// Projection and painting.
const PERSP_FAR = .72; // perspective scale of the far side
const PERSP_RANGE = .36; // ...to 1.08 at the near side
const CORE_START = .12; // crests fade out near the centre so the core never flickers
const CORE_SPAN = .3;
const CREST_FATTEN = 1.0; // crest dots double in radius
const SCAN_FATTEN = .6;
const SWELL_FATTEN = .32; // low band fattens every dot a little
const FATTEN_INPUT_LOW = .30; // ...and so does the low band of the user's voice while listening
const TROUGH_THIN = .42; // mid band (or the user's mid band) thins the troughs between crests
const CREST_INK = .45;
const SCAN_INK = .5;
const MIN_DOT_RADIUS = .35;
const ALPHA_FLOOR = .10; // far dots dim to 10 %
const ALPHA_RANGE = .90;
const ALPHA_GAMMA = 1.6;
const DOT_RADIUS = { compact: { near: .7, depth: 1.3 }, full: { near: .34, depth: 1.15 } };
const RADIUS_SCALE_EXP = .55; // dots grow sub-linearly with the orb: (size / 64) ^ .55

const WHITE: Rgb = [255, 255, 255];
const BLACK: Rgb = [0, 0, 0];
const GREY: Rgb = [194, 194, 202];
const LISTEN_COOL_DEEP: Rgb = [140, 180, 255];
const LISTEN_COOL_BRIGHT: Rgb = [200, 220, 255];
const SPECTRAL_WARM: Rgb = [255, 196, 170];
const SPECTRAL_COOL: Rgb = [150, 190, 255];
const MONO_ACCENT = '#c2c2ca';
const SPECTRAL_WARM_MIX = .35;
const SPECTRAL_COOL_MIX = .30;

// ---------------------------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------------------------

/** One-pole smoothing with separate rise and fall time constants (seconds). */
export function follow(value: number, target: number, dt: number, tauUp: number, tauDown: number): number {
  return value + (target - value) * (1 - Math.exp(-dt / (target > value ? tauUp : tauDown)));
}

/** Half-wave sine cubed: a sharp crest with a long flat trough. Never negative. */
function pulse3(x: number): number {
  const s = Math.sin(x);
  return s <= 0 ? 0 : s * s * s;
}

function mix(a: Rgb, b: Rgb, m: number): Rgb {
  return [a[0] + (b[0] - a[0]) * m, a[1] + (b[1] - a[1]) * m, a[2] + (b[2] - a[2]) * m];
}

/** `#rgb` or `#rrggbb`. Anything else (an unset CSS variable, a gradient) falls back to the default accent. */
function hex(color: string): Rgb {
  let h = color.trim().replace('#', '');
  if (h.length === 3) h = h.replace(/./g, (ch) => ch + ch);
  if (!/^[0-9a-f]{6}$/i.test(h)) return hex(DEFAULT_ACCENT);
  return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
}

// ---------------------------------------------------------------------------------------------
// Lattice
// ---------------------------------------------------------------------------------------------

type LatticePoint = {
  x: number; // unit sphere, y up
  y: number;
  z: number;
  ri: number; // ring index — the only source of per-dot phase
  u: number; // ring index normalised 0..1, pole to pole
  lon: number; // longitude, rad
  tone: number; // deterministic 0..1 spread, used only to thicken the connecting ring
};

/** Rings and dots-per-equator-ring for a given orb size. The compact glyph packs denser. */
function latticeDims(size: number, compact: boolean): { rings: number; lonDensity: number } {
  return {
    rings: Math.round(size * (compact ? .22 : .092)),
    lonDensity: Math.round(size * (compact ? .45 : .25)),
  };
}

/** Latitude rings from pole to pole; each ring holds dots in proportion to its circumference. */
function lattice(rings: number, lonDensity: number): LatticePoint[] {
  const pts: LatticePoint[] = [];
  for (let ri = 0; ri <= rings; ri++) {
    const lat = -Math.PI / 2 + (ri / rings) * Math.PI;
    const cl = Math.cos(lat), sl = Math.sin(lat);
    const n = Math.max(1, Math.round(Math.abs(cl) * lonDensity));
    for (let j = 0; j < n; j++) {
      const lon = (j / n) * TAU;
      pts.push({ x: cl * Math.cos(lon), y: sl, z: cl * Math.sin(lon), ri, u: ri / rings, lon, tone: (ri * 0.618 + j * 0.377) % 1 });
    }
  }
  return pts;
}

/** Number of dots an orb of this size will have. Constant for the orb's whole life. */
export function latticeCount(size: number, compact: boolean): number {
  const { rings, lonDensity } = latticeDims(size, compact);
  return lattice(Math.max(1, rings), Math.max(1, lonDensity)).length;
}

// ---------------------------------------------------------------------------------------------
// Palette: [deep, bright] per state. Accent-tinted monochrome — a state shifts the tint, nothing
// ever hue-cycles. Listening cools, thinking greys, speaking runs the accent up to white.
// ---------------------------------------------------------------------------------------------

type Palette = Record<OrbState, [deep: Rgb, bright: Rgb]>;

function palette(accent: string): Palette {
  const A = hex(accent);
  return {
    idle: [mix(BLACK, A, .42), mix(A, WHITE, .15)],
    connecting: [mix(BLACK, A, .30), mix(A, WHITE, .05)],
    listening: [mix(BLACK, mix(A, LISTEN_COOL_DEEP, .45), .55), mix(mix(A, LISTEN_COOL_BRIGHT, .5), WHITE, .55)],
    thinking: [mix(BLACK, GREY, .45), GREY],
    working: [mix(BLACK, A, .5), mix(A, WHITE, .45)],
    speaking: [mix(BLACK, A, .62), mix(A, WHITE, .78)],
    interrupted: [mix(BLACK, A, .35), mix(A, WHITE, .2)],
  };
}

function variantPalette(variant: OrbVariant, accent: string): Palette {
  if (variant !== 'mono') return palette(accent);
  // Grey mono: the whole orb is grey; the accent shows only on listening crests.
  const grey = palette(MONO_ACCENT);
  return {
    ...grey,
    speaking: [mix(BLACK, GREY, .55), mix(GREY, WHITE, .6)],
    working: [mix(BLACK, GREY, .5), mix(GREY, WHITE, .5)],
    listening: [grey.listening[0], mix(hex(accent), WHITE, .35)],
  };
}

// ---------------------------------------------------------------------------------------------
// Engine
// ---------------------------------------------------------------------------------------------

type Dot = OrbDot & { z: number; ink: number };

export function createDotOrb(opts: OrbOptions): DotOrb {
  const size = opts.size;
  const compact = opts.compact ?? false;
  const variant = opts.variant ?? 'tint';
  const dims = latticeDims(size, compact);
  const pts = lattice(Math.max(1, opts.rings || dims.rings), Math.max(1, opts.lonDensity || dims.lonDensity));
  const pal = variantPalette(variant, opts.accent ?? DEFAULT_ACCENT);
  const c = size / 2; // centre, and the unit for the normalised screen radius
  const rs = Math.pow(size / 64, RADIUS_SCALE_EXP);
  const dotRadius = compact ? DOT_RADIUS.compact : DOT_RADIUS.full;

  // Behaviour weights: the current state's chases 1, every other chases 0, all with one tau.
  const weight: Record<OrbState, number> = { idle: 1, connecting: 0, listening: 0, thinking: 0, working: 0, speaking: 0, interrupted: 0 };
  let state: OrbState = 'idle';
  let t = 0; // engine clock, s
  let spinA = 0; // accumulated spin, rad
  let snap = 0; // interrupted snap, 1 → 0
  let inS = 0, loS = 0, miS = 0, hiS = 0; // smoothed input level and output bands
  let ilS = 0, imS = 0, ihS = 0; // smoothed bands of the user's voice

  // One dot per lattice point, allocated once. Sorting reorders the slots; every frame refills them.
  const dots: Dot[] = pts.map(() => ({ x: 0, y: 0, r: 0, rgb: [0, 0, 0], alpha: 0, z: 0, ink: 0 }));

  const blend = (key: keyof Behaviour): number => {
    let v = 0;
    for (const k of ORB_STATES) v += weight[k] * BEHAVIOUR[k][key];
    return v;
  };

  function setState(s: OrbState): void {
    if (s === state) return; // idempotent, so a render loop may call it every frame
    if (s === 'interrupted') snap = 1;
    state = s;
  }

  function step(dt: number, signal: OrbSignal): void {
    dt = Number.isFinite(dt) ? Math.max(0, Math.min(dt, .05)) : 0;
    const level = (value: number) => Number.isFinite(value) ? Math.max(0, Math.min(1, value)) : 0;
    t += dt;
    let sum = 0;
    for (const k of ORB_STATES) {
      weight[k] = follow(weight[k], k === state ? 1 : 0, dt, STATE_BLEND_TAU, STATE_BLEND_TAU);
      sum += weight[k];
    }
    for (const k of ORB_STATES) weight[k] /= sum;
    // Levels: fast attack, slow release. Bands fall back to the plain output level.
    const output = level(signal.output), input = level(signal.input);
    inS = follow(inS, input, dt, LEVEL_ATTACK, LEVEL_RELEASE);
    ilS = follow(ilS, level(signal.inLow ?? input), dt, LEVEL_ATTACK, LEVEL_RELEASE);
    imS = follow(imS, level(signal.inMid ?? input), dt, LEVEL_ATTACK, LEVEL_RELEASE);
    ihS = follow(ihS, level(signal.inHigh ?? input), dt, HIGH_ATTACK, HIGH_RELEASE);
    loS = follow(loS, level(signal.low ?? output), dt, LEVEL_ATTACK, LEVEL_RELEASE);
    miS = follow(miS, level(signal.mid ?? output), dt, LEVEL_ATTACK, LEVEL_RELEASE);
    hiS = follow(hiS, level(signal.high ?? output), dt, HIGH_ATTACK, HIGH_RELEASE);
    snap = Math.max(0, snap - dt / SNAP_DECAY);
    spinA += dt * blend('spin');
    compute();
  }

  function compute(): void {
    const R0 = c * blend('R');
    const tilt = blend('tilt');
    const breath = blend('breath') * Math.sin(t * BREATH_RATE);
    const ripIn = blend('ripIn'), ripOut = blend('ripOut'), waveA = blend('wave');
    const scan = blend('scan'), ring = blend('ring'), depthInk = blend('depthInk'), base = blend('base');
    // Amplitude → depth of gesture: the low band swells, the mid band ripples, the high band inks.
    const swellOut = SWELL_LOW * loS * ripOut;
    const ampOut = (RIPPLE_OUT_BASE + RIPPLE_OUT_MID * miS) * ripOut;
    const ampIn = (RIPPLE_IN_BASE + RIPPLE_IN_INPUT * imS) * ripIn;
    const contract = CONTRACT_INPUT * inS * ripIn;
    const inkHi = INK_HIGH * hiS * ripOut + INK_INPUT_HIGH * ihS * ripIn;
    const kR = 1 + swellOut - contract - SNAP_CONTRACT * snap + breath;
    const thin = TROUGH_THIN * (ripIn * imS + ripOut * miS);
    const fatten = SWELL_FATTEN * loS * ripOut + FATTEN_INPUT_LOW * ilS * ripIn;
    const cy = Math.cos(spinA), sy = Math.sin(spinA), cx = Math.cos(tilt), sx = Math.sin(tilt);

    for (let i = 0; i < pts.length; i++) {
      const p = pts[i], d = dots[i];
      // Ring undulation (thinking): phase from the ring index, never a hash.
      const wv = waveA
        ? WAVE_A.amp * Math.sin(t * WAVE_A.rate + p.ri * WAVE_A.perRing) + WAVE_B.amp * Math.sin(t * WAVE_B.rate + p.ri * WAVE_B.perRing)
        : 0;
      const rr = R0 * kR * (1 + waveA * wv);
      // Spin about Y, then tilt about X; z2 is depth towards the viewer.
      const x1 = p.x * cy - p.z * sy, z1 = p.x * sy + p.z * cy;
      const y1 = p.y * cx - z1 * sx, z2 = p.y * sx + z1 * cx;
      const depth = (z2 + 1) / 2, persp = PERSP_FAR + depth * PERSP_RANGE;
      let X = c + x1 * rr * persp, Y = c + y1 * rr * persp;
      // Screen-radial wavefronts: inward (listening) or outward (speaking). Same speed, opposite sign.
      const dx = X - c, dy = Y - c, dist = Math.hypot(dx, dy), dn = dist / c;
      let crest = 0;
      if (ripIn > 0 || ripOut > 0) {
        const wIn = pulse3(t * RIPPLE_SPEED + dn * RIPPLE_K), wOut = pulse3(t * RIPPLE_SPEED - dn * RIPPLE_K);
        const disp = -ampIn * wIn * ripIn + ampOut * wOut * ripOut; // fraction of the distance from centre
        crest = Math.max(wIn * ripIn, wOut * ripOut);
        if (dist > 1e-6) {
          X = c + dx * (1 + disp);
          Y = c + dy * (1 + disp);
        }
      }
      // Scan meridian (thinking): a band of brighter, bigger dots sweeping the near face.
      let sc = 0;
      if (scan > 0) {
        const a = (p.lon + spinA * SCAN_SPIN - t * SCAN_RATE) % TAU;
        const dd = Math.min(Math.abs(a), TAU - Math.abs(a));
        sc = Math.exp(-dd * dd / SCAN_WIDTH) * Math.max(0, z2) * scan;
      }
      // Connecting: dots pulled onto a flat spinning ring, thin.
      if (ring > 0) {
        const ang = p.lon + spinA * RING_SPIN + p.u * RING_LAT;
        const rad = c * (RING_RADIUS + RING_SPREAD * p.tone);
        X += (c + Math.cos(ang) * rad - X) * ring;
        Y += (c + Math.sin(ang) * rad - Y) * ring;
      }
      // Crests fade out towards the centre so the core never flickers.
      crest *= Math.min(1, Math.max(0, (dn - CORE_START) / CORE_SPAN));
      // Radius and ink move together off the crest. Depth carries most of both.
      const r = (dotRadius.near + dotRadius.depth * depth) * rs
        * (1 + CREST_FATTEN * crest + SCAN_FATTEN * sc + fatten - thin * (1 - crest));
      const ink = base * (1 - depthInk * (1 - depth)) + CREST_INK * crest + SCAN_INK * sc * depth + inkHi * (.5 + .5 * crest);
      d.x = X;
      d.y = Y;
      d.z = z2;
      d.r = Math.max(MIN_DOT_RADIUS, r);
      d.ink = Math.min(1, ink);
    }
    dots.sort((a, b) => a.z - b.z); // far dots first, so near ones paint on top

    // Colour: the per-state palette blended by the same weights, then ink between deep and bright.
    const deep: Rgb = [0, 0, 0], bright: Rgb = [0, 0, 0];
    for (const k of ORB_STATES) {
      for (let ch = 0; ch < 3; ch++) {
        deep[ch] += pal[k][0][ch] * weight[k];
        bright[ch] += pal[k][1][ch] * weight[k];
      }
    }
    const warm = SPECTRAL_WARM_MIX * hiS * ripOut, cool = SPECTRAL_COOL_MIX * inS * ripIn;
    for (const d of dots) {
      let col = mix(deep, bright, d.ink);
      if (variant === 'spectral') {
        col = mix(col, SPECTRAL_WARM, warm * d.ink); // loud highs warm the bright dots
        col = mix(col, SPECTRAL_COOL, cool * (1 - d.ink)); // the user's voice cools the deep ones
      }
      d.rgb[0] = col[0] | 0;
      d.rgb[1] = col[1] | 0;
      d.rgb[2] = col[2] | 0;
      d.alpha = ALPHA_FLOOR + ALPHA_RANGE * Math.pow(Math.min(1, Math.max(0, (d.z + 1) / 2)), ALPHA_GAMMA);
    }
  }

  function paint(ctx: CanvasRenderingContext2D): void {
    ctx.clearRect(0, 0, size, size);
    for (const d of dots) {
      ctx.fillStyle = `rgba(${d.rgb[0]},${d.rgb[1]},${d.rgb[2]},${d.alpha.toFixed(3)})`;
      ctx.beginPath();
      ctx.arc(d.x, d.y, d.r, 0, TAU);
      ctx.fill();
    }
  }

  compute(); // a valid frame before the first step

  return {
    setState,
    get state() {
      return state;
    },
    step,
    frame: () => dots,
    paint,
    dotCount: pts.length,
  };
}
