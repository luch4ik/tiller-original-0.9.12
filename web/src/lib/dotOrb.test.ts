import assert from 'node:assert/strict';
import test from 'node:test';
import {createDotOrb, follow, latticeCount, ORB_STATES, type DotOrb, type OrbDot, type OrbSignal, type OrbState} from './dotOrb.js';

const SIZE = 240;
test('bad meter samples and stalled clocks cannot poison orb geometry',()=>{
  const orb=createDotOrb({size:220});orb.setState('speaking');
  for(const dt of [NaN,Infinity,-1,30])orb.step(dt,{input:NaN,output:Infinity,high:-10});
  assert.ok(orb.frame().every(dot=>[dot.x,dot.y,dot.r,...dot.rgb].every(Number.isFinite)));
});
const CENTRE = SIZE / 2;
const DT = 1 / 60;
const SILENCE: OrbSignal = {input: 0, output: 0};
const FULL: OrbSignal = {input: 1, output: 1};
/** One wavefront cycle (speed 3.1 rad/s): the ripple pattern repeats, so only the state blend can differ. */
const RIPPLE_PERIOD = (2 * Math.PI) / 3.1;

function run(state: OrbState, seconds: number, signal: OrbSignal, orb: DotOrb = createDotOrb({size: SIZE})): DotOrb {
  orb.setState(state);
  for (let i = 0; i < Math.round(seconds / DT); i++) orb.step(DT, signal);
  return orb;
}

const mean = (xs: number[]) => xs.reduce((a, b) => a + b, 0) / xs.length;
const radii = (dots: readonly OrbDot[]) => dots.map((d) => d.r);
const distances = (dots: readonly OrbDot[]) => dots.map((d) => Math.hypot(d.x - CENTRE, d.y - CENTRE));
const meanRgb = (dots: readonly OrbDot[]) => [0, 1, 2].map((ch) => mean(dots.map((d) => d.rgb[ch])));
const snapshot = (orb: DotOrb): OrbDot[] =>
  orb.frame().map((d) => ({x: d.x, y: d.y, r: d.r, rgb: [d.rgb[0], d.rgb[1], d.rgb[2]], alpha: d.alpha}));

/** Average a per-frame statistic over one ripple period, so a check does not depend on wavefront phase. */
function overPeriod(orb: DotOrb, signal: OrbSignal, stat: (dots: readonly OrbDot[]) => number): number {
  const samples: number[] = [];
  for (let i = 0; i < Math.round(RIPPLE_PERIOD / DT); i++) {
    orb.step(DT, signal);
    samples.push(stat(orb.frame()));
  }
  return mean(samples);
}

test('lattice is regular and constant: nothing is born, nothing dies', () => {
  // The prototype's formula: round(240 * .092) = 22 rings, round(240 * .25) = 60 dots on the equator.
  // (The README's "~550 at 240 px" was an estimate; the engine has always drawn 840.) Compact 32 px: 64 (README "~65").
  assert.equal(latticeCount(SIZE, false), 840);
  assert.equal(latticeCount(32, true), 64);

  for (const compact of [false, true]) {
    const size = compact ? 32 : SIZE;
    const orb = createDotOrb({size, compact});
    const count = latticeCount(size, compact);
    assert.equal(orb.dotCount, count);
    assert.equal(orb.frame().length, count);
    for (const state of ORB_STATES) {
      orb.setState(state);
      assert.equal(orb.state, state);
      for (let i = 0; i < 200; i++) orb.step(DT, i % 2 ? FULL : SILENCE);
      assert.equal(orb.dotCount, count, `${state}: dot count drifted`);
      assert.equal(orb.frame().length, count, `${state}: frame length drifted`);
      for (const d of orb.frame()) {
        assert.ok(Number.isFinite(d.x) && Number.isFinite(d.y) && Number.isFinite(d.r) && Number.isFinite(d.alpha), `${state}: NaN in frame`);
        assert.ok(d.r >= .35 && d.alpha >= .1 && d.alpha <= 1);
      }
    }
  }
});

