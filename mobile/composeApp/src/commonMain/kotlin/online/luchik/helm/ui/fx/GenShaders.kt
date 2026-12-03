package online.luchik.helm.ui.fx

/**
 * Generation-in-progress shaders — one per media kind, all original work.
 *
 * Each source is a single SkSL/AGSL program, compiled as AGSL on Android
 * (RuntimeShader, API 33+), as SkSL on desktop and iOS (Skiko RuntimeEffect),
 * and — after the mechanical rename in web/src/lib/genShaders.ts — as GLSL ES
 * 3.00 on the web. The strings are the canonical copy; the web keeps a byte-
 * identical duplicate guarded by a parity test.
 *
 * ## Contract every program follows
 *
 *   uniform float2 uRes;                 // layer size, physical px
 *   uniform float  uTime;                // seconds since the veil appeared
 *   uniform float  uProg;                // 0..1 where a phase exists, else 0
 *   uniform float  uDp;                  // physical px per dp — features are dp-sized
 *   layout(color) uniform half4 uAccent; // the user's accent (sage by default)
 *   half4 main(float2 frag)              // premultiplied output, frag = px, y down
 *
 * ## Portability rules (this subset is what all three compilers accept)
 *
 * - `vec2/vec3/vec4/mat2` and `float` only in bodies; `half4` appears solely in
 *   the `main` signature and the return, `float2` solely in the signature.
 * - No derivatives (`fwidth`, `dFdx`) — SkSL runtime effects have none. Edges
 *   are anti-aliased with distances measured in pixels instead.
 * - Loops have literal bounds; no `texture()`, no arrays of samplers, no
 *   `saturate`, no reversed-edge `smoothstep` (undefined in SkSL/GLSL).
 * - Output is premultiplied: `half4(rgb * a, a)`.
 *
 * ## Why each looks the way it does
 *
 * All five obey the same house rules: true black underneath, greyscale body,
 * the accent only as one thin live element, tempo slow enough that a static
 * screenshot still reads as calm. None of them pretend to know progress —
 * a generation's duration is unknown, so nothing sweeps to "100%". They are
 * ambient states, like a developing tray, not progress bars.
 */
object GenShaders {

    /** Shared helpers pasted into every program (SkSL has no #include). */
    private const val LIB = """
const float TAU = 6.28318530718;

// Value-noise hash without sin(): sin-based hashes band on mediump GPUs.
float hash21(vec2 p) {
    p = fract(p * vec2(0.1031, 0.1030));
    p += dot(p, p.yx + 33.33);
    return fract((p.x + p.y) * p.x);
}

float vnoise(vec2 p) {
    vec2 i = floor(p);
    vec2 f = fract(p);
    vec2 u = f * f * (3.0 - 2.0 * f);
    float a = hash21(i);
    float b = hash21(i + vec2(1.0, 0.0));
    float c = hash21(i + vec2(0.0, 1.0));
    float d = hash21(i + vec2(1.0, 1.0));
    return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}

// Four octaves, rotated between octaves so the grid never shows.
float fbm(vec2 p) {
    mat2 rot = mat2(0.8, 0.6, -0.6, 0.8);
    float v = 0.0;
    float amp = 0.5;
    for (int i = 0; i < 4; i++) {
        v += amp * vnoise(p);
        p = rot * p * 2.03 + vec2(1.7, 9.2);
        amp *= 0.5;
    }
    return v;
}

// Signed distance to a rounded rectangle, px. Negative inside.
float sdRoundRect(vec2 p, vec2 ext, float r) {
    vec2 q = abs(p) - ext + vec2(r);
    return length(max(q, vec2(0.0))) + min(max(q.x, q.y), 0.0) - r;
}

// The slot's footprint: rounded corners, a 1.5px anti-aliased edge.
float slotMask(vec2 frag, vec2 res, float dp) {
    float d = sdRoundRect(frag - res * 0.5, res * 0.5, 14.0 * dp);
    return 1.0 - smoothstep(-1.5, 0.0, d);
}

// Accent as a light: normalised so a dark accent still glows, hue kept.
vec3 accentLight(vec4 accent) {
    float peak = max(max(accent.r, accent.g), max(accent.b, 0.001));
    return accent.rgb / peak;
}
"""

