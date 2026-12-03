package online.luchik.helm.ui.fx

/**
 * The room the app sits in: black glass with one deep-blue glow behind the
 * composer on the gate and the empty home — the way gemini.google.com does
 * its home (owner, 2026-09-19 21:5x: "the blue thing" → "go do it"). Gemini
 * draws a flat block of #1f3b9b cut by an SVG mask (a cloud path under a
 * 125 px Gaussian blur), scales it in once over a second, lays a black
 * "bloom" shape at 50 % over it, and never moves it again; on narrow windows
 * the block hangs off the bottom, offset right, so the glow sits bottom-right.
 * This is that, drawn analytically with Gemini's own numbers: the mask's
 * three shapes as soft blobs (a hard ellipse under a Gaussian falloff, like a
 * blurred path) in its dark-theme blue, its bloom pill darkening them, its
 * block placement for narrow and wide windows in CSS px, a one-second
 * ease-out grow, then a frozen frame.
 *
 * What it is not, on purpose: no noise, no drift, no split, nothing that
 * moves after the first second — the owner rejected every moving field
 * tonight, and a still glow costs nothing per frame (the root caches it).
 * Behind a transcript the app paints plain black; only the gate and the
 * empty home hold the glow ([BackdropAnimated]).
 *
 * Uniform contract as every fx program: uRes, uTime = seconds since the glow
 * appeared (the grow runs 0..1, anything later is the settled frame), uProg =
 * presence (Glow.level(): 1 on the gate/home, .32 behind a conversation, up to 1.3 while re-lit), uDp
 * = device px per CSS px of this surface (the layout is in CSS px), uAccent
 * (unused).
 */
