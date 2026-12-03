"""Capture current source, authenticated against the real helm; no fake content."""
import asyncio
import subprocess
import importlib.util
import os
from pathlib import Path
import nodriver as uc
spec = importlib.util.spec_from_file_location('visual_qc', Path(__file__).with_name('visual-qc.py'))
qc = importlib.util.module_from_spec(spec)
spec.loader.exec_module(qc)
evaluate, wait_for, click = qc.evaluate, qc.wait_for, qc.click

async def main():
    out = Path('/home/example/tiller/artifacts/context-web-20260910')
    base = os.environ.get('TILLER_QC_URL', 'http://127.0.0.1:5178')
    out.mkdir(parents=True, exist_ok=True)
    token = subprocess.check_output(['node', '--input-type=module', '-e',
        'import {sessionToken} from "./scripts/away-check.mjs"; process.stdout.write(sessionToken())'], text=True)
    browser = await uc.start(headless=True, browser_executable_path='/opt/google/chrome/chrome')
    try:
        tab = await browser.get(base)
        await tab.send(uc.cdp.network.set_cookie(name='tiller_session', value=token,
            url=base, http_only=True, same_site=uc.cdp.network.CookieSameSite.LAX))
        await tab.send(uc.cdp.emulation.set_device_metrics_override(width=393, height=852, device_scale_factor=2, mobile=True))
        await tab.reload()
        await wait_for(tab, '!!document.querySelector(".topbar")', timeout=30)
        for name, selector in [('start', '[aria-label="New thread"]'), ('drawer', '[aria-label="Open navigation"]')]:
            await click(tab, selector)
            await asyncio.sleep(1)
            if name == 'start':
                await tab.save_screenshot(str(out / 'start-loading.png'))
                await wait_for(tab, '!document.querySelector(".hero .loading-line")', timeout=10)
            else:
                await wait_for(tab, '''![...document.querySelectorAll('.list__footnote')].some(n => /Refreshing (conversations|laptop sessions)/.test(n.textContent))''', timeout=45)
                assert await evaluate(tab, '!!document.querySelector(".rowwrap")'), 'Expected real saved conversation rows'
                assert await evaluate(tab, '!document.querySelector(".list__error")'), 'Drawer refresh failed'
            await tab.save_screenshot(str(out / (name + '.png')))
        assert await evaluate(tab, '!!document.querySelector(".sheet--drawer")')
        assert await evaluate(tab, 'document.querySelector("dialog[open]").contains(document.activeElement)')
        await evaluate(tab, '[...document.querySelectorAll(".drawer-navigation button")].find(b => b.textContent.trim() === "Devices").click()')
        await wait_for(tab, '!!document.querySelector(".devices__list .row")', timeout=40)
        await tab.save_screenshot(str(out / 'devices.png'))
        assert await evaluate(tab, 'document.documentElement.scrollWidth <= window.innerWidth')
        await click(tab, '.sheet__close')
        await asyncio.sleep(.4)
        await click(tab, '[aria-label="Settings"]')
        await asyncio.sleep(1)
        await tab.save_screenshot(str(out / 'settings.png'))
        assert await evaluate(tab, 'document.documentElement.scrollWidth <= window.innerWidth')
        print('PASS start/drawer/devices/settings; loading resolves; modal focus; phone-width overflow. ' + str(out))
    finally:
        browser.stop()

asyncio.run(main())