    private const val HEAD = """
uniform float2 uRes;
uniform float uTime;
uniform float uProg;
uniform float uDp;
layout(color) uniform half4 uAccent;
"""

    /**
     * IMAGE — "the plate". A latent luminance field (domain-warped fbm) that
     * slowly coheres and relaxes, under silver grain that thins wherever the
     * forms firm up: a photographic plate developing, without a front that
     * would claim progress. The accent lives only on the contour where a form
     * is emerging, as a faint meniscus.
     */
    const val IMAGE = HEAD + LIB + """
half4 main(float2 frag) {
    float t = uTime;
    vec2 uv = frag / uRes;
    vec2 p = vec2(uv.x * (uRes.x / uRes.y), uv.y) * 2.1;

    // Latent forms: a warped field that breathes over ~11 s.
    vec2 warp = vec2(fbm(p + vec2(0.0, t * 0.07)), fbm(p + vec2(5.2, -t * 0.05))) - 0.5;
    float n = fbm(p + warp * 0.9 + vec2(t * 0.03, 0.0));
    float coh = 0.62 + 0.38 * sin(t * 0.57 - 1.2);         // coherence breath, never fully lost
    float form = smoothstep(0.42, 0.62, n);                    // where a shape firms
    float lum = mix(0.045, 0.085, n) + form * coh * 0.075;

    // Silver grain, dp-sized, re-rolled ~9 times a second so it shimmers rather
    // than crawls; it settles where the forms have cohered.
    float g = max(1.0, floor(1.6 * uDp));
    float grain = hash21(floor(frag / g) + vec2(floor(t * 9.0) * 7.13, 3.7)) - 0.5;
    lum += grain * (0.040 + 0.040 * (1.0 - coh)) * (1.0 - form * coh * 0.7);

    // Meniscus: the accent hugs the emerging contour, and only while cohering.
    float iso = exp(-abs(n - 0.52) * 26.0) * coh;
    vec3 col = vec3(lum) + accentLight(uAccent) * iso * 0.085;

    // Soft inner vignette so the slot has depth rather than an outline.
    float vig = 1.0 - 0.35 * pow(length(uv - 0.5) * 1.15, 2.0);
    col *= vig;

    float a = slotMask(frag, uRes, uDp);
    return half4(col * a, a);
}
"""