object BackdropShader {
    const val SOURCE = """
uniform float2 uRes;
uniform float uTime;
uniform float uProg;
uniform float uDp;
layout(color) uniform half4 uAccent;

float hash21(vec2 p) {
    p = fract(p * vec2(0.1031, 0.1030));
    p += dot(p, p.yx + 33.33);
    return fract((p.x + p.y) * p.x);
}
// A hard ellipse (centre c, radii r) under a Gaussian blur of sigma s — what an SVG path with
// feGaussianBlur looks like: 1 inside, a soft shoulder outside.
float blob(vec2 p, vec2 c, vec2 r, float s) {
    vec2 d = (p - c) / r;
    float outside = max(length(d) - 1.0, 0.0) * min(r.x, r.y);
    return exp(-outside * outside / (2.0 * s * s));
}
// A small ellipse under a big Gaussian blur is not "1 inside": the blur spreads its mass, so the
// centre only reaches 1 - exp(-rx*ry / 2s²) (a blurred disc, exactly) and the profile is close to a
// Gaussian whose variance is the blur's plus the shape's own (r²/4 per axis).
float soft(vec2 p, vec2 c, vec2 r, float s) {
    float amp = 1.0 - exp(-(r.x * r.y) / (2.0 * s * s));
    vec2 sig2 = vec2(s * s) + r * r * 0.25;
    vec2 d = p - c;
    return amp * exp(-0.5 * (d.x * d.x / sig2.x + d.y * d.y / sig2.y));
}
// The cloud of Gemini's glow mask (its first path: a circle and two rounded boxes in a 1484×1035
// sheet, blurred 125) and its bloom (the second path: a tilted pill, blurred 50 — small next to
// its size, so the hard-inside model fits it).
float cloud(vec2 m) {
    float s = 125.0;
    return 1.0 - (1.0 - soft(m, vec2(862.5, 371.5), vec2(121.5, 121.5), s))
               * (1.0 - soft(m, vec2(643.0, 428.0), vec2(113.0, 107.0), s))
               * (1.0 - soft(m, vec2(343.0, 378.0), vec2(93.0, 83.0), s));
}
float pill(vec2 m) {
    vec2 c = vec2(600.0, 245.0);
    float a = 10.0 * 3.14159265 / 180.0;
    vec2 d = m - c;
    d = vec2(cos(a) * d.x + sin(a) * d.y, -sin(a) * d.x + cos(a) * d.y);
    // Gemini blurs this 50; a touch softer here so on black it shades the glow rather than cutting it.
    return blob(d + c, c, vec2(330.0, 85.0), 80.0);
}

half4 main(float2 frag) {
    // Gemini lays this out in CSS px; uDp is this surface's device px per CSS px.
    vec2 win = uRes / uDp;
    vec2 q = frag / uDp;
    bool narrow = win.x < 960.0;

    // The grow: opacity 0→1 and scale 0→1 about the glow's centre over one second, ease-out
    // (Gemini's easing-standard is cubic-bezier(.2,0,0,1)). Scaling the shape by e is sampling at q/e.
    float t = clamp(uTime, 0.0, 1.0);
    float e = 1.0 - pow(1.0 - t, 3.0);

    float g; float bloom;
    if (narrow) {
        // Phones: the composition of the owner's reference (Gemini in an ~816 px window), in fractions
        // of the width — a broad glow across the bottom, brightest at three quarters of the width, a
        // dimmer lobe lower-left, and the bloom shading the glow's upper-left.
        float U = win.x;
        vec2 centre = vec2(0.60 * U, 0.82 * win.y);
        q = centre + (q - centre) / max(e, 0.001);
        float s = 0.30 * U;
        float a = soft(q, vec2(0.78 * U, 0.80 * win.y), vec2(0.30 * U, 0.26 * U), s);
        float b = soft(q, vec2(0.32 * U, 0.90 * win.y), vec2(0.26 * U, 0.22 * U), s);
        g = 1.0 - (1.0 - 1.4 * a) * (1.0 - 1.1 * b);
        vec2 kc = vec2(0.30 * U, 0.64 * win.y);
        float ka = 15.0 * 3.14159265 / 180.0;
        vec2 d = q - kc;
        d = vec2(cos(ka) * d.x + sin(ka) * d.y, -sin(ka) * d.x + cos(ka) * d.y);
        bloom = 0.4 * blob(d + kc, kc, vec2(0.42 * U, 0.11 * U), 0.10 * U);
    } else {
        // Wide windows: Gemini's desktop placement — a block 202 % of the width (max 1601) centred a
        // little below the middle, its mask sheet (1484×1035) mapped onto it.
        float bw = min(win.x * 2.0218, 1601.27);
        vec2 gSize = vec2(bw, bw / 1.4338);
        vec2 gPos = vec2(win.x * 0.5, win.y * 0.5 + 15.0) - gSize * 0.5;
        vec2 centre = gPos + gSize * 0.5;
        q = centre + (q - centre) / max(e, 0.001);
        vec2 sheet = vec2(1484.0, 1035.0);
        vec2 m = (q - gPos) / gSize * sheet;
        g = cloud(m);
        bloom = 0.4 * pill(m);
    }

    vec3 glow = vec3(0.122, 0.231, 0.608);   // #1f3b9b, Gemini's --bard-color-lm-glow-chat (dark)
    // ×1.15: Gemini sits on #131314, we sit on black — a little more core keeps it reading as a glow.
    // uProg is presence: Glow.HOME (1) at rest on the gate/home, Glow.EMBER behind a conversation, and
    // above 1 (to Glow.MAX) while a re-light brightens the home — the phone's peak sits near .45 of blue at
    // presence 1, so nothing clips.
    vec3 col = glow * g * 1.15 * (1.0 - bloom) * e * clamp(uProg, 0.0, 1.5);

    // Per-pixel dither (±½ LSB of white noise) so the ramp into black does not band on OLED. Hashing
    // the raw pixel coordinate: a scaled one (×0.014) fed the hash a slowly varying input and the
    // "noise" came out as diagonal streaks (2026-09-20 review, visible in the WebGL stills).
    col += (hash21(frag + 7.7) - 0.5) / 255.0;
    return half4(max(col, vec3(0.0)), 1.0);
}
"""
}
