package online.luchik.helm.ui.fx

/**
 * The voice orb as a cloud of particles — thousands of them, like dust in a
 * shaft of light or droplets in slow water, resolved per pixel on the GPU.
 *
 * Three depth layers of hashed particles (soft bokeh far back, a middle layer,
 * fine bright dust in front). Each layer is a grid of cells with one particle
 * per cell, offset by a hash and drifting on a Lissajous path, and the whole
 * field is advected by a slow domain warp so the cloud moves as one body.
 * Layers rotate at slightly different rates, which reads as parallax, i.e.
 * volume. The cloud is bounded by a sphere: thicker in the middle, thinning
 * to a faint rim.
 *
 * The behaviour semantics are the lattice engine's, blended by
 * [online.luchik.helm.voice.OrbDrive]: constant tempo, audio scales depth.
 *   listening  → inward wavefronts, the cloud contracts with the input, crests take the accent
 *   speaking   → outward wavefronts, low band swells the cloud, mid deepens the crests, high sparkles
 *   thinking   → faster swirl and a bright meridian sweeping across
 *   working    → faster still, soft outward pulses
 *   connecting → the particles gather onto a spinning ring
 *   interrupted→ a quick 8 % contraction that lets go
 *
 *   uB0 = radius, tilt(unused), breath, wave      uB1 = ripIn, ripOut, scan, ring
 *   uB2 = depthInk, base, snap, spin              uLev = input, output, low, mid
 *   uLev2 = high, inLow, inMid, inHigh            uCompact = 1 for the glyph
 */
