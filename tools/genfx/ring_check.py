#!/usr/bin/env python3
"""End-to-end check of the web contour ring: a phone-sized page with the warp field behind a ringed
pill (the same CSS mask and origin math as components/ContourRing.tsx), rendered in headless Chromium.
Writes tmp/genfx/ring-check.png and asserts: ring grey over bare black, teal over the smoke, nothing
painted inside the band."""
import asyncio, json, pathlib, sys
from playwright.async_api import async_playwright
ROOT = pathlib.Path(__file__).resolve().parents[2]
OUT = ROOT / 'tmp/genfx'
shaders = json.loads((OUT / 'shaders.json').read_text())['glsl']
W, H, DPR = 390, 844, 2
PILL = dict(left=24, top=H - 40 - 56, w=W - 48, h=56, r=28)
html = f"""<!doctype html><meta charset="utf-8">
<style>
html,body{{margin:0;background:#000;width:{W}px;height:{H}px;overflow:hidden}}
#bg{{position:fixed;inset:0}} #bg canvas{{width:100%;height:100%;display:block}}
.pill{{position:absolute;left:{PILL['left']}px;top:{PILL['top']}px;width:{PILL['w']}px;height:{PILL['h']}px;border-radius:{PILL['r']}px;background:#0b0b0b}}
.contour-ring{{position:absolute;inset:0;border-radius:inherit;padding:1px;pointer-events:none;
  -webkit-mask:linear-gradient(#000 0 0) content-box,linear-gradient(#000 0 0);mask:linear-gradient(#000 0 0) content-box,linear-gradient(#000 0 0);
  -webkit-mask-composite:xor;mask-composite:exclude}}
.contour-ring canvas{{position:absolute;inset:0;width:100%!important;height:100%!important;display:block}}
</style>
<div id="bg"><canvas id="bgc"></canvas></div>
<div class="pill" id="pill"><div class="contour-ring"><canvas id="ringc"></canvas></div></div>
<script>
const S = {json.dumps(shaders)};
const DPR = {DPR}, T = 3.0;
function run(canvas, src, w, h, set) {{
  canvas.width = w; canvas.height = h;
  const gl = canvas.getContext('webgl2', {{premultipliedAlpha: true, preserveDrawingBuffer: true, antialias: false}});
  const c = (t, s) => {{ const sh = gl.createShader(t); gl.shaderSource(sh, s); gl.compileShader(sh); if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(sh)); return sh; }};
  const p = gl.createProgram(); gl.attachShader(p, c(gl.VERTEX_SHADER, '#version 300 es\\nin vec2 p; void main(){{ gl_Position = vec4(p,0.,1.); }}')); gl.attachShader(p, c(gl.FRAGMENT_SHADER, src)); gl.linkProgram(p);
  if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(p));
  gl.useProgram(p); const b = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, b); gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1,-1,3,-1,-1,3]), gl.STATIC_DRAW);
  const l = gl.getAttribLocation(p, 'p'); gl.enableVertexAttribArray(l); gl.vertexAttribPointer(l, 2, gl.FLOAT, false, 0, 0);
  const u = n => gl.getUniformLocation(p, n);
  set(gl, u); gl.viewport(0, 0, w, h); gl.drawArrays(gl.TRIANGLES, 0, 3);
}}
const vw = {W} * DPR, vh = {H} * DPR;
run(document.getElementById('bgc'), S.backdrop, vw / 2, vh / 2, (gl, u) => {{ gl.uniform2f(u('uRes'), vw / 2, vh / 2); gl.uniform1f(u('uTime'), T); gl.uniform1f(u('uProg'), 0); gl.uniform1f(u('uDp'), DPR); gl.uniform4f(u('uAccent'), .55, .66, .6, 1); gl.uniform2f(u('uPointer'), -1e5, -1e5); }});
const pill = document.getElementById('pill').getBoundingClientRect();
const cw = Math.round(pill.width) * DPR, ch = Math.round(pill.height) * DPR;
run(document.getElementById('ringc'), S.contour, cw, ch, (gl, u) => {{
  gl.uniform2f(u('uRes'), vw, vh); gl.uniform1f(u('uTime'), T); gl.uniform1f(u('uProg'), 0); gl.uniform1f(u('uDp'), DPR); gl.uniform4f(u('uAccent'), .55, .66, .6, 1);
  gl.uniform2f(u('uOrigin'), pill.left * DPR, pill.top * DPR - vh + ch); gl.uniform2f(u('uPointer'), -1e5, -1e5);
  gl.uniform4f(u('uLine'), 0x1c/255, 0x1c/255, 0x1c/255, 1);
}});
window.__done = true;
</script>"""
(OUT / 'ring-check.html').write_text(html)

async def main():
    async with async_playwright() as p:
        browser = await p.chromium.launch(executable_path='/home/example/bin/chromium', args=['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'])
        page = await browser.new_page(viewport={'width': W, 'height': H}, device_scale_factor=DPR)
        errors = []
        page.on('pageerror', lambda e: errors.append(str(e)))
        await page.goto((OUT / 'ring-check.html').as_uri())
        await page.wait_for_function('window.__done === true', timeout=15000)
        if errors: print('ERROR', errors); sys.exit(1)
        await page.screenshot(path=str(OUT / 'ring-check.png'))
        await browser.close()
asyncio.run(main())

from PIL import Image
import numpy as np
im = np.asarray(Image.open(OUT / 'ring-check.png').convert('RGB')).astype(int)
y_top = PILL['top'] * DPR  # the top edge band: rows y_top .. y_top+DPR-1
band = im[y_top:y_top + DPR]
x0, x1 = (PILL['left'] + PILL['r']) * DPR, (PILL['left'] + PILL['w'] - PILL['r']) * DPR  # straight part of the top edge
left = band[:, x0:x0 + 60].reshape(-1, 3); right = band[:, x1 - 60:x1].reshape(-1, 3)
inside = im[y_top + 8 * DPR: y_top + 20 * DPR, x0:x1].reshape(-1, 3)
print('top-edge left  (over black) mean rgb', left.mean(axis=0).round(1))
print('top-edge right (over smoke) mean rgb', right.mean(axis=0).round(1))
print('pill interior mean rgb', inside.mean(axis=0).round(1))
ok = abs(left.mean(axis=0) - 0x1c).max() < 3 and right.mean(axis=0)[2] > right.mean(axis=0)[0] + 8 and abs(inside.mean(axis=0) - 0x0b).max() < 1.5
print('RING CHECK', 'PASS' if ok else 'FAIL')
sys.exit(0 if ok else 2)