test('follow rises faster than it falls', () => {
  const rise = follow(0, 1, DT, .045, .24);
  const fall = 1 - follow(1, 0, DT, .045, .24);
  assert.ok(rise > fall, `attack ${rise} should beat release ${fall}`);
  assert.ok(rise > .3 && rise < .32); // 1 - e^(-1/60/.045)
  assert.ok(fall > .066 && fall < .068); // 1 - e^(-1/60/.24)
  // Equal taus are symmetric, and a long step converges without overshoot.
  assert.equal(follow(0, 1, DT, .42, .42), 1 - follow(1, 0, DT, .42, .42));
  assert.ok(follow(0, 1, 10, .045, .24) <= 1 && follow(0, 1, 10, .045, .24) > .9999);
});

test('state blend settles within 3 s and is plainly not idle', () => {
  // After 3 s of speaking the palette blend is at rest: one ripple period later the mean colour is the same.
  const early = createDotOrb({size: SIZE});
  run('speaking', .5, SILENCE, early);
  const earlyThen = meanRgb(early.frame());
  run('speaking', RIPPLE_PERIOD, SILENCE, early);
  const earlyDrift = Math.max(...meanRgb(early.frame()).map((v, i) => Math.abs(v - earlyThen[i])));

  const settled = run('speaking', 3, SILENCE);
  const settledThen = meanRgb(settled.frame());
  const settledFrame = snapshot(settled);
  run('speaking', RIPPLE_PERIOD, SILENCE, settled);
  const settledDrift = Math.max(...meanRgb(settled.frame()).map((v, i) => Math.abs(v - settledThen[i])));

  assert.ok(earlyDrift > 5, `blend should still be moving at .5 s (drift ${earlyDrift})`);
  assert.ok(settledDrift < 1, `blend should be at rest by 3 s (drift ${settledDrift})`);

  // ...and that resting frame is a different orb from idle at the same clock: brighter, wider, rippled.
  const idle = run('idle', 3, SILENCE);
  const colourGap = Math.max(...meanRgb(idle.frame()).map((v, i) => Math.abs(v - settledThen[i])));
  assert.ok(colourGap > 20, `speaking palette should differ from idle (gap ${colourGap})`);
  assert.ok(mean(distances(settledFrame)) > mean(distances(idle.frame())));
  assert.notDeepEqual(settledFrame, snapshot(idle));
});

test('speaking: output fattens the crests, thins the troughs and swells the shell', () => {
  // The mid band works on contrast (README: "fattens crest dots and thins troughs"), so the MEAN radius
  // drops while the crest dots grow; the low band swells the whole shell outward. Time-averaged over a period.
  const loud = run('speaking', 3, {input: 0, output: 1});
  const quiet = run('speaking', 3, SILENCE);
  const loudMax = overPeriod(loud, {input: 0, output: 1}, (dots) => Math.max(...radii(dots)));
  const quietMax = overPeriod(quiet, SILENCE, (dots) => Math.max(...radii(dots)));
  assert.ok(loudMax > quietMax * 1.1, `crests should fatten (${loudMax} vs ${quietMax})`);

  const loud2 = run('speaking', 3, {input: 0, output: 1});
  const quiet2 = run('speaking', 3, SILENCE);
  const loudMean = overPeriod(loud2, {input: 0, output: 1}, (dots) => mean(radii(dots)));
  const quietMean = overPeriod(quiet2, SILENCE, (dots) => mean(radii(dots)));
  assert.ok(loudMean < quietMean, `troughs should thin (${loudMean} vs ${quietMean})`);

  const loud3 = run('speaking', 3, {input: 0, output: 1});
  const quiet3 = run('speaking', 3, SILENCE);
  const loudDist = overPeriod(loud3, {input: 0, output: 1}, (dots) => mean(distances(dots)));
  const quietDist = overPeriod(quiet3, SILENCE, (dots) => mean(distances(dots)));
  assert.ok(loudDist > quietDist * 1.05, `shell should swell (${loudDist} vs ${quietDist})`);

  // Low band alone (no mid to thin the troughs) fattens every dot: the mean radius rises.
  const lowOnly: OrbSignal = {input: 0, output: 0, low: 1, mid: 0, high: 0};
  const bass = run('speaking', 3, lowOnly);
  const quiet4 = run('speaking', 3, SILENCE);
  const bassMean = overPeriod(bass, lowOnly, (dots) => mean(radii(dots)));
  const quietMean4 = overPeriod(quiet4, SILENCE, (dots) => mean(radii(dots)));
  assert.ok(bassMean > quietMean4 * 1.1, `low band should fatten (${bassMean} vs ${quietMean4})`);
});