object OrbShader {
    const val SOURCE = """
uniform float2 uRes;
uniform float uTime;
uniform float uDp;
uniform float uCompact;
layout(color) uniform half4 uAccent;
uniform float4 uB0;
uniform float4 uB1;
uniform float4 uB2;
uniform float4 uLev;
uniform float4 uLev2;

const float PI = 3.14159265;
const float TAU = 6.28318530718;

float hash21(vec2 p) {
    p = fract(p * vec2(0.1031, 0.1030));
    p += dot(p, p.yx + 33.33);
    return fract((p.x + p.y) * p.x);
}
vec2 hash22(vec2 p) {
    float a = hash21(p);
    float b = hash21(p + vec2(17.3, 5.1));
    return vec2(a, b);
}
float vnoise(vec2 p) {
    vec2 i = floor(p);
    vec2 f = fract(p);
    vec2 u = f * f * (3.0 - 2.0 * f);
    return mix(mix(hash21(i), hash21(i + vec2(1.0, 0.0)), u.x),
               mix(hash21(i + vec2(0.0, 1.0)), hash21(i + vec2(1.0, 1.0)), u.x), u.y);
}
vec3 accentLight(vec4 accent) {
    float peak = max(max(accent.r, accent.g), max(accent.b, 0.001));
    return accent.rgb / peak;
}
vec2 rot(vec2 v, float a) { float c = cos(a); float s = sin(a); return vec2(v.x * c - v.y * s, v.x * s + v.y * c); }

// One layer of particles. p = lookup position in cells. Returns (brightness sum, alpha sum)
// over the 3x3 neighbourhood; rPx = particle radius range in px; t = time; seed = layer.
vec2 layer(vec2 p, float cellPx, float rMin, float rMax, float t, float seed, float twinkle, float fill) {
    vec2 cell = floor(p);
    vec2 f = p - cell;
    float bright = 0.0;
    float alpha = 0.0;
    for (int y = -1; y <= 1; y++) {
        for (int x = -1; x <= 1; x++) {
            vec2 o = vec2(float(x), float(y));
            vec2 id = cell + o;
            vec2 h = hash22(id + seed * 101.7);
            float h3 = hash21(id * 1.7 + seed * 31.1 + 9.2);
            float h4 = hash21(id * 0.7 + seed * 13.7 + 2.9);
            // Not every cell holds a particle: dust clumps and thins.
            float present = smoothstep(1.0 - fill - 0.12, 1.0 - fill + 0.12, h4);
            if (present <= 0.001) continue;
            // Rest position inside the cell, then a slow Lissajous drift — dust never sits still.
            vec2 centre = o + 0.5 + (h - 0.5) * 0.6
                        + 0.30 * vec2(sin(t * (0.30 + 0.45 * h.x) + h.y * TAU), cos(t * (0.24 + 0.4 * h.y) + h.x * TAU));
            float dpx = length(f - centre) * cellPx;
            float r = mix(rMin, rMax, h3 * h3);
            // Soft gaussian disc: the look of out-of-focus dust, not a hard dot.
            float g = exp(-dpx * dpx / (2.0 * r * r)) * present;
            // Brightness is skewed: most motes are dim, a few catch the light. Some breathe; the high band sparkles.
            float tw = 0.6 + 0.4 * sin(t * (0.8 + 1.7 * h3) + h.x * 12.0);
            float b = (0.25 + 0.75 * pow(h3, 1.6)) * mix(1.0, tw, twinkle);
            bright += g * b;
            alpha += g;
        }
    }
    return vec2(bright, alpha);
}

half4 main(float2 frag) {
    float t = uTime;
    vec2 c = uRes * 0.5;
    float half_ = min(uRes.x, uRes.y) * 0.5;
    float compact = uCompact;

    float ripIn = uB1.x;
    float ripOut = uB1.y;
    float scanW = uB1.z;
    float ringW = uB1.w;
    float snap = uB2.z;
    float spin = uB2.w;
    float base = uB2.y;

    // Shell: swell with the low band, contract with the input, snap in, breathe at rest.
    float swell = 0.14 * uLev.z * ripOut;
    float contract = 0.10 * uLev.x * ripIn;
    float breath = uB0.z * sin(t * 1.5);
    float shell = 1.0 + swell - contract - 0.08 * snap + breath;
    float Rpx = half_ * uB0.x * shell;
    vec2 q = (frag - c) / Rpx;
    float r = length(q);
    if (r > 1.25) return half4(0.0);

    // Wavefronts on the screen radius: outward while speaking, inward while listening.
    float core = smoothstep(0.10, 0.40, r);
    float crestOut = pow(0.5 + 0.5 * cos(r * 7.0 - t * 3.1), 2.0);
    float crestIn = pow(0.5 + 0.5 * cos(r * 7.0 + t * 3.1), 2.0);
    float depthOut = (0.35 + 0.65 * uLev.w) * ripOut;
    float depthIn = (0.35 + 0.65 * uLev2.z) * ripIn;
    float crest = (crestOut * depthOut + crestIn * depthIn) * core;
    float disp = (0.05 * crestOut * depthOut - 0.06 * crestIn * depthIn) * core;
    vec2 qw = q / (1.0 + disp);

    // Slow domain warp: the whole cloud drifts like dust in still air.
    vec2 warp = vec2(vnoise(qw * 1.4 + vec2(t * 0.05, 1.3)), vnoise(qw * 1.4 + vec2(7.1, -t * 0.04))) - 0.5;
    vec2 qf = qw + warp * 0.28;

    // Volume: thicker through the middle, thinning to the rim; the rim itself is a faint edge.
    float vol = sqrt(max(0.0, 1.0 - r * r));
    float rim = exp(-pow((r - 0.96) * 14.0, 2.0)) * 0.5;

    // Connecting: gather onto a ring — density band plus a faster spin.
    float ringBand = exp(-pow((r - 0.58) * 9.0, 2.0));
    float gather = mix(1.0, ringBand * 1.6, ringW);

    // Scan meridian (thinking, working): a bright band sweeping across, as a screen-space angle.
    float ang = atan(q.y, q.x);
    float dl = mod(ang - (t * 2.4 - spin * 0.6) + PI, TAU) - PI;
    float scan = exp(-dl * dl / 0.30) * scanW * smoothstep(0.05, 0.3, r);

    // Three depth layers: bokeh far back, a middle field, fine dust in front. Each spins at its
    // own rate about the centre, so the cloud has parallax.
    float sizePx = Rpx;
    // The glyph (compact) is 26 dp: fewer, larger, brighter motes or it reads as faint speckle on a phone.
    vec3 cellDp = mix(vec3(8.5, 4.6, 2.8), vec3(6.5, 4.2, 2.9), compact);
    vec3 cellPx = cellDp * uDp;
    vec3 rMin = mix(vec3(1.8, 1.0, 0.5), vec3(1.7, 1.15, 0.7), compact) * uDp;
    vec3 rMax = mix(vec3(3.8, 1.9, 1.0), vec3(2.6, 1.6, 1.0), compact) * uDp;
    float twinkle = 0.5 + 0.5 * uLev2.x * ripOut;
    // Fill fraction per layer: sparse bokeh, fuller dust.
    vec3 fill = mix(vec3(0.50, 0.65, 0.80), vec3(0.7, 0.75, 0.8), compact);

    vec2 L0 = layer(rot(qf, spin * 0.55 + t * 0.02) * sizePx / cellPx.x, cellPx.x, rMin.x, rMax.x, t, 1.0, 0.3, fill.x);
    vec2 L1 = layer(rot(qf, spin * 0.80 - t * 0.015) * sizePx / cellPx.y, cellPx.y, rMin.y, rMax.y, t, 2.0, 0.6, fill.y);
    vec2 L2 = layer(rot(qf, spin * 1.05 + t * 0.01) * sizePx / cellPx.z, cellPx.z, rMin.z, rMax.z, t, 3.0, twinkle, fill.z);

    // Depth ink: the far layer dims by depthInk, the front stays bright.
    float far = mix(1.0, 0.35, uB2.x);
    float mid = mix(1.0, 0.65, uB2.x);
    float inkBase = (0.75 + 0.45 * base) * mix(1.0, 1.9, compact);

    // A soft key light from the upper left gives the cloud a lit side.
    float key = 0.78 + 0.22 * clamp(dot(q, normalize(vec2(-0.6, -0.8))) + 0.3, 0.0, 1.0);
    float lit = (1.0 + 0.9 * crest + 1.0 * scan) * key;
    float bright = (L0.x * 0.30 * far + L1.x * 0.55 * mid + L2.x * 0.95) * inkBase * lit;
    float alpha = clamp((L0.y * 0.30 * far + L1.y * 0.55 * mid + L2.y * 0.95) * (0.5 + 0.5 * vol) * gather, 0.0, 1.0);
    alpha *= (1.0 - smoothstep(0.9, 1.06, r));
    bright = clamp(bright * (0.5 + 0.5 * vol) * gather, 0.0, 1.6);

    // Colour: neutral grey dust; accent on the listening crests and in the rim; speech crests toward white.
    vec3 light = accentLight(uAccent);
    vec3 dust = mix(vec3(0.62, 0.62, 0.66), light, 0.22 + 0.18 * base);
    vec3 col = dust * bright;
    col += light * (crestIn * depthIn * core) * bright * 0.9;
    col += vec3(1.0) * (crestOut * depthOut * core) * bright * 0.35;
    col += vec3(1.0) * uLev2.x * ripOut * bright * 0.25;
    col += light * rim * (0.25 + 0.5 * (uLev.x * ripIn + uLev.y * ripOut)) * (1.0 - smoothstep(0.9, 1.06, r));
    alpha = clamp(alpha + rim * 0.25 * (1.0 - smoothstep(0.9, 1.06, r)), 0.0, 1.0);

    // Premultiplied; keep within gamut so the accent hue survives bright crests.
    col = min(col, vec3(1.0)) * alpha;
    return half4(col, alpha);
}
"""
}
