#!/usr/bin/env python3
"""Render contact sheets of the generation shaders with headless Chromium (WebGL2)."""
import asyncio, sys, pathlib
from playwright.async_api import async_playwright
ROOT = pathlib.Path(__file__).resolve().parents[2]
OUT = ROOT / 'tmp/genfx'
KINDS = {
  'image': dict(w=720, h=480, t='0,1.3,2.6,4.1,6.0,8.4'),
  'video': dict(w=720, h=405, t='0,1.1,2.4,3.9,5.5,7.0'),
  'music': dict(w=720, h=160, t='0,0.25,0.5,1.0,2.2,3.7'),
  'speech': dict(w=720, h=120, t='0,0.6,1.2,2.0,3.1,4.4'),
  'model': dict(w=720, h=405, t='0.4,1.6,3.0,4.6,5.6,7.4'),
  'reveal': dict(w=720, h=480, t='0.05,0.25,0.45,0.65,0.85,1.0'),
  'backdrop': dict(w=1080, h=2340, t='0.25,0.5,1', cols=3, dp=2.75),
  'backdrop-wide': dict(kind='backdrop', w=1600, h=1000, t='1', cols=1, dp=1),
  'orb-idle': dict(kind='orb', w=440, h=440, t='0,1.1,2.3', extra='state=idle&spin=0.9'),
  'orb-listening': dict(kind='orb', w=440, h=440, t='0,0.5,1.0', extra='state=listening&lev=0.7,0,0,0,0,0.6,0.7,0.5&spin=0.4'),
  'orb-speaking': dict(kind='orb', w=440, h=440, t='0,0.5,1.0', extra='state=speaking&lev=0,0.8,0.8,0.7,0.6,0,0,0&spin=0.6'),
  'orb-thinking': dict(kind='orb', w=440, h=440, t='0,0.7,1.4', extra='state=thinking&spin=1.6'),
  'orb-connecting': dict(kind='orb', w=440, h=440, t='0,0.4,0.8', extra='state=connecting&spin=1.0'),
  'orb-compact': dict(kind='orb', w=78, h=78, t='0,0.5,1.0', extra='state=speaking&lev=0,0.8,0.8,0.7,0.6,0,0,0&compact=1&spin=0.6'),
}
async def main(kinds):
  async with async_playwright() as p:
    browser = await p.chromium.launch(executable_path='/home/example/bin/chromium', args=['--use-gl=angle','--use-angle=swiftshader','--enable-unsafe-swiftshader','--ignore-gpu-blocklist'])
    page = await browser.new_page(viewport={'width': 2400, 'height': 1600}, device_scale_factor=1)
    errors = []
    page.on('pageerror', lambda e: errors.append(str(e)))
    for kind in kinds:
      cfg = KINDS[kind]
      shader = cfg.get('kind', kind)
      url = (OUT / 'fixture.html').as_uri() + f"?kind={shader}&w={cfg['w']}&h={cfg['h']}&dp={cfg.get('dp', 2)}&t={cfg['t']}&cols={cfg.get('cols', 3)}&{cfg.get('extra', '')}"
      await page.goto(url)
      await page.wait_for_function('window.__done === true || window.__err', timeout=15000)
      if errors:
        print(f'[{kind}] ERROR:\n' + '\n'.join(errors)); errors.clear(); continue
      el = await page.query_selector('#sheet')
      path = OUT / f'contact-{kind}.png'
      await el.screenshot(path=str(path))
      print(f'[{kind}] -> {path}')
    await browser.close()
kinds = sys.argv[1:] or list(KINDS)
asyncio.run(main(kinds))