    /**
     * VIDEO — "persistence". Long-exposure light: sparse horizontal streaks on
     * three parallax layers drift left at different speeds under a film gate,
     * with a faint hairline playhead in the accent that crosses the bottom
     * edge at a constant pace. Time passing, not progress. Calm on purpose —
     * video renders take minutes, so nothing here flickers.
     */
    const val VIDEO = HEAD + LIB + """
// One lane of trails: thin lines of light at random rows, each with a bright
// head and a long tail, drifting left at its own speed.
float lane(vec2 uv, float aspect, float t, float rows, float speed, float seed) {
    float yb = uv.y * rows;
    float row = floor(yb);
    float fy = (fract(yb) - 0.5) * 2.0;                     // -1..1 across the row
    float h = hash21(vec2(row, seed));
    float xs = uv.x * aspect * 1.15 + t * speed * (0.6 + 0.8 * h) + h * 23.0;
    // Which stretches of the row carry a trail at all.
    float present = smoothstep(0.55, 0.9, vnoise(vec2(xs * 0.9, row * 3.3 + seed)));
    // Head-and-tail profile along x: sharp rise, slow decay.
    float along = fract(xs * 0.55 + h);
    float head = pow(1.0 - along, 2.6) * smoothstep(0.0, 0.06, along);
    // Vertical profile: a hairline core with a soft halo.
    float y = abs(fy + 0.35 * (h - 0.5));
    float core = exp(-y * y * 70.0);
    float halo = exp(-y * y * 6.0) * 0.18;
    return present * head * (core + halo);
}

half4 main(float2 frag) {
    float t = uTime;
    vec2 uv = frag / uRes;
    float aspect = uRes.x / uRes.y;

    float s = 0.0;
    s += lane(uv, aspect, t, 7.0, 0.16, 1.0) * 0.95;
    s += lane(uv + vec2(0.0, 0.031), aspect, t, 11.0, 0.11, 2.0) * 0.55;
    s += lane(uv + vec2(0.0, 0.067), aspect, t, 16.0, 0.07, 3.0) * 0.32;

    // Persistence: a dim smear of where the light has been.
    float wash = vnoise(vec2(uv.x * aspect * 0.8 - t * 0.05, uv.y * 3.0)) * 0.04;
    float lum = 0.040 + wash + 0.42 * s;

    // Film gate: the frame darkens toward its top and bottom edges.
    float gate = smoothstep(0.0, 0.16, uv.y) * (1.0 - smoothstep(0.84, 1.0, uv.y));
    lum *= 0.5 + 0.5 * gate;

    // Fine dp-sized grain — a print, not static.
    float g = max(1.0, floor(1.4 * uDp));
    lum += (hash21(floor(frag / g) + vec2(floor(t * 8.0) * 3.1, 1.3)) - 0.5) * 0.025;

    // Playhead: a 1dp accent tick along the bottom edge, period 7 s.
    float head = fract(t / 7.0);
    float dx = abs(uv.x - head) * uRes.x;
    float dy = uRes.y - frag.y;
    float tick = exp(-dx * dx / (2.0 * pow(1.2 * uDp, 2.0))) * (1.0 - smoothstep(0.0, 6.0 * uDp, dy));
    float tickHalo = exp(-dx * dx / (2.0 * pow(9.0 * uDp, 2.0))) * (1.0 - smoothstep(0.0, 3.0 * uDp, dy)) * 0.35;
    vec3 col = vec3(lum) + accentLight(uAccent) * (tick * 0.75 + tickHalo);

    float a = slotMask(frag, uRes, uDp);
    return half4(col * a, a);
}
"""

    /**
     * MUSIC — "strings". Five standing waves stacked like strings, each a
     * harmonic of the one below, breathing on a slow phrase and a soft 60 bpm
     * pulse; the fundamental carries the accent. Nodes stay put — that is what
     * makes it read as an instrument rather than a waveform display.
     */
    const val MUSIC = HEAD + LIB + """
float strand(vec2 frag, float yCenter, float harmonic, float amp, float phase, float t, float width) {
    float x = frag.x / uRes.x;
    float sway = sin(x * TAU * 0.5 * harmonic) * cos(t * (1.1 + 0.37 * harmonic) + phase);
    float y = yCenter + sway * amp;
    float d = abs(frag.y - y);
    float core = 1.0 - smoothstep(0.0, width, d);
    float halo = exp(-d / (width * 3.5)) * 0.35;
    return core + halo;
}

half4 main(float2 frag) {
    float t = uTime;
    vec2 uv = frag / uRes;

    // Phrase (6.5 s) and pulse (60 bpm) shape the amplitude together.
    float phrase = 0.55 + 0.45 * sin(t * 0.97);
    float beat = pow(0.5 + 0.5 * cos(t * TAU / 1.0), 3.0);
    float env = (0.6 + 0.4 * phrase) * (0.75 + 0.25 * beat);

    float spacing = 9.0 * uDp;
    float baseAmp = 5.5 * uDp * env;
    float width = 0.9 * uDp;
    vec3 light = accentLight(uAccent);

    vec3 col = vec3(0.0);
    for (int k = 0; k < 5; k++) {
        float fk = float(k);
        float harmonic = 1.0 + fk;
        float yC = uRes.y * 0.5 + (fk - 2.0) * spacing;
        float amp = baseAmp / (0.7 + 0.5 * fk);
        float v = strand(frag, yC, harmonic, amp, fk * 1.9, t, width);
        float bright = 0.62 - 0.09 * fk;
        vec3 tint = (k == 0) ? mix(vec3(1.0), light, 0.85) * 0.9 : vec3(1.0);
        col += tint * v * bright;
    }

    // The bed: near-black with a whisper of the strings' glow.
    col = vec3(0.035) + col * 0.85;
    float a = slotMask(frag, uRes, uDp);
    return half4(col * a, a);
}
"""