test('listening: the shell contracts with the input level', () => {
  const heard = run('listening', 3, {input: 1, output: 0});
  const quiet = run('listening', 3, SILENCE);
  const heardDist = overPeriod(heard, {input: 1, output: 0}, (dots) => mean(distances(dots)));
  const quietDist = overPeriod(quiet, SILENCE, (dots) => mean(distances(dots)));
  assert.ok(heardDist < quietDist * .95, `shell should contract (${heardDist} vs ${quietDist})`);
});

test('dots stay inside the canvas square', () => {
  const envelope = (orb: DotOrb, signal: OrbSignal, seconds: number) => {
    let lo = Infinity, hi = -Infinity;
    for (let i = 0; i < Math.round(seconds / DT); i++) {
      orb.step(DT, signal);
      for (const d of orb.frame()) {
        lo = Math.min(lo, d.x - d.r, d.y - d.r);
        hi = Math.max(hi, d.x + d.r, d.y + d.r);
      }
    }
    return {lo, hi};
  };
  for (const compact of [false, true]) {
    const size = compact ? 32 : SIZE;
    for (const state of ORB_STATES) {
      // Silence, and the user's voice at full level: every state keeps every dot, radius included, inside.
      for (const signal of [SILENCE, {input: 1, output: 0}]) {
        const orb = createDotOrb({size, compact});
        orb.setState(state);
        const {lo, hi} = envelope(orb, signal, 6);
        assert.ok(lo >= 0 && hi <= size, `${state} ${size}px input=${signal.input}: [${lo}, ${hi}]`);
      }
    }
  }
  // Known prototype property, pinned so it cannot silently grow: at output 1 the outward crests on the rim
  // of the speaking shell overshoot by up to ~4 % of the size (−9.2 / 249.2 px at 240 px). Every other state
  // and every input level stay inside above.
  const orb = createDotOrb({size: SIZE});
  orb.setState('speaking');
  const {lo, hi} = envelope(orb, {input: 0, output: 1}, 6);
  assert.ok(lo > -SIZE * .045 && hi < SIZE * 1.045, `speaking at full output: [${lo}, ${hi}]`);
});

test('determinism: the same inputs give identical frames', () => {
  const script: Array<{state: OrbState; seconds: number; signal: OrbSignal; dt: number}> = [
    {state: 'connecting', seconds: 1, signal: SILENCE, dt: 1 / 60},
    {state: 'listening', seconds: 1.5, signal: {input: .6, output: 0}, dt: 1 / 30},
    {state: 'thinking', seconds: 1, signal: SILENCE, dt: 1 / 60},
    {state: 'speaking', seconds: 2, signal: {input: 0, output: .8, low: .9, mid: .4, high: .7}, dt: 1 / 45},
    {state: 'interrupted', seconds: .4, signal: {input: 1, output: 0}, dt: 1 / 60},
  ];
  for (const variant of ['tint', 'mono', 'spectral'] as const) {
    const a = createDotOrb({size: SIZE, variant, accent: '#3fa9f5'});
    const b = createDotOrb({size: SIZE, variant, accent: '#3fa9f5'});
    for (const seg of script) {
      a.setState(seg.state);
      b.setState(seg.state);
      for (let i = 0; i < Math.round(seg.seconds / seg.dt); i++) {
        a.step(seg.dt, seg.signal);
        b.step(seg.dt, seg.signal);
      }
      assert.deepEqual(snapshot(a), snapshot(b), `${variant}/${seg.state}`);
    }
  }
});

test('paint is the only canvas touch: it draws one arc per dot in z order', () => {
  const arcs: Array<{x: number; y: number; r: number; fill: string}> = [];
  let fill = '';
  let cleared = 0;
  const ctx = {
    clearRect: () => { cleared++; },
    beginPath: () => {},
    fill: () => {},
    arc: (x: number, y: number, r: number) => { arcs.push({x, y, r, fill}); },
    set fillStyle(v: string) { fill = v; },
  } as unknown as CanvasRenderingContext2D;
  const orb = run('speaking', 1, FULL, createDotOrb({size: SIZE, variant: 'spectral'}));
  orb.paint(ctx);
  assert.equal(cleared, 1);
  assert.equal(arcs.length, orb.dotCount);
  for (const a of arcs) assert.match(a.fill, /^rgba\(\d{1,3},\d{1,3},\d{1,3},(0\.\d{3}|1\.000)\)$/);
  assert.deepEqual(arcs.map((a) => a.r), orb.frame().map((d) => d.r));
});