    /**
     * SPEECH — "breath". One symmetric ribbon whose thickness is an utterance
     * envelope scrolling right-to-left: syllables at ~3.6 Hz grouped into
     * words with real pauses between them. It suggests a voice being formed
     * without impersonating the real waveform. The accent is a hairline core
     * present only while "voicing".
     */
    const val SPEECH = HEAD + LIB + """
// Amplitude envelope of a voice: syllables (~3.4 Hz, gaussian, quick attack and
// slower decay) grouped into words, with real pauses in between.
float utterance(float t) {
    float rate = 3.1 + 0.7 * vnoise(vec2(t * 0.9, 4.2));
    float ph = fract(t * rate);
    float attack = smoothstep(0.0, 0.30, ph);
    float decay = 1.0 - smoothstep(0.30, 1.0, ph);
    float syll = attack * decay;
    float floorLevel = 0.22;                                        // voiced between syllables
    float word = smoothstep(0.40, 0.56, vnoise(vec2(t * 0.5, 2.7)));
    float stress = 0.65 + 0.35 * vnoise(vec2(t * 1.3, 9.1));
    return word * (floorLevel + (1.0 - floorLevel) * syll) * stress;
}

half4 main(float2 frag) {
    float t = uTime;
    vec2 uv = frag / uRes;

    // The trace scrolls right-to-left: what sits at x was spoken (x/width)*2.6 s ago.
    float tx = t - uv.x * 2.6;
    float env = utterance(tx);
    float ends = smoothstep(0.0, 0.10, uv.x) * (1.0 - smoothstep(0.90, 1.0, uv.x));
    float hw = (0.8 * uDp + 11.0 * uDp * env) * ends;

    float dy = abs(frag.y - uRes.y * 0.5);
    float body = 1.0 - smoothstep(hw - 1.0, hw + 1.0, dy);
    float halo = exp(-max(0.0, dy - hw) / (6.0 * uDp)) * 0.22;
    float core = (1.0 - smoothstep(0.0, 1.0 * uDp, dy)) * smoothstep(0.08, 0.35, env) * ends;

    vec3 light = accentLight(uAccent);
    vec3 col = vec3(0.035)
             + vec3(0.36) * body
             + vec3(0.18) * halo
             + light * core * 0.5;

    float a = slotMask(frag, uRes, uDp);
    return half4(col * a, a);
}
"""

    /**
     * MODEL — "lathe". A sphere's latitude and longitude lines, drawn
     * analytically (no ray march), turning slowly; the lines accrete from the
     * pole downwards over an 8 s cycle and dissolve again, like a mesh being
     * built up ring by ring. Depth dims the far side; the equator is the accent.
     */
    const val MODEL = HEAD + LIB + """
half4 main(float2 frag) {
    float t = uTime;
    vec2 c = uRes * 0.5;
    float R = min(uRes.x, uRes.y) * 0.34;
    vec2 q = (frag - c) / R;
    float r2 = dot(q, q);

    vec3 col = vec3(0.035);
    float a = slotMask(frag, uRes, uDp);

    if (r2 < 1.0) {
        float z = sqrt(1.0 - r2);
        // Tilt 22 degrees, then spin about the vertical axis.
        float tilt = 0.38;
        vec3 n = vec3(q.x, q.y * cos(tilt) - z * sin(tilt), q.y * sin(tilt) + z * cos(tilt));
        float spin = t * 0.28;
        vec3 m = vec3(n.x * cos(spin) + n.z * sin(spin), n.y, -n.x * sin(spin) + n.z * cos(spin));

        float lat = asin(clamp(m.y, -1.0, 1.0));            // -pi/2 .. pi/2
        float lon = atan(m.z, m.x);                          // -pi .. pi

        // Line thickness in angle units scaled by the local foreshortening,
        // so lines near the limb do not fatten. Derivative-free approximation.
        float px = 1.0 / R;
        float wLat = 0.9 * uDp * px / max(0.25, sqrt(1.0 - m.y * m.y + 0.02)) / max(0.35, z);
        float wLon = 0.9 * uDp * px / max(0.35, z) / max(0.25, cos(lat));

        float latRings = 7.0;
        float lonRings = 12.0;
        float dLat = abs(fract(lat / 3.14159265 * latRings + 0.5) - 0.5) * (3.14159265 / latRings);
        float dLon = abs(fract(lon / TAU * lonRings + 0.5) - 0.5) * (TAU / lonRings);
        float lineLat = 1.0 - smoothstep(0.0, wLat, dLat);
        float lineLon = 1.0 - smoothstep(0.0, wLon, dLon);

        // Accretion from the top pole downwards, then release from the top.
        float cycle = fract(t / 8.0);
        float sweep = smoothstep(0.0, 0.62, cycle);
        float release = smoothstep(0.62, 1.0, cycle);
        float fromTop = 0.5 - lat / 3.14159265;                       // 0 top pole, 1 bottom
        float built = 1.0 - smoothstep(sweep - 0.06, sweep + 0.06, fromTop);
        float gone = (1.0 - smoothstep(release - 0.08, release + 0.08, fromTop)) * step(0.001, release);
        float alive = built * (1.0 - gone);

        float depth = 0.35 + 0.65 * z;
        float lines = max(lineLat, lineLon) * alive * depth;
        float equator = (1.0 - smoothstep(0.0, wLat * 1.4, abs(lat))) * alive * depth;

        vec3 light = accentLight(uAccent);
        col += vec3(0.50) * lines + light * equator * 0.45;
        // A faint limb so the volume reads even before lines arrive.
        col += vec3(0.10) * smoothstep(0.80, 1.0, r2) * (0.4 + 0.6 * alive);
    } else {
        // Soft halo just outside the sphere.
        float d = (sqrt(r2) - 1.0) * R;
        col += vec3(0.06) * exp(-d / (6.0 * uDp));
    }

    return half4(col * a, a);
}
"""

    /**
     * REVEAL — the finished image develops out of the plate. Samples the
     * content it wraps: a noise threshold rising with uProg, grain that fades
     * as it clears, and the accent along the developing edge. One shot, ~720 ms.
     */
    const val REVEAL = """
uniform shader content;
uniform float2 uRes;
uniform float uProg;
uniform float uDp;
layout(color) uniform half4 uAccent;
""" + LIB + """
half4 main(float2 frag) {
    vec2 uv = frag / uRes;
    vec2 p = vec2(uv.x * (uRes.x / uRes.y), uv.y) * 2.1;
    float n = fbm(p + vec2(0.0, 0.0));
    // Blend a gentle top-to-bottom bias into the noise so it develops downward.
    float field = mix(n, uv.y, 0.35);

    float edge = 0.10;
    float thresh = mix(-edge, 1.0 + edge, uProg);
    float mask = 1.0 - smoothstep(thresh - edge, thresh + edge, field);   // 1 = revealed

    vec4 c = content.eval(frag);
    float g = max(1.0, floor(1.6 * uDp));
    float grain = hash21(floor(frag / g) + vec2(floor(uProg * 40.0) * 7.13, 3.7)) - 0.5;
    float fade = (1.0 - uProg);

    // Underneath: the plate's dark bed, greying toward the picture's own alpha.
    vec3 bed = vec3(0.06 + grain * 0.06 * fade) * c.a;
    vec3 rgb = mix(bed, c.rgb, mask);
    rgb += grain * 0.05 * fade * mask * c.a;

    float band = exp(-abs(field - thresh) * 22.0) * fade;
    rgb += accentLight(uAccent) * band * 0.22 * c.a;

    float a = mix(c.a * 0.92, c.a, mask);
    return half4(min(rgb, vec3(a)), a);
}
"""
}
